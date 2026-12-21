import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface WranglerConfig {
  compatibility_date?: string;
  compatibility_flags?: string[];
  kv_namespaces?: Array<{ binding?: string }>;
  r2_buckets?: Array<{ binding?: string }>;
  d1_databases?: Array<{ binding?: string }>;
  services?: Array<{ binding?: string }>;
  durable_objects?: { bindings?: Array<{ name?: string }> };
  queues?: { producers?: Array<{ binding?: string }> };
  hyperdrive?: Array<{ binding?: string }>;
  vectorize?: Array<{ binding?: string }>;
  workflows?: Array<{ binding?: string }>;
  ai?: { binding?: string };
  browser?: { binding?: string };
  assets?: { binding?: string };
  vars?: Record<string, unknown>;
}

const FIX_HINT =
  "Run `npm run cf-typegen` without .dev.vars secrets; declare runtime secrets in src/env.d.ts.";

const stripJsonc = (raw: string): string => {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i] ?? "";
    const next = raw[i + 1] ?? "";

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,\s*([}\]])/g, "$1");
};

const parseWranglerConfig = (raw: string): WranglerConfig => {
  return JSON.parse(stripJsonc(raw)) as WranglerConfig;
};

const expectedConfigEnvKeys = (
  config: WranglerConfig,
): { bindings: Set<string>; vars: Set<string> } => {
  const bindings = new Set<string>();
  const add = (name: string | undefined) => {
    if (name) {
      bindings.add(name);
    }
  };

  for (const list of [
    config.kv_namespaces,
    config.r2_buckets,
    config.d1_databases,
    config.services,
    config.queues?.producers,
    config.hyperdrive,
    config.vectorize,
    config.workflows,
  ]) {
    for (const entry of list ?? []) {
      add(entry.binding);
    }
  }
  for (const entry of config.durable_objects?.bindings ?? []) {
    add(entry.name);
  }
  add(config.ai?.binding);
  add(config.browser?.binding);
  add(config.assets?.binding);

  const vars = new Set(Object.keys(config.vars ?? {}));
  return { bindings, vars };
};

const extractGeneratedEnvProperties = (
  dtsHeader: string,
): Map<string, string> => {
  const properties = new Map<string, string>();
  const blockPattern =
    /\binterface\s+(?:__BaseEnv_Env|Env)(?:\s+extends\s+[^{]+)?\s*\{([\s\S]*?)\}/g;

  for (const match of dtsHeader.matchAll(blockPattern)) {
    const body = match[1] ?? "";
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//") || line.startsWith("/*")) {
        continue;
      }
      const propMatch =
        /^(?:readonly\s+)?(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][A-Za-z0-9_$]*))\??\s*:\s*([^;]+);?$/.exec(
          line,
        );
      if (!propMatch) {
        continue;
      }
      const key = propMatch[1] ?? propMatch[2] ?? propMatch[3];
      const typeText = (propMatch[4] ?? "").trim();
      if (key) {
        properties.set(key, typeText);
      }
    }
  }

  return properties;
};

const findWorkerConfigurationDrift = (
  wranglerRaw: string,
  dtsRaw: string,
): string[] => {
  const errors: string[] = [];
  const config = parseWranglerConfig(wranglerRaw);
  const { bindings, vars } = expectedConfigEnvKeys(config);
  const expectedKeys = new Set([...bindings, ...vars]);

  const runtimeBoundary = dtsRaw.indexOf("// Begin runtime types");
  const dtsHeader =
    runtimeBoundary >= 0 ? dtsRaw.slice(0, runtimeBoundary) : dtsRaw;

  const actualProps = extractGeneratedEnvProperties(dtsHeader);

  for (const key of expectedKeys) {
    if (!actualProps.has(key)) {
      errors.push(
        `worker-configuration.d.ts is missing "${key}" declared in wrangler.jsonc. ${FIX_HINT}`,
      );
    }
  }

  for (const key of actualProps.keys()) {
    if (!expectedKeys.has(key)) {
      errors.push(
        `worker-configuration.d.ts declares unexpected Env key "${key}" not present in wrangler.jsonc (likely leaked from local .dev.vars). ${FIX_HINT}`,
      );
    }
  }

  for (const varKey of vars) {
    const varType = actualProps.get(varKey);
    if (varType !== undefined && varType !== "string") {
      errors.push(
        `worker-configuration.d.ts narrows var "${varKey}" to ${varType} instead of string (generated without --strict-vars=false). ${FIX_HINT}`,
      );
    }
  }

  const runtimeLine = dtsHeader
    .split(/\r?\n/)
    .find((line) =>
      line.startsWith("// Runtime types generated with workerd@"),
    );
  if (!runtimeLine) {
    errors.push(
      `worker-configuration.d.ts is missing the Wrangler runtime types header comment. ${FIX_HINT}`,
    );
  } else {
    const match =
      /^\/\/ Runtime types generated with workerd@[^\s]+\s+(\S+)(?:\s+(.*))?$/.exec(
        runtimeLine.trim(),
      );
    if (!match) {
      errors.push(
        `worker-configuration.d.ts has an unrecognized runtime header: ${runtimeLine}. ${FIX_HINT}`,
      );
    } else {
      const generatedDate = match[1];
      const generatedFlags = (match[2] ?? "")
        .trim()
        .split(/\s+/)
        .filter((flag) => flag.length > 0)
        .sort();
      const expectedDate = config.compatibility_date ?? "";
      const expectedFlags = [...(config.compatibility_flags ?? [])].sort();

      if (generatedDate !== expectedDate) {
        errors.push(
          `worker-configuration.d.ts compatibility_date (${generatedDate}) does not match wrangler.jsonc (${expectedDate}). ${FIX_HINT}`,
        );
      }
      if (generatedFlags.join(" ") !== expectedFlags.join(" ")) {
        errors.push(
          `worker-configuration.d.ts compatibility_flags ([${generatedFlags.join(", ")}]) do not match wrangler.jsonc ([${expectedFlags.join(", ")}]). ${FIX_HINT}`,
        );
      }
    }
  }

  return errors;
};

describe("worker-configuration.d.ts sync", () => {
  const rootDir = resolve(__dirname, "..");
  const wranglerRaw = readFileSync(resolve(rootDir, "wrangler.jsonc"), "utf8");
  const dtsRaw = readFileSync(
    resolve(rootDir, "worker-configuration.d.ts"),
    "utf8",
  );

  it("matches wrangler.jsonc bindings, widened vars, and compatibility settings without leaked secrets", () => {
    expect(findWorkerConfigurationDrift(wranglerRaw, dtsRaw)).toEqual([]);
  });

  it("ignores workerd patch bumps from Dependabot when wrangler.jsonc settings still match", () => {
    const bumpedWorkerd = dtsRaw.replace(
      /workerd@[^\s]+/,
      "workerd@1.20990101.0",
    );
    expect(findWorkerConfigurationDrift(wranglerRaw, bumpedWorkerd)).toEqual(
      [],
    );
  });

  it("catches leaked .dev.vars secrets, missing nodejs_compat, and strict literal vars", () => {
    const staleDts = `
// Generated by Wrangler by running \`wrangler types\` (hash: ed4eb2062dab492fd2ec03ef375d441d)
// Runtime types generated with workerd@1.20250813.0 2025-05-06
declare namespace Cloudflare {
  interface Env {
    RSS_FEED_WORKER_KV: KVNamespace;
    DISCORD_WEBHOOK_URL_IT: string;
    ENABLE_HTTP_REQUEST: "false";
  }
}
// Begin runtime types
`;
    const errors = findWorkerConfigurationDrift(wranglerRaw, staleDts);
    expect(errors.some((e) => e.includes("DISCORD_WEBHOOK_URL_IT"))).toBe(true);
    expect(errors.some((e) => e.includes("compatibility_flags"))).toBe(true);
    expect(errors.some((e) => e.includes('var "ENABLE_HTTP_REQUEST"'))).toBe(
      true,
    );
  });
});
