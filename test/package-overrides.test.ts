import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type Semver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

type Bound = {
  version: Semver;
  inclusive: boolean;
};

type OverrideMap = {
  [key: string]: string | OverrideMap;
};

type PackageJson = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  overrides?: OverrideMap;
};

type LockfilePackage = {
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

type PackageLock = {
  packages?: Record<string, LockfilePackage>;
};

type FlattenedOverride = {
  scopePath: string[];
  target: string;
  spec: string;
};

type OverrideViolation = {
  overridePath: string;
  target: string;
  spec: string;
  reason: string;
};

function parseSemver(raw: string): Semver | null {
  const cleaned =
    raw
      .trim()
      .replace(/^[v=]+/, "")
      .split("+")[0] ?? "";
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

function compareUpperBounds(a: Bound, b: Bound): number {
  const cmp = compareSemver(a.version, b.version);
  if (cmp !== 0) return cmp;
  if (a.inclusive === b.inclusive) return 0;
  return a.inclusive ? 1 : -1;
}

function compareLowerBounds(a: Bound, b: Bound): number {
  const cmp = compareSemver(a.version, b.version);
  if (cmp !== 0) return cmp;
  if (a.inclusive === b.inclusive) return 0;
  return a.inclusive ? -1 : 1;
}

function parsePartial(raw: string): {
  major: number;
  minor?: number;
  patch?: number;
  prerelease: string[];
} | null {
  const cleaned = raw.trim().replace(/^v/, "").split("+")[0] ?? "";
  const [core = "", pre] = cleaned.split("-", 2);
  const parts = core.split(".");
  if (parts.length < 1 || parts.length > 3) return null;
  const parsePart = (part: string | undefined): number | undefined | null => {
    if (part === undefined || part === "x" || part === "X" || part === "*") {
      return undefined;
    }
    if (!/^\d+$/.test(part)) return null;
    return Number(part);
  };
  const major = parsePart(parts[0]);
  if (major === undefined || major === null) return null;
  const minor = parsePart(parts[1]);
  if (minor === null) return null;
  const patch = parsePart(parts[2]);
  if (patch === null) return null;
  return {
    major,
    minor,
    patch,
    prerelease: pre ? pre.split(".") : [],
  };
}

function tokenUpperBound(token: string): Bound | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === "*" || trimmed === "x" || trimmed === "X") {
    return null;
  }
  if (trimmed.startsWith(">=") || trimmed.startsWith(">")) {
    return null;
  }
  if (trimmed.startsWith("<=")) {
    const partial = parsePartial(trimmed.slice(2));
    if (!partial) return null;
    if (partial.minor === undefined) {
      return {
        version: {
          major: partial.major + 1,
          minor: 0,
          patch: 0,
          prerelease: ["0"],
        },
        inclusive: false,
      };
    }
    if (partial.patch === undefined) {
      return {
        version: {
          major: partial.major,
          minor: partial.minor + 1,
          patch: 0,
          prerelease: ["0"],
        },
        inclusive: false,
      };
    }
    return {
      version: {
        major: partial.major,
        minor: partial.minor,
        patch: partial.patch,
        prerelease: partial.prerelease,
      },
      inclusive: true,
    };
  }
  if (trimmed.startsWith("<")) {
    const partial = parsePartial(trimmed.slice(1));
    if (!partial) return null;
    return {
      version: {
        major: partial.major,
        minor: partial.minor ?? 0,
        patch: partial.patch ?? 0,
        prerelease: partial.prerelease,
      },
      inclusive: false,
    };
  }
  if (trimmed.startsWith("^")) {
    const partial = parsePartial(trimmed.slice(1));
    if (!partial) return null;
    if (partial.major > 0 || partial.minor === undefined) {
      return {
        version: {
          major: partial.major + 1,
          minor: 0,
          patch: 0,
          prerelease: ["0"],
        },
        inclusive: false,
      };
    }
    if (partial.minor > 0 || partial.patch === undefined) {
      return {
        version: {
          major: 0,
          minor: partial.minor + 1,
          patch: 0,
          prerelease: ["0"],
        },
        inclusive: false,
      };
    }
    return {
      version: {
        major: 0,
        minor: 0,
        patch: partial.patch + 1,
        prerelease: ["0"],
      },
      inclusive: false,
    };
  }
  if (trimmed.startsWith("~")) {
    const partial = parsePartial(trimmed.slice(1));
    if (!partial) return null;
    if (partial.minor === undefined) {
      return {
        version: {
          major: partial.major + 1,
          minor: 0,
          patch: 0,
          prerelease: ["0"],
        },
        inclusive: false,
      };
    }
    return {
      version: {
        major: partial.major,
        minor: partial.minor + 1,
        patch: 0,
        prerelease: ["0"],
      },
      inclusive: false,
    };
  }
  const exact = trimmed.startsWith("=") ? trimmed.slice(1) : trimmed;
  const partial = parsePartial(exact);
  if (!partial) return null;
  if (partial.minor === undefined) {
    return {
      version: {
        major: partial.major + 1,
        minor: 0,
        patch: 0,
        prerelease: ["0"],
      },
      inclusive: false,
    };
  }
  if (partial.patch === undefined) {
    return {
      version: {
        major: partial.major,
        minor: partial.minor + 1,
        patch: 0,
        prerelease: ["0"],
      },
      inclusive: false,
    };
  }
  return {
    version: {
      major: partial.major,
      minor: partial.minor,
      patch: partial.patch,
      prerelease: partial.prerelease,
    },
    inclusive: true,
  };
}

function tokenLowerBound(token: string): Bound | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === "*" || trimmed === "x" || trimmed === "X") {
    return null;
  }
  if (trimmed.startsWith("<=") || trimmed.startsWith("<")) {
    return null;
  }
  const op = trimmed.startsWith(">=")
    ? ">="
    : trimmed.startsWith(">")
      ? ">"
      : trimmed.startsWith("^") ||
          trimmed.startsWith("~") ||
          trimmed.startsWith("=")
        ? trimmed[0]
        : "";
  const partial = parsePartial(trimmed.slice(op.length));
  if (!partial) return null;
  return {
    version: {
      major: partial.major,
      minor: partial.minor ?? 0,
      patch: partial.patch ?? 0,
      prerelease: partial.prerelease,
    },
    inclusive: op !== ">",
  };
}

function normalizeRangeSpacing(branch: string): string {
  return branch.trim().replace(/([<>]=?|[=~^])\s+/g, "$1");
}

function parseUpperBound(range: string): Bound | null {
  const branches = range.split("||");
  let highest: Bound | null = null;
  for (const branch of branches) {
    const trimmed = normalizeRangeSpacing(branch);
    const hyphen = /^([^\s]+)\s+-\s+([^\s]+)$/.exec(trimmed);
    const branchUpper = hyphen
      ? tokenUpperBound(`<=${hyphen[2]}`)
      : trimmed
          .split(/\s+/)
          .map(tokenUpperBound)
          .reduce<Bound | null>((acc, cur) => {
            if (!cur) return acc;
            if (!acc) return cur;
            return compareUpperBounds(cur, acc) < 0 ? cur : acc;
          }, null);
    if (branchUpper === null) {
      return null;
    }
    if (!highest || compareUpperBounds(branchUpper, highest) > 0) {
      highest = branchUpper;
    }
  }
  return highest;
}

function parseLowerBound(range: string): Bound | null {
  const branches = range.split("||");
  let lowest: Bound | null = null;
  for (const branch of branches) {
    const trimmed = normalizeRangeSpacing(branch);
    const hyphen = /^([^\s]+)\s+-\s+([^\s]+)$/.exec(trimmed);
    const branchLower = hyphen
      ? tokenLowerBound(`>=${hyphen[1]}`)
      : trimmed
          .split(/\s+/)
          .map(tokenLowerBound)
          .reduce<Bound | null>((acc, cur) => {
            if (!cur) return acc;
            if (!acc) return cur;
            return compareLowerBounds(cur, acc) > 0 ? cur : acc;
          }, null);
    if (branchLower === null) {
      return null;
    }
    if (!lowest || compareLowerBounds(branchLower, lowest) < 0) {
      lowest = branchLower;
    }
  }
  return lowest;
}

function isUpperBelowVersion(upper: Bound, target: Semver): boolean {
  const cmp = compareSemver(upper.version, target);
  return upper.inclusive ? cmp < 0 : cmp <= 0;
}

function isUpperBelowLower(upper: Bound, lower: Bound): boolean {
  const cmp = compareSemver(upper.version, lower.version);
  if (cmp < 0) return true;
  if (cmp > 0) return false;
  return !(upper.inclusive && lower.inclusive);
}

function parseOverrideKey(key: string): { name: string; range?: string } {
  const atIndex = key.startsWith("@") ? key.indexOf("@", 1) : key.indexOf("@");
  if (atIndex === -1) {
    return { name: key };
  }
  return {
    name: key.slice(0, atIndex),
    range: key.slice(atIndex + 1),
  };
}

function flattenOverrides(
  overrides: OverrideMap | undefined,
  scopePath: string[] = [],
): FlattenedOverride[] {
  if (!overrides) return [];
  const entries: FlattenedOverride[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string") {
      if (key === ".") {
        const parent = scopePath[scopePath.length - 1];
        if (parent) {
          entries.push({
            scopePath: scopePath.slice(0, -1),
            target: parseOverrideKey(parent).name,
            spec: value,
          });
        }
      } else {
        entries.push({
          scopePath,
          target: parseOverrideKey(key).name,
          spec: value,
        });
      }
    } else if (value && typeof value === "object") {
      entries.push(...flattenOverrides(value, [...scopePath, key]));
    }
  }
  return entries;
}

function extractPackageName(lockPath: string): string | null {
  if (!lockPath) return null;
  const marker = "node_modules/";
  const idx = lockPath.lastIndexOf(marker);
  if (idx === -1) return null;
  return lockPath.slice(idx + marker.length);
}

function resolveOverrideSpec(
  spec: string,
  target: string,
  pkg: PackageJson,
): string | null {
  if (!spec.startsWith("$")) {
    return spec;
  }
  const refName = spec === "$" ? target : spec.slice(1);
  return (
    pkg.dependencies?.[refName] ??
    pkg.devDependencies?.[refName] ??
    pkg.optionalDependencies?.[refName] ??
    pkg.peerDependencies?.[refName] ??
    null
  );
}

function findDowngradingOverrides(
  pkg: PackageJson,
  lockfile: PackageLock,
): OverrideViolation[] {
  const packages = lockfile.packages ?? {};
  const violations: OverrideViolation[] = [];

  for (const entry of flattenOverrides(pkg.overrides)) {
    const overridePath = [...entry.scopePath, entry.target].join(" > ");
    const resolvedSpec = resolveOverrideSpec(entry.spec, entry.target, pkg);
    if (!resolvedSpec) {
      violations.push({
        overridePath,
        target: entry.target,
        spec: entry.spec,
        reason: `references "${entry.spec}", which is not declared in root dependencies`,
      });
      continue;
    }

    const upperBound = parseUpperBound(resolvedSpec);
    if (!upperBound) {
      continue;
    }

    for (const [lockPath, meta] of Object.entries(packages)) {
      if (extractPackageName(lockPath) === entry.target && meta.version) {
        const resolved = parseSemver(meta.version);
        if (resolved && isUpperBelowVersion(upperBound, resolved)) {
          violations.push({
            overridePath,
            target: entry.target,
            spec: entry.spec,
            reason: `pins below lockfile resolved ${lockPath}@${meta.version}`,
          });
        }
      }
    }

    const parentKey = entry.scopePath[entry.scopePath.length - 1];
    const parentFilter = parentKey ? parseOverrideKey(parentKey) : null;

    for (const [lockPath, meta] of Object.entries(packages)) {
      const ownerName = extractPackageName(lockPath);
      if (parentFilter && ownerName !== parentFilter.name) {
        continue;
      }
      const depGroups =
        lockPath === ""
          ? [meta.dependencies, meta.devDependencies, meta.optionalDependencies]
          : [meta.dependencies, meta.optionalDependencies];

      for (const deps of depGroups) {
        const requiredRange = deps?.[entry.target];
        if (!requiredRange) continue;
        const requiredLower = parseLowerBound(requiredRange);
        if (requiredLower && isUpperBelowLower(upperBound, requiredLower)) {
          const ownerLabel = ownerName
            ? `${ownerName}@${meta.version ?? "unknown"}`
            : "<root>";
          violations.push({
            overridePath,
            target: entry.target,
            spec: entry.spec,
            reason: `downgrades ${ownerLabel} requirement "${requiredRange}"`,
          });
        }
      }
    }
  }

  return violations;
}

describe("package.json overrides", () => {
  const rootDir = resolve(__dirname, "..");
  const pkg = JSON.parse(
    readFileSync(resolve(rootDir, "package.json"), "utf8"),
  ) as PackageJson;
  const lockfile = JSON.parse(
    readFileSync(resolve(rootDir, "package-lock.json"), "utf8"),
  ) as PackageLock;

  it("does not pin any override lower than lockfile resolved or required versions", () => {
    const violations = findDowngradingOverrides(pkg, lockfile);
    expect(violations).toEqual([]);
  });

  it("fails on the historical pinned overrides from main", () => {
    const historicalPkg: PackageJson = {
      ...pkg,
      overrides: {
        sharp: "0.35.5",
        undici: "7.30.1",
        ws: "8.21.0",
        wrangler: {
          esbuild: "0.28.1",
        },
      },
    };
    const violations = findDowngradingOverrides(historicalPkg, lockfile);
    expect(violations.map((v) => v.overridePath)).toEqual(
      expect.arrayContaining(["undici", "ws", "wrangler > esbuild"]),
    );
  });

  it("allows minimum range (>=) overrides without downgrading", () => {
    const minimumRangePkg: PackageJson = {
      ...pkg,
      overrides: {
        undici: ">=7.30.1",
        ws: ">=8.23.0",
        wrangler: {
          esbuild: ">=0.28.1",
        },
      },
    };
    expect(findDowngradingOverrides(minimumRangePkg, lockfile)).toEqual([]);
  });

  it("catches downgrades even when the lockfile itself was already downgraded by the override", () => {
    const downgradedPkg: PackageJson = {
      overrides: {
        undici: "7.30.1",
        wrangler: {
          esbuild: "0.28.1",
        },
      },
    };
    const downgradedLock: PackageLock = {
      packages: {
        "node_modules/undici": { version: "7.30.1" },
        "node_modules/esbuild": { version: "0.28.1" },
        "node_modules/wrangler": {
          version: "4.168.0",
          dependencies: {
            undici: "7.30.2",
            esbuild: "0.28.2",
          },
        },
      },
    };
    const violations = findDowngradingOverrides(downgradedPkg, downgradedLock);
    expect(violations.map((v) => v.overridePath)).toEqual([
      "undici",
      "wrangler > esbuild",
    ]);
  });
});
