import { loadFeedItems, SEEN_TTL_SECONDS } from "./feed-processor";
import { validateFeedUrl } from "./feed-url";
import type { FeedTarget } from "./feeds";
import { validateWebhookUrl, webhookHint } from "./webhook-url";

export const CATALOG_KEY = "feed:v1:catalog";
export const WEBHOOKS_KEY = "feed:v1:webhooks";
export const WEBHOOK_MIGRATION_KEY = "feed:v1:webhooks-migrated";

const WEBHOOK_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const FEED_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export interface StoredFeed {
  id: string;
  postTitle: string;
  rssUrl: string;
  webhookKey: string;
  enabled: boolean;
}

export interface PublicFeed {
  id: string;
  postTitle: string;
  rssUrl: string;
  webhookKey: string;
  enabled: boolean;
}

export interface FeedMutation {
  ok: true;
  feed: PublicFeed;
  marked: number;
}

export interface FeedMutationError {
  ok: false;
  message: string;
}

type WebhookEnv = {
  DISCORD_WEBHOOK_URL_IT?: string;
  DISCORD_WEBHOOK_URL_SCIENCE?: string;
};

type FeedWriteEnv = WebhookEnv & {
  RSS_FEED_WORKER_KV: Env["RSS_FEED_WORKER_KV"];
};

const storeLocks = new WeakMap<object, Promise<void>>();

const withStoreLock = async <T>(
  kv: Env["RSS_FEED_WORKER_KV"],
  run: () => Promise<T>,
): Promise<T> => {
  const previous = storeLocks.get(kv) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => {
    return next;
  });
  storeLocks.set(kv, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (storeLocks.get(kv) === tail) {
      storeLocks.delete(kv);
    }
  }
};

const nonempty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
};

export const defaultCatalog = (): StoredFeed[] => {
  return [
    {
      id: "hatena-it",
      postTitle: "はてブ IT",
      rssUrl: "https://b.hatena.ne.jp/hotentry/it.rss",
      webhookKey: "IT",
      enabled: true,
    },
    {
      id: "wired-japan",
      postTitle: "WIRED Japan",
      rssUrl: "https://wired.jp/feed/rss",
      webhookKey: "SCIENCE",
      enabled: true,
    },
  ];
};

export const toPublicFeed = (feed: StoredFeed): PublicFeed => {
  return {
    id: feed.id,
    postTitle: feed.postTitle,
    rssUrl: feed.rssUrl,
    webhookKey: feed.webhookKey,
    enabled: feed.enabled,
  };
};

export interface PublicWebhook {
  name: string;
  hint: string;
}

const legacySecret = (
  env: WebhookEnv,
  name: "IT" | "SCIENCE",
): string | undefined => {
  return nonempty(
    name === "IT"
      ? env.DISCORD_WEBHOOK_URL_IT
      : env.DISCORD_WEBHOOK_URL_SCIENCE,
  );
};

const ensureWebhookMigrationUnlocked = async (
  env: FeedWriteEnv,
): Promise<void> => {
  const marker = await env.RSS_FEED_WORKER_KV.get(WEBHOOK_MIGRATION_KEY);
  if (marker !== null) {
    return;
  }
  const additions: Record<string, string> = {};
  const registry = await loadWebhookRegistry(env);
  for (const name of ["IT", "SCIENCE"] as const) {
    if (registry[name]) {
      continue;
    }
    const secret = legacySecret(env, name);
    if (!secret) {
      continue;
    }
    const checked = validateWebhookUrl(secret);
    if (!checked.ok) {
      continue;
    }
    additions[name] = checked.url;
  }
  if (Object.keys(additions).length > 0) {
    for (const [name, url] of Object.entries(additions)) {
      if (!registry[name]) {
        registry[name] = url;
      }
    }
    await writeWebhookRegistry(env, registry);
  }
  await env.RSS_FEED_WORKER_KV.put(WEBHOOK_MIGRATION_KEY, "1");
};

export const ensureWebhookMigration = async (
  env: FeedWriteEnv,
): Promise<void> => {
  const marker = await env.RSS_FEED_WORKER_KV.get(WEBHOOK_MIGRATION_KEY);
  if (marker !== null) {
    return;
  }
  await withStoreLock(env.RSS_FEED_WORKER_KV, async () => {
    await ensureWebhookMigrationUnlocked(env);
  });
};

const readWebhookRegistry = (raw: string | null): Record<string, string> => {
  if (raw === null) {
    return {};
  }
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("webhook registry is not an object");
  }
  const registry: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      registry[key] = value;
    }
  }
  return registry;
};

export const loadWebhookRegistry = async (
  env: FeedWriteEnv,
): Promise<Record<string, string>> => {
  const raw = await env.RSS_FEED_WORKER_KV.get(WEBHOOKS_KEY);
  return readWebhookRegistry(raw);
};

const writeWebhookRegistry = async (
  env: FeedWriteEnv,
  registry: Record<string, string>,
): Promise<void> => {
  await env.RSS_FEED_WORKER_KV.put(WEBHOOKS_KEY, JSON.stringify(registry));
};

export const knownWebhookSecrets = async (
  env: FeedWriteEnv,
): Promise<string[]> => {
  await ensureWebhookMigration(env);
  const registry = await loadWebhookRegistry(env);
  return Object.values(registry).filter((value) => {
    return value.trim().length > 0;
  });
};

export const listWebhookKeys = async (
  env: FeedWriteEnv,
): Promise<PublicWebhook[]> => {
  await ensureWebhookMigration(env);
  const registry = await loadWebhookRegistry(env);
  return Object.keys(registry).map((name) => {
    return { name, hint: webhookHint(registry[name] ?? "") };
  });
};

const resolveWebhookUrlUnlocked = async (
  env: FeedWriteEnv,
  webhookKey: string,
): Promise<string | undefined> => {
  await ensureWebhookMigrationUnlocked(env);
  const registry = await loadWebhookRegistry(env);
  return nonempty(registry[webhookKey]);
};

export const resolveWebhookUrl = async (
  env: FeedWriteEnv,
  webhookKey: string,
): Promise<string | undefined> => {
  await ensureWebhookMigration(env);
  const registry = await loadWebhookRegistry(env);
  return nonempty(registry[webhookKey]);
};

export const setWebhook = async (
  env: FeedWriteEnv,
  name: string,
  webhookUrl: string,
): Promise<{ ok: true; webhook: PublicWebhook } | FeedMutationError> => {
  const key = name.trim();
  if (!WEBHOOK_KEY.test(key)) {
    return { ok: false, message: "Webhook の名前は英数字、_、- だけです。" };
  }
  const checked = validateWebhookUrl(webhookUrl);
  if (!checked.ok) {
    return { ok: false, message: checked.message };
  }
  return withStoreLock(env.RSS_FEED_WORKER_KV, async () => {
    await ensureWebhookMigrationUnlocked(env);
    const registry = await loadWebhookRegistry(env);
    registry[key] = checked.url;
    await writeWebhookRegistry(env, registry);
    return { ok: true, webhook: { name: key, hint: checked.hint } };
  });
};

export const removeWebhook = async (
  env: FeedWriteEnv,
  name: string,
): Promise<{ ok: true; name: string } | FeedMutationError> => {
  const key = name.trim();
  return withStoreLock(env.RSS_FEED_WORKER_KV, async () => {
    await ensureWebhookMigrationUnlocked(env);
    const registry = await loadWebhookRegistry(env);
    if (!(key in registry)) {
      return { ok: false, message: `Webhook「${key}」はありません。` };
    }
    const feeds = await loadCatalogUnlocked(env);
    const usedBy = feeds
      .filter((feed) => {
        return feed.webhookKey === key;
      })
      .map((feed) => {
        return feed.id;
      });
    if (usedBy.length > 0) {
      return {
        ok: false,
        message: `Webhook「${key}」は ${usedBy.join(", ")} が使っています。`,
      };
    }
    delete registry[key];
    await writeWebhookRegistry(env, registry);
    return { ok: true, name: key };
  });
};

type WebhookPlan =
  | { ok: true; mode: "existing"; key: string }
  | {
      ok: true;
      mode: "store";
      key: string;
      url: string;
      usesFallbackName: boolean;
    };

const planWebhook = async (
  env: FeedWriteEnv,
  input: { webhookKey?: string; webhookUrl?: string; fallbackName: string },
): Promise<WebhookPlan | FeedMutationError> => {
  const url = input.webhookUrl?.trim() ?? "";
  const key = input.webhookKey?.trim() ?? "";
  if (url.length > 0) {
    const usesFallbackName = key.length === 0;
    const name = usesFallbackName ? input.fallbackName : key;
    if (!WEBHOOK_KEY.test(name)) {
      return { ok: false, message: "Webhook の名前は英数字、_、- だけです。" };
    }
    const checked = validateWebhookUrl(url);
    if (!checked.ok) {
      return { ok: false, message: checked.message };
    }
    return {
      ok: true,
      mode: "store",
      key: name,
      url: checked.url,
      usesFallbackName,
    };
  }
  if (key.length > 0) {
    if (!WEBHOOK_KEY.test(key)) {
      return { ok: false, message: "webhookKey の形式が正しくありません。" };
    }
    if (!(await resolveWebhookUrl(env, key))) {
      return {
        ok: false,
        message: `webhookKey「${key}」は登録されていません。`,
      };
    }
    return { ok: true, mode: "existing", key };
  }
  return { ok: false, message: "webhookKey か webhookUrl が必要です。" };
};

const storeWebhookUnlocked = async (
  env: FeedWriteEnv,
  key: string,
  url: string,
): Promise<void> => {
  await ensureWebhookMigrationUnlocked(env);
  const registry = await loadWebhookRegistry(env);
  registry[key] = url;
  await writeWebhookRegistry(env, registry);
};

const asStoredFeed = (value: unknown): StoredFeed | null => {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.postTitle !== "string" ||
    typeof record.rssUrl !== "string" ||
    typeof record.webhookKey !== "string" ||
    typeof record.enabled !== "boolean"
  ) {
    return null;
  }
  return {
    id: record.id,
    postTitle: record.postTitle,
    rssUrl: record.rssUrl,
    webhookKey: record.webhookKey,
    enabled: record.enabled,
  };
};

const readCatalog = (raw: string): StoredFeed[] => {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("feed catalog is not an array");
  }
  const feeds: StoredFeed[] = [];
  for (const item of parsed) {
    const feed = asStoredFeed(item);
    if (!feed) {
      throw new Error("feed catalog contains an invalid record");
    }
    feeds.push(feed);
  }
  return feeds;
};

const writeCatalog = async (
  env: FeedWriteEnv,
  feeds: StoredFeed[],
): Promise<void> => {
  await env.RSS_FEED_WORKER_KV.put(CATALOG_KEY, JSON.stringify(feeds));
};

const loadCatalogUnlocked = async (
  env: FeedWriteEnv,
): Promise<StoredFeed[]> => {
  const raw = await env.RSS_FEED_WORKER_KV.get(CATALOG_KEY);
  if (raw === null) {
    const seeded = defaultCatalog();
    await writeCatalog(env, seeded);
    return seeded;
  }
  return readCatalog(raw);
};

export const loadCatalog = async (env: FeedWriteEnv): Promise<StoredFeed[]> => {
  const raw = await env.RSS_FEED_WORKER_KV.get(CATALOG_KEY);
  if (raw !== null) {
    return readCatalog(raw);
  }
  return withStoreLock(env.RSS_FEED_WORKER_KV, async () => {
    return loadCatalogUnlocked(env);
  });
};

export const getEnabledFeedTargets = async (
  env: FeedWriteEnv,
): Promise<FeedTarget[]> => {
  const feeds = await loadCatalog(env);
  const targets: FeedTarget[] = [];
  for (const feed of feeds) {
    if (!feed.enabled) {
      continue;
    }
    const discordWebhookUrl = await resolveWebhookUrl(env, feed.webhookKey);
    if (!discordWebhookUrl) {
      console.error(`Missing webhook for feed ${feed.id} (${feed.webhookKey})`);
      continue;
    }
    targets.push({
      postTitle: feed.postTitle,
      rssUrl: feed.rssUrl,
      discordWebhookUrl,
    });
  }
  return targets;
};

const normalizeTitle = (value: string): string | null => {
  const title = value.trim();
  if (title.length === 0 || title.length > 80 || /[\r\n]/.test(title)) {
    return null;
  }
  return title;
};

const newFeedId = (): string => {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `f${Array.from(bytes, (byte) => {
    return byte.toString(16).padStart(2, "0");
  }).join("")}`;
};

const allocateFeedId = (feeds: StoredFeed[]): string => {
  let id = "";
  do {
    id = newFeedId();
  } while (
    feeds.some((feed) => {
      return feed.id === id;
    })
  );
  return id;
};

type SeenItem = { title: string; link: string; linkHash: string };

const markSeen = async (
  env: FeedWriteEnv,
  items: SeenItem[],
): Promise<number> => {
  for (const item of items) {
    await env.RSS_FEED_WORKER_KV.put(
      item.linkHash,
      JSON.stringify({ title: item.title, link: item.link }),
      { expirationTtl: SEEN_TTL_SECONDS },
    );
  }
  return items.length;
};

/**
 * すべてのカタログ書き込みで共通のコミット順序を強制する:
 * 1) ロック内で最新カタログと Webhook を再読込・再検証する
 * 2) 既読ハッシュを KV に書き込む（カタログ公開より先）
 * 3) 新規 Webhook URL があれば KV に保存する
 * 4) 最後にカタログを上書きする
 */
const commitFeedMutation = async (
  env: FeedWriteEnv,
  prepare: (feeds: StoredFeed[]) =>
    | {
        ok: true;
        feeds: StoredFeed[];
        feed: StoredFeed;
        webhook?: WebhookPlan;
        itemsToMark: SeenItem[];
      }
    | FeedMutationError,
): Promise<FeedMutation | FeedMutationError> => {
  return withStoreLock(env.RSS_FEED_WORKER_KV, async () => {
    const currentFeeds = await loadCatalogUnlocked(env);
    const prepared = prepare(currentFeeds);
    if (!prepared.ok) {
      return prepared;
    }
    if (
      prepared.webhook?.mode === "existing" &&
      !(await resolveWebhookUrlUnlocked(env, prepared.webhook.key))
    ) {
      return {
        ok: false,
        message: `webhookKey「${prepared.webhook.key}」は登録されていません。`,
      };
    }
    const marked =
      prepared.itemsToMark.length > 0
        ? await markSeen(env, prepared.itemsToMark)
        : 0;
    if (prepared.webhook?.mode === "store") {
      await storeWebhookUnlocked(
        env,
        prepared.webhook.key,
        prepared.webhook.url,
      );
    }
    await writeCatalog(env, prepared.feeds);
    return { ok: true, feed: toPublicFeed(prepared.feed), marked };
  });
};

const loadParsedFeed = async (rssUrl: string, postTitle: string) => {
  try {
    const loaded = await loadFeedItems(rssUrl, postTitle);
    if (!loaded.ok) {
      const detail =
        loaded.status === "fetch_failed"
          ? `HTTP ${loaded.httpStatus}`
          : "RSS として解釈できない";
      return {
        ok: false as const,
        message: `${postTitle} を確認できませんでした (${detail})。保存していません。`,
      };
    }
    return { ok: true as const, items: loaded.items };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    return {
      ok: false as const,
      message: `${postTitle} を確認できませんでした (${message})。保存していません。`,
    };
  }
};

export interface AddFeedInput {
  id?: string;
  postTitle: string;
  rssUrl: string;
  webhookKey?: string;
  webhookUrl?: string;
  enabled?: boolean;
  markCurrentAsSeen?: boolean;
}

export const addFeed = async (
  env: FeedWriteEnv,
  input: AddFeedInput,
): Promise<FeedMutation | FeedMutationError> => {
  const postTitle = normalizeTitle(input.postTitle);
  if (!postTitle) {
    return {
      ok: false,
      message: "postTitle は 1〜80 文字で、改行は使えません。",
    };
  }
  const checked = validateFeedUrl(input.rssUrl);
  if (!checked.ok) {
    return checked;
  }
  const requestedId = input.id?.trim() ?? "";
  if (requestedId.length > 0 && !FEED_ID.test(requestedId)) {
    return {
      ok: false,
      message: "id は小文字、数字、ハイフンだけです。",
    };
  }
  const preflightFeeds = await loadCatalog(env);
  if (
    requestedId.length > 0 &&
    preflightFeeds.some((feed) => {
      return feed.id === requestedId;
    })
  ) {
    return { ok: false, message: `id「${requestedId}」は既にあります。` };
  }
  const tentativeId =
    requestedId.length > 0 ? requestedId : allocateFeedId(preflightFeeds);
  const webhook = await planWebhook(env, {
    webhookKey: input.webhookKey,
    webhookUrl: input.webhookUrl,
    fallbackName: `wh-${tentativeId}`,
  });
  if (!webhook.ok) {
    return webhook;
  }
  const loaded = await loadParsedFeed(checked.url, postTitle);
  if (!loaded.ok) {
    return loaded;
  }
  const itemsToMark = (input.markCurrentAsSeen ?? true) ? loaded.items : [];
  return commitFeedMutation(env, (feeds) => {
    let id = requestedId;
    if (id.length > 0) {
      if (
        feeds.some((feed) => {
          return feed.id === id;
        })
      ) {
        return { ok: false, message: `id「${id}」は既にあります。` };
      }
    } else {
      id = feeds.some((feed) => {
        return feed.id === tentativeId;
      })
        ? allocateFeedId(feeds)
        : tentativeId;
    }
    const resolvedWebhook: WebhookPlan =
      webhook.mode === "store" && webhook.usesFallbackName
        ? { ...webhook, key: `wh-${id}` }
        : webhook;
    const feed: StoredFeed = {
      id,
      postTitle,
      rssUrl: checked.url,
      webhookKey: resolvedWebhook.key,
      enabled: input.enabled ?? true,
    };
    return {
      ok: true,
      feeds: [...feeds, feed],
      feed,
      webhook: resolvedWebhook,
      itemsToMark,
    };
  });
};

export interface UpdateFeedInput {
  id: string;
  postTitle?: string;
  rssUrl?: string;
  webhookKey?: string;
  webhookUrl?: string;
  enabled?: boolean;
  markCurrentAsSeen?: boolean;
}

export const updateFeed = async (
  env: FeedWriteEnv,
  input: UpdateFeedInput,
): Promise<FeedMutation | FeedMutationError> => {
  const preflightFeeds = await loadCatalog(env);
  const preflightCurrent = preflightFeeds.find((feed) => {
    return feed.id === input.id;
  });
  if (!preflightCurrent) {
    return { ok: false, message: `id「${input.id}」のフィードはありません。` };
  }
  let nextTitle: string | undefined;
  if (input.postTitle !== undefined) {
    const normalized = normalizeTitle(input.postTitle);
    if (!normalized) {
      return {
        ok: false,
        message: "postTitle は 1〜80 文字で、改行は使えません。",
      };
    }
    nextTitle = normalized;
  }
  let webhookPlan: WebhookPlan | undefined;
  if (input.webhookUrl !== undefined || input.webhookKey !== undefined) {
    const webhook = await planWebhook(env, {
      webhookKey: input.webhookKey,
      webhookUrl: input.webhookUrl,
      fallbackName: `wh-${preflightCurrent.id}`,
    });
    if (!webhook.ok) {
      return webhook;
    }
    webhookPlan = webhook;
  }
  let nextRssUrl: string | undefined;
  let loadedItems: SeenItem[] = [];
  const urlChanged =
    input.rssUrl !== undefined &&
    input.rssUrl.trim() !== preflightCurrent.rssUrl;
  if (urlChanged) {
    const checked = validateFeedUrl(input.rssUrl ?? "");
    if (!checked.ok) {
      return checked;
    }
    const loaded = await loadParsedFeed(
      checked.url,
      nextTitle ?? preflightCurrent.postTitle,
    );
    if (!loaded.ok) {
      return loaded;
    }
    nextRssUrl = checked.url;
    loadedItems = loaded.items;
  }
  const itemsToMark =
    urlChanged && (input.markCurrentAsSeen ?? true) ? loadedItems : [];
  return commitFeedMutation(env, (feeds) => {
    const index = feeds.findIndex((feed) => {
      return feed.id === input.id;
    });
    if (index < 0) {
      return {
        ok: false,
        message: `id「${input.id}」のフィードはありません。`,
      };
    }
    const current = feeds[index] as StoredFeed;
    const next: StoredFeed = {
      id: current.id,
      postTitle: nextTitle ?? current.postTitle,
      rssUrl: nextRssUrl ?? current.rssUrl,
      webhookKey: webhookPlan?.key ?? current.webhookKey,
      enabled: input.enabled ?? current.enabled,
    };
    const nextFeeds = [...feeds];
    nextFeeds[index] = next;
    return {
      ok: true,
      feeds: nextFeeds,
      feed: next,
      webhook: webhookPlan,
      itemsToMark,
    };
  });
};

export const removeFeed = async (
  env: FeedWriteEnv,
  id: string,
): Promise<{ ok: true; id: string } | FeedMutationError> => {
  return withStoreLock(env.RSS_FEED_WORKER_KV, async () => {
    const feeds = await loadCatalogUnlocked(env);
    const next = feeds.filter((feed) => {
      return feed.id !== id;
    });
    if (next.length === feeds.length) {
      return { ok: false, message: `id「${id}」のフィードはありません。` };
    }
    await writeCatalog(env, next);
    return { ok: true, id };
  });
};
