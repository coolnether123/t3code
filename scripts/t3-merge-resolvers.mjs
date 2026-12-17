#!/usr/bin/env node
// Deterministic resolvers for merge conflicts the PC fork hits on every upstream nightly.
// Translation catalogs are generated, key-addressed JSON: both sides add or move keys near each
// other, so line merges conflict even when no key disagrees. A key-level three-way merge resolves
// them exactly and reports any key both sides changed differently.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const catalogPattern =
  /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Each top-level entry starts with a two-space-indented key. Reusing the raw block of the side a
// value came from preserves the formatter's wrapping byte for byte.
export function catalogEntries(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "{") throw new Error("Catalog does not start with {");
  const blocks = new Map();
  let key = null;
  let block = [];
  const flush = () => {
    if (key !== null) blocks.set(key, block.join("\n").replace(/,$/, ""));
  };
  for (const line of lines.slice(1)) {
    const start = /^ {2}("(?:[^"\\]|\\.)*"): /.exec(line);
    if (start) {
      flush();
      key = JSON.parse(start[1]);
      block = [line];
    } else if (line === "}") {
      flush();
      key = null;
      break;
    } else if (key !== null) block.push(line);
    else if (line.trim()) throw new Error("Unexpected catalog line");
  }
  if (blocks.size !== Object.keys(JSON.parse(text)).length)
    throw new Error("Catalog entries are not one key per block");
  return blocks;
}

export function renderCatalog(blocks) {
  const all = [...blocks.values()];
  return all.length ? `{\n${all.join(",\n")}\n}\n` : "{}\n";
}

// Order: ours, with each theirs-only key placed after its nearest preceding key in theirs.
function order(oursKeys, theirsKeys, keep) {
  const result = oursKeys.filter(keep);
  const placed = new Set(result);
  let previous = null;
  for (const key of theirsKeys) {
    if (!placed.has(key) && keep(key)) {
      const at = previous === null ? -1 : result.indexOf(previous);
      result.splice(at + 1, 0, key);
      placed.add(key);
    }
    if (placed.has(key)) previous = key;
  }
  return result;
}

export function mergeCatalog(baseText, oursText, theirsText) {
  const base = baseText ? JSON.parse(baseText) : {};
  const ours = JSON.parse(oursText);
  const theirs = JSON.parse(theirsText);
  const oursRaw = catalogEntries(oursText);
  const theirsRaw = catalogEntries(theirsText);
  const conflicts = [];
  const raw = new Map();
  for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs), ...Object.keys(base)])) {
    const b = Object.hasOwn(base, key) ? base[key] : undefined;
    const o = Object.hasOwn(ours, key) ? ours[key] : undefined;
    const t = Object.hasOwn(theirs, key) ? theirs[key] : undefined;
    let take = "ours";
    if (same(o, t) || same(t, b)) take = o === undefined ? null : "ours";
    else if (same(o, b)) take = t === undefined ? null : "theirs";
    else conflicts.push(key);
    if (take === "ours" && o !== undefined) raw.set(key, oursRaw.get(key));
    if (take === "theirs") raw.set(key, theirsRaw.get(key));
  }
  const keys = order(Object.keys(ours), Object.keys(theirs), (k) => raw.has(k));
  const text = renderCatalog(new Map(keys.map((k) => [k, raw.get(k)])));
  JSON.parse(text);
  return { text, conflicts };
}

const git = (cwd, args, allowFail = false) => {
  const r = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.status === 0 ? r.stdout : null;
};

// Resolve every unmerged catalog in a worktree from index stages 1-3 and stage the result.
// Files with a key both sides changed differently are left unmerged.
export function resolveCatalogs(tree) {
  const unmerged = [
    ...new Set(
      git(tree, ["diff", "--name-only", "--diff-filter=U", "-z"])
        .split("\0")
        .filter((path) => catalogPattern.test(path)),
    ),
  ];
  const resolved = [];
  const unresolved = [];
  for (const path of unmerged) {
    const stage = (n) => git(tree, ["show", `:${n}:${path}`], true);
    const [base, ours, theirs] = [stage(1), stage(2), stage(3)];
    let merged = null;
    try {
      if (ours !== null && theirs !== null) merged = mergeCatalog(base, ours, theirs);
    } catch {
      merged = null;
    }
    if (!merged || merged.conflicts.length) {
      unresolved.push(path);
      continue;
    }
    NodeFS.writeFileSync(NodePath.join(tree, path), merged.text);
    git(tree, ["add", "--", path]);
    resolved.push(path);
  }
  return { resolved, unresolved };
}

// Files the fork replaced wholesale. Upstream edits to them target code the fork no longer has, so
// a conflict keeps the fork's whole file; the candidate's typecheck and tests still gate the result.
export const forkOwnedPaths = new Set([
  "apps/server/src/usage/UsageService.ts",
  "apps/server/src/usage/UsageService.test.ts",
  "apps/server/src/usage/usageScanCache.ts",
  "apps/server/src/usage/usageScanCache.test.ts",
  "apps/server/src/usage/usageAggregation.ts",
  "apps/server/src/usage/usageAggregation.test.ts",
  "apps/server/src/usage/usagePricing.ts",
  "apps/server/src/usage/usagePricing.test.ts",
  "apps/web/src/state/usage.ts",
  "apps/web/src/components/chat/ThreadDetailsUsage.tsx",
  "apps/web/src/components/usage/UsageLimitsPooled.tsx",
]);

// `forkSide` is the index stage holding the fork: 2 when the fork is HEAD, 3 when it is merged in.
export function resolveForkOwned(tree, forkSide) {
  const resolved = [];
  for (const path of unmergedPaths(tree)) {
    if (!forkOwnedPaths.has(path)) continue;
    if (git(tree, ["cat-file", "-e", `:${forkSide}:${path}`], true) === null) {
      git(tree, ["rm", "--quiet", "--", path]);
    } else {
      git(tree, ["checkout", forkSide === 2 ? "--ours" : "--theirs", "--", path]);
      git(tree, ["add", "--", path]);
    }
    resolved.push(path);
  }
  return resolved;
}

export function unmergedPaths(tree) {
  return [
    ...new Set(
      git(tree, ["diff", "--name-only", "--diff-filter=U", "-z"]).split("\0").filter(Boolean),
    ),
  ];
}

// Run after a conflicted merge with rerere enabled. Returns what each resolver settled and the
// paths that still need a person.
export function resolveNightlyConflicts(tree, forkSide) {
  // rerere.autoupdate stages replayed files; stage any it left unstaged but fully resolved.
  const replayed = [];
  for (const path of unmergedPaths(tree)) {
    let text;
    try {
      text = NodeFS.readFileSync(NodePath.join(tree, path), "utf8");
    } catch {
      continue;
    }
    if (git(tree, ["rerere", "remaining"]).split(/\r?\n/).includes(path)) continue;
    if (/^(?:<{7}|={7}|>{7}|\|{7})(?: |$)/m.test(text)) continue;
    git(tree, ["add", "--", path]);
    replayed.push(path);
  }
  const catalogs = resolveCatalogs(tree);
  const forkOwned = resolveForkOwned(tree, forkSide);
  return {
    replayed,
    catalogs: catalogs.resolved,
    forkOwned,
    unresolved: unmergedPaths(tree),
  };
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  const tree = NodePath.resolve(process.argv[2] ?? ".");
  const forkSide = process.argv[3] === "theirs" ? 3 : 2;
  console.log(JSON.stringify(resolveNightlyConflicts(tree, forkSide), null, 2));
}
