import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { appendRemoval, directories, localStat, measure, samePath } from "./t3-storage-policy.mjs";

const knownActive = [
  "t3-pc-upstream-1205",
  "t3-usage-accounts-1207",
  "t3-storage-1207",
  "t3-otis-caller-1207",
  "otis-t3-caller-1207",
  "t3-ui-fleet-1205",
];
const laneExtras = ["otis-find-agent-1206", "otis-gemini-keyring-1207", "otis-probe-retry-1206"];
const buildDirectories = new Set([
  "node_modules",
  "dist",
  ".turbo",
  ".astro",
  ".generated",
  "__screenshots__",
  ".vite-hooks",
]);
const damagedUpkeep = "a3b0621fac351dca97bd6b0385aa58b77b2827d3";
const rule = "Published HEAD, no unique changes or stash, and only ignored build output";

function git(cwd, ...args) {
  return NodeChildProcess.spawnSync(
    "git",
    ["--no-optional-locks", "-c", "core.longpaths=true", "-C", cwd, ...args],
    {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
      timeout: args[0] === "ls-remote" ? 30_000 : undefined,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
}

function isBuildPath(relative) {
  return relative.split(/[\\/]/).some((segment) => buildDirectories.has(segment));
}

export function detachWindowsBuildLinks(root) {
  if (NodePath.sep !== "\\") return;
  if (!localStat(root)?.isDirectory()) throw new Error("Unsafe Windows worktree root");
  const links = [];
  function visit(directory) {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        if (!isBuildPath(NodePath.relative(root, target))) {
          throw new Error("Windows link outside rebuildable output");
        }
        links.push(target);
      } else if (entry.isDirectory()) {
        visit(target);
      }
    }
  }
  visit(root);
  for (const link of links) {
    if (!localStat(link)?.isSymbolicLink()) throw new Error("Worktree link changed during cleanup");
    // Git for Windows can recurse into a junction during worktree removal.
    NodeFS.unlinkSync(link);
  }
}

function statusForRemoval(target, head) {
  const localHead = git(target, "rev-parse", "HEAD");
  if (localHead.status !== 0 || localHead.stdout.trim() !== head) return;
  const status = git(
    target,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
  );
  if (status.status !== 0) return;
  const knownLoss =
    NodePath.basename(target).toLowerCase() === "t3-upkeep-1207" && head === damagedUpkeep;
  const changes = status.stdout.split("\0").filter(Boolean);
  if (
    changes.some((line) => {
      if (knownLoss && line.startsWith(" D ")) return false;
      return !line.startsWith("!! ") || !isBuildPath(line.slice(3));
    })
  )
    return;
  return { force: knownLoss || changes.length > 0 };
}

export function inspectWorktrees(root, { protect = [], remoteHeads } = {}) {
  const remoteCache = new Map();
  const ownerCache = new Map();
  const candidates = [];
  const kept = [];
  const stashes = [];
  function ownerMetadata(owner, linkedTree) {
    if (ownerCache.has(owner)) return ownerCache.get(owner);
    const list = git(owner, "worktree", "list", "--porcelain", "-z");
    const stash = git(linkedTree, "stash", "list", "--format=%P%x00%gs");
    const main = list.stdout?.split("\0")[0]?.slice("worktree ".length);
    const metadata = list.status === 0 && stash.status === 0 ? { list, stash, main } : null;
    ownerCache.set(owner, metadata);
    if (metadata)
      stashes.push({ owner: main, count: stash.stdout.split("\n").filter(Boolean).length });
    return metadata;
  }
  function published(owner, head) {
    if (remoteHeads) return remoteHeads(owner, head);
    for (const remote of ["origin", "upstream"]) {
      const url = git(owner, "remote", "get-url", remote);
      const address = url.stdout?.trim();
      if (
        url.status !== 0 ||
        !/^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w.-]+\/[\w.-]+$/i.test(
          address,
        )
      )
        continue;
      if (!remoteCache.has(address)) {
        const listing = git(owner, "ls-remote", "--heads", remote);
        remoteCache.set(
          address,
          listing.status === 0
            ? new Map(
                listing.stdout
                  .trim()
                  .split("\n")
                  .map((row) => row.trim().split("\t").reverse()),
              )
            : new Map(),
        );
      }
      const refs = git(
        owner,
        "for-each-ref",
        "--contains",
        head,
        "--format=%(refname:strip=3)%09%(objectname)",
        `refs/remotes/${remote}/`,
      );
      if (refs.status !== 0) continue;
      for (const line of refs.stdout.trim().split("\n")) {
        const [ref, localTip] = line.trim().split("\t");
        const tip = remoteCache.get(address).get(`refs/heads/${ref}`);
        if (
          tip &&
          (tip === localTip || git(owner, "merge-base", "--is-ancestor", head, tip).status === 0)
        )
          return `${remote}/${ref}`;
      }
      for (const [ref, tip] of remoteCache.get(address)) {
        if (tip === head) return `${remote}/${ref.replace("refs/heads/", "")}`;
      }
    }
  }
  for (const entry of directories(root)) {
    const name = entry.name.toLowerCase();
    if (!name.startsWith("t3-") && !laneExtras.includes(name)) continue;
    const target = NodePath.join(root, entry.name);
    const keep = (reason) => kept.push({ path: target, reason });
    if (
      /christine|millie|mac|elora/.test(name) ||
      knownActive.includes(name) ||
      protect.some((p) => samePath(p, target))
    ) {
      keep("Protected machine or active lane");
      continue;
    }
    if (!localStat(NodePath.join(target, ".git"))?.isFile()) {
      keep("No linked worktree metadata");
      continue;
    }
    const common = git(target, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const owner = common.stdout?.trim();
    const meta =
      common.status === 0 && localStat(owner)?.isDirectory() && ownerMetadata(owner, target);
    const worktree = meta?.list.stdout
      .split("\0\0")
      .map((record) => record.split("\0"))
      .find(([record]) => record?.startsWith("worktree ") && samePath(record.slice(9), target));
    const head = worktree?.find((field) => field.startsWith("HEAD "))?.slice(5);
    const branch = worktree?.find((field) => field.startsWith("branch "))?.slice(7);
    if (!head || worktree.some((field) => /^(locked|prunable)( |$)/.test(field))) {
      keep("Worktree missing, locked or prunable in owning Git metadata");
      continue;
    }
    if (
      meta.stash.stdout.split("\n").some((row) => {
        const [parents, subject] = row.split("\0");
        const branchName = branch?.replace(/^refs\/heads\//, "");
        return (
          parents.split(" ")[0] === head ||
          (branchName &&
            (subject?.startsWith(`WIP on ${branchName}:`) ||
              subject?.startsWith(`On ${branchName}:`)))
        );
      })
    ) {
      keep("Stash references this branch or HEAD");
      continue;
    }
    const remote = published(owner, head);
    if (!remote) {
      keep("HEAD not proved reachable on GitHub");
      continue;
    }
    const status = statusForRemoval(target, head);
    if (!status) {
      keep(
        "Tracked changes, untracked content, or ignored content outside recognized build output",
      );
      continue;
    }
    candidates.push({ path: target, owner, head, branch: branch ?? null, remote, ...status, rule });
  }
  return { candidates, kept, stashes };
}

export function cleanWorktrees(root, log, options) {
  const existingLog = localStat(log);
  if (!localStat(NodePath.dirname(log))?.isDirectory() || (existingLog && !existingLog.isFile()))
    throw new Error("Unsafe worktree cleanup log");
  const result = inspectWorktrees(root, options);
  const removed = [];
  for (const entry of result.candidates) {
    if (!localStat(entry.path)?.isDirectory()) continue;
    const status = statusForRemoval(entry.path, entry.head);
    if (!status) {
      result.kept.push({ path: entry.path, reason: "Worktree changed after inspection" });
      continue;
    }
    const before = NodeFS.statfsSync(root, { bigint: true });
    try {
      detachWindowsBuildLinks(entry.path);
    } catch {
      result.kept.push({
        path: entry.path,
        reason: "Could not safely detach Windows build links. Retry on the next run.",
      });
      continue;
    }
    const command = git(
      entry.owner,
      "worktree",
      "remove",
      ...(status.force ? ["--force"] : []),
      entry.path,
    );
    if (command.status !== 0) {
      result.kept.push({ path: entry.path, reason: "Git refused removal. Retry on the next run." });
      continue;
    }
    const after = NodeFS.statfsSync(root, { bigint: true });
    const bytes = Math.max(0, Number(after.bavail * after.bsize - before.bavail * before.bsize));
    const { owner: _owner, force: _force, ...details } = entry;
    const record = { ...details, bytes };
    appendRemoval(log, record);
    removed.push(record);
  }
  return { ...result, removed };
}

if (process.argv[1] === import.meta.filename) {
  const [root, mode, log] = process.argv.slice(2);
  if (!root || (mode && (mode !== "--apply" || !log)))
    throw new Error("Usage: node t3-worktree-upkeep.mjs WORKTREE_ROOT [--apply LOG]");
  const protect = [NodePath.dirname(import.meta.dirname)];
  const result = mode
    ? cleanWorktrees(root, log, { protect })
    : inspectWorktrees(root, { protect });
  if (!mode) {
    for (const entry of result.candidates) Object.assign(entry, measure(entry.path));
  }
  console.log(JSON.stringify(result, null, 2));
}
