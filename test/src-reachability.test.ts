import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const stripComments = (source: string): string => {
  let out = "";
  let quote: '"' | "'" | "`" | null = null;
  let escaped = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (quote !== null) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
};

const readMainEntry = (rootDir: string): string => {
  const raw = readFileSync(resolve(rootDir, "wrangler.jsonc"), "utf8");
  const stripped = stripComments(raw).replace(/,\s*([}\]])/g, "$1");
  const config = JSON.parse(stripped) as { main?: string };
  if (!config.main) {
    throw new Error("wrangler.jsonc is missing a main entrypoint");
  }
  return resolve(rootDir, config.main);
};

const listSourceFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      files.push(fullPath);
    }
  }
  return files.sort();
};

const extractRelativeSpecifiers = (source: string): string[] => {
  const cleaned = stripComments(source);
  const specifiers: string[] = [];
  const patterns = [
    /\b(?:import|export)\b[\s\S]*?\bfrom\s*["'](\.[^"']+)["']/g,
    /\bimport\s*["'](\.[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier) {
        specifiers.push(specifier);
      }
    }
  }
  return specifiers;
};

const resolveRelativeModule = (
  fromFile: string,
  specifier: string,
  knownFiles: Set<string>,
): string | null => {
  const baseDir = dirname(fromFile);
  const normalized = specifier.replace(/\.js$/, ".ts");
  const candidates = [
    resolve(baseDir, normalized),
    resolve(baseDir, `${normalized}.ts`),
    resolve(baseDir, normalized, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) {
      return candidate;
    }
  }
  return null;
};

const findUnreachableSourceFiles = (rootDir: string): string[] => {
  const srcDir = resolve(rootDir, "src");
  const allFiles = listSourceFiles(srcDir);
  const knownFiles = new Set(allFiles);
  const entry = readMainEntry(rootDir);

  const visited = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current) || !knownFiles.has(current)) {
      continue;
    }
    visited.add(current);
    const source = readFileSync(current, "utf8");
    for (const specifier of extractRelativeSpecifiers(source)) {
      const resolved = resolveRelativeModule(current, specifier, knownFiles);
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  return allFiles
    .filter((file) => !visited.has(file))
    .map((file) => relative(rootDir, file));
};

describe("src/ module reachability", () => {
  const rootDir = resolve(__dirname, "..");

  it("has no unreachable .ts files under src/ outside the Worker entrypoint graph", () => {
    const unreachable = findUnreachableSourceFiles(rootDir);
    expect(
      unreachable,
      `Unreachable file(s) under src/ (not reachable from wrangler.jsonc main): ${unreachable.join(", ")}. Remove unused code or move test-only helpers under test/.`,
    ).toEqual([]);
  });
});
