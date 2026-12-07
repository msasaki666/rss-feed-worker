import type { Feed } from "htmlparser2";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addFeed,
  CATALOG_KEY,
  loadCatalog,
  removeFeed,
  removeWebhook,
  resolveWebhookUrl,
  setWebhook,
  updateFeed,
  WEBHOOKS_KEY,
} from "../src/feed-store";
import * as rss from "../src/rss";
import { memoryKv } from "./memory-kv";
import { IT_WEBHOOK_URL, SCIENCE_WEBHOOK_URL } from "./webhook-fixtures";

const envFor = (bucket: ReturnType<typeof memoryKv>): Env => {
  return {
    RSS_FEED_WORKER_KV: bucket.kv,
    DISCORD_WEBHOOK_URL_IT: IT_WEBHOOK_URL,
    DISCORD_WEBHOOK_URL_SCIENCE: SCIENCE_WEBHOOK_URL,
  } as unknown as Env;
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const stubParsedFeed = (
  fetchImpl: (url: string) => Promise<Response>,
  itemsByUrl: Record<
    string,
    Array<{ id: undefined; title: string; link: string; linkHash: string }>
  > = {},
) => {
  vi.spyOn(rss, "fetchFeed").mockImplementation(fetchImpl);
  vi.spyOn(rss, "parseFeedSafely").mockImplementation((body: string) => {
    return { title: body } as unknown as Feed;
  });
  vi.spyOn(rss, "extractItems").mockImplementation(async (feed: Feed) => {
    const key = feed.title ?? "";
    return (
      itemsByUrl[key] ?? [
        {
          id: undefined,
          title: "既存",
          link: `https://example.com/${key || "item"}`,
          linkHash: `hash-${key || "item"}`,
        },
      ]
    );
  });
};

describe("feed store concurrency and commit ordering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves concurrent add and remove edits while an RSS fetch is in flight", async () => {
    const bucket = memoryKv();
    const env = envFor(bucket);
    const slowFetch = deferred<Response>();
    const slowStarted = deferred<void>();

    stubParsedFeed(async (url: string) => {
      if (url === "https://example.com/slow.xml") {
        slowStarted.resolve();
        return slowFetch.promise;
      }
      return new Response("fast", { status: 200 });
    });

    const slowAdd = addFeed(env, {
      id: "slow-feed",
      postTitle: "Slow",
      rssUrl: "https://example.com/slow.xml",
      webhookKey: "IT",
    });

    await slowStarted.promise;

    const removed = await removeFeed(env, "wired-japan");
    expect(removed.ok).toBe(true);

    const fastAdd = await addFeed(env, {
      id: "fast-feed",
      postTitle: "Fast",
      rssUrl: "https://example.com/fast.xml",
      webhookKey: "IT",
    });
    expect(fastAdd.ok).toBe(true);

    slowFetch.resolve(new Response("slow", { status: 200 }));
    const slowResult = await slowAdd;
    expect(slowResult.ok).toBe(true);

    const ids = (await loadCatalog(env)).map((feed) => feed.id);
    expect(ids).toEqual(["hatena-it", "fast-feed", "slow-feed"]);
  });

  it("does not resurrect a deleted feed when updateFeed finishes after removeFeed", async () => {
    const bucket = memoryKv();
    const env = envFor(bucket);
    const slowFetch = deferred<Response>();
    const slowStarted = deferred<void>();

    stubParsedFeed(async () => {
      slowStarted.resolve();
      return slowFetch.promise;
    });

    const pendingUpdate = updateFeed(env, {
      id: "wired-japan",
      rssUrl: "https://example.com/moved.xml",
    });

    await slowStarted.promise;
    expect((await removeFeed(env, "wired-japan")).ok).toBe(true);

    bucket.puts.length = 0;
    slowFetch.resolve(new Response("moved", { status: 200 }));
    const result = await pendingUpdate;

    expect(result.ok).toBe(false);
    expect((await loadCatalog(env)).map((feed) => feed.id)).toEqual([
      "hatena-it",
    ]);
    expect(bucket.puts).toEqual([]);
  });

  it("preserves concurrent field updates on the same feed during an RSS URL change", async () => {
    const bucket = memoryKv();
    const env = envFor(bucket);
    const slowFetch = deferred<Response>();
    const slowStarted = deferred<void>();

    stubParsedFeed(async () => {
      slowStarted.resolve();
      return slowFetch.promise;
    });

    const urlUpdate = updateFeed(env, {
      id: "hatena-it",
      rssUrl: "https://example.com/new-it.xml",
    });

    await slowStarted.promise;
    const titleUpdate = await updateFeed(env, {
      id: "hatena-it",
      postTitle: "はてブ IT 改",
    });
    expect(titleUpdate.ok).toBe(true);

    slowFetch.resolve(new Response("new-it", { status: 200 }));
    const urlResult = await urlUpdate;
    expect(urlResult.ok).toBe(true);

    const saved = (await loadCatalog(env)).find(
      (feed) => feed.id === "hatena-it",
    );
    expect(saved).toMatchObject({
      id: "hatena-it",
      postTitle: "はてブ IT 改",
      rssUrl: "https://example.com/new-it.xml",
    });
  });

  it("rejects duplicate ids when two concurrent addFeed calls race", async () => {
    const bucket = memoryKv();
    const env = envFor(bucket);
    const firstFetch = deferred<Response>();
    const secondFetch = deferred<Response>();
    let calls = 0;
    const bothStarted = deferred<void>();

    stubParsedFeed(async () => {
      calls += 1;
      if (calls === 1) {
        return firstFetch.promise;
      }
      bothStarted.resolve();
      return secondFetch.promise;
    });

    const first = addFeed(env, {
      id: "race-id",
      postTitle: "First",
      rssUrl: "https://example.com/1.xml",
      webhookKey: "IT",
    });
    const second = addFeed(env, {
      id: "race-id",
      postTitle: "Second",
      rssUrl: "https://example.com/2.xml",
      webhookKey: "IT",
    });

    await bothStarted.promise;
    firstFetch.resolve(new Response("one", { status: 200 }));
    secondFetch.resolve(new Response("two", { status: 200 }));

    const results = await Promise.all([first, second]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);

    const matching = (await loadCatalog(env)).filter(
      (feed) => feed.id === "race-id",
    );
    expect(matching).toHaveLength(1);
  });

  it("rejects addFeed when its webhookKey is removed while RSS fetch is in flight", async () => {
    const bucket = memoryKv();
    const env = envFor(bucket);
    const created = await setWebhook(
      env,
      "TEMP",
      "https://discord.com/api/webhooks/42/TempToken1234",
    );
    expect(created.ok).toBe(true);

    const slowFetch = deferred<Response>();
    const slowStarted = deferred<void>();
    stubParsedFeed(async () => {
      slowStarted.resolve();
      return slowFetch.promise;
    });

    const pendingAdd = addFeed(env, {
      id: "temp-feed",
      postTitle: "Temp",
      rssUrl: "https://example.com/temp.xml",
      webhookKey: "TEMP",
    });

    await slowStarted.promise;
    expect((await removeWebhook(env, "TEMP")).ok).toBe(true);

    bucket.puts.length = 0;
    slowFetch.resolve(new Response("temp", { status: 200 }));
    const result = await pendingAdd;

    expect(result.ok).toBe(false);
    expect((await loadCatalog(env)).some((f) => f.id === "temp-feed")).toBe(
      false,
    );
    expect(bucket.puts).toEqual([]);
  });

  it("writes seen hashes and migrates webhooks before exposing a new feed with webhookUrl", async () => {
    const bucket = memoryKv();
    const env = envFor(bucket);
    stubParsedFeed(async () => {
      return new Response("direct", { status: 200 });
    });
    bucket.puts.length = 0;

    const added = await addFeed(env, {
      id: "direct-hook",
      postTitle: "Direct",
      rssUrl: "https://example.com/direct.xml",
      webhookUrl: "https://discord.com/api/webhooks/55/DirectToken5555",
    });

    expect(added.ok).toBe(true);
    const keys = bucket.puts.map((put) => put.key);
    expect(keys.indexOf("hash-direct")).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf("hash-direct")).toBeLessThan(
      keys.lastIndexOf(CATALOG_KEY),
    );
    expect(keys.lastIndexOf(WEBHOOKS_KEY)).toBeLessThan(
      keys.lastIndexOf(CATALOG_KEY),
    );
    expect(await resolveWebhookUrl(env, "IT")).toBe(IT_WEBHOOK_URL);
    expect(await resolveWebhookUrl(env, "SCIENCE")).toBe(SCIENCE_WEBHOOK_URL);
    expect(await resolveWebhookUrl(env, "wh-direct-hook")).toBe(
      "https://discord.com/api/webhooks/55/DirectToken5555",
    );
  });
});
