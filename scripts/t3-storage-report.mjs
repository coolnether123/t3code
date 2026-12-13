import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  deployStoragePlan,
  localJson,
  localStat,
  measure,
  nightlyStoragePlan,
  rules,
  samePath,
} from "./t3-storage-policy.mjs";
import { inspectWorktrees } from "./t3-worktree-upkeep.mjs";

const preserve = "Keep until the owner proves this is rebuildable or superseded.";
const homeRules = {
  backups: "Keep manual recovery copies pending owner approval.",
  "deployment-backups": rules.rollback,
  "usage-imports": "Keep source usage history for every configured import.",
  tools: "Keep installed provider and browser tool versions until their consumers change.",
  userdata: "Keep the live database, settings, authentication and other user state.",
  verification:
    "Keep legacy evidence with no deployment receipt. Expire receipt-owned rehearsals after success.",
  "state.sqlite": "Keep the pre-v2 database for downgrade recovery until the owner retires it.",
  "statev2.sqlite": "Keep the live database and its SQLite-managed WAL and SHM.",
  logs: "Keep active diagnostics. The server rotates eligible streams and expires configured log classes.",
  providers: "Keep provider profiles, native session history and credentials.",
  "usage-scan-cache.sqlite":
    "Keep cache rows for the configured usage history window and reclaim reusable pages.",
};
const releaseRules = {
  control: "Keep pinned versioned controls and evidence until all owners have moved off them.",
  "data-backups": "Keep recovery copies with no identified automatic rollback owner.",
  "supervisor-logs": "Keep the active supervisor logs and their rotated predecessors.",
};

function entries(root) {
  return localStat(root)?.isDirectory() ? NodeFS.readdirSync(root, { withFileTypes: true }) : [];
}

export function footprint(configFiles, { extras = [], worktreeRoots = [], tempRoots = [] } = {}) {
  const rows = new Map();
  const expanded = new Set();
  const plan = new Map();
  function add(target, rule) {
    const absolute = NodePath.resolve(target);
    const key = absolute.toLowerCase();
    if (rows.has(key) || expanded.has(key)) return;
    const metadataOnly =
      /(?:settings\.json|(?:^|[-.])(?:auth|credentials|token|secrets)\.json)$/i.test(
        NodePath.basename(absolute),
      );
    if (metadataOnly) {
      const stat = localStat(absolute);
      rows.set(key, { path: absolute, newestWrite: stat?.mtime.toISOString() ?? null });
      return;
    }
    rows.set(key, { path: absolute, rule, ...measure(absolute) });
  }
  function addPlan(items) {
    for (const item of items) plan.set(NodePath.resolve(item.path).toLowerCase(), item);
  }
  function children(root, lookup) {
    for (const entry of entries(root)) add(NodePath.join(root, entry.name), lookup(entry.name));
  }
  for (const filename of configFiles) {
    const config = localJson(filename);
    if (!config) throw new Error(`Cannot read configuration: ${filename}`);
    if (config.baseDir && config.releaseRoot) {
      const last = localJson(NodePath.join(config.releaseRoot, "last-deploy.json"));
      const configuredData = NodePath.join(config.baseDir, "userdata");
      const rollbackParent =
        typeof last?.backup === "string" && NodePath.isAbsolute(last.backup)
          ? NodePath.dirname(last.backup)
          : undefined;
      const data =
        rollbackParent && NodePath.basename(rollbackParent) === "deployment-backups"
          ? NodePath.join(NodePath.dirname(rollbackParent), "userdata")
          : configuredData;
      const backups = NodePath.resolve(data, "../deployment-backups");
      addPlan(deployStoragePlan(config, backups));
      children(
        config.releaseRoot,
        (name) =>
          releaseRules[name] ??
          (/^[a-f0-9]{40}$/.test(name)
            ? rules.release
            : name.startsWith(".building-")
              ? rules.building
              : "Keep deploy state, receipts and supervisor diagnostics."),
      );
      children(config.baseDir, (name) => homeRules[name] ?? preserve);
      if (localStat(data)?.isDirectory()) {
        const key = NodePath.resolve(data).toLowerCase();
        rows.delete(key);
        expanded.add(key);
        children(
          data,
          (name) =>
            homeRules[name] ?? homeRules[name.replace(/-(wal|shm)$/, "")] ?? homeRules.userdata,
        );
      }
      add(backups, rules.rollback);
      const providers = NodePath.join(data, "providers");
      children(providers, () => homeRules.providers);
    }
    if (config.artifactRoot && config.repository) {
      addPlan(nightlyStoragePlan(config.artifactRoot));
    }
    if (config.worktreeRoot) worktreeRoots = [...worktreeRoots, config.worktreeRoot];
    for (const [name, value] of Object.entries(config)) {
      if (typeof value !== "string" || !NodePath.isAbsolute(value)) continue;
      if (["releaseRoot", "baseDir", "worktreeRoot"].includes(name)) continue;
      if (/(?:Root|Dir|Directory|Repository|repository)$/.test(name)) {
        const rule =
          config.releaseRoot &&
          name === "backupRoot" &&
          !samePath(value, NodePath.join(config.baseDir, "deployment-backups"))
            ? "Keep legacy full-userdata snapshots until replaced by a backup of the same scope or released by the owner."
            : (homeRules[name] ?? preserve);
        add(value, rule);
      }
    }
  }
  for (const root of extras) children(root, (name) => homeRules[name] ?? preserve);
  for (const root of tempRoots) {
    for (const entry of entries(root)) {
      if (/^t3/i.test(entry.name))
        add(
          NodePath.join(root, entry.name),
          "Keep unclaimed temporary data until its writer can prove completion.",
        );
    }
  }
  const worktrees = [];
  for (const root of new Set(worktreeRoots.map((entry) => NodePath.resolve(entry).toLowerCase()))) {
    const match = worktreeRoots.find((entry) => NodePath.resolve(entry).toLowerCase() === root);
    const result = inspectWorktrees(match, { protect: [NodePath.dirname(import.meta.dirname)] });
    worktrees.push({ root: match, kept: result.kept, stashes: result.stashes });
    for (const item of [...result.candidates, ...result.kept])
      add(item.path, item.rule ?? item.reason);
    addPlan(result.candidates);
  }
  const removals = [...plan.values()].map((item) => {
    const metrics = rows.get(NodePath.resolve(item.path).toLowerCase()) ?? measure(item.path);
    return {
      path: item.path,
      rule: item.rule,
      bytes: metrics.bytes,
      unreadable: metrics.unreadable,
    };
  });
  for (const row of rows.values()) {
    const relative = (target) => NodePath.relative(row.path, target);
    if (row.bytes === undefined) continue;
    row.overBytes = removals
      .filter((entry) => {
        const rel = relative(entry.path);
        return !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep);
      })
      .reduce((total, entry) => total + entry.bytes, 0);
  }
  return {
    measuredAt: new Date().toISOString(),
    places: [...rows.values()].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)),
    removals: removals.sort((a, b) => b.bytes - a.bytes),
    worktrees,
  };
}

export function storageTable(report) {
  const centralTime = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    dateStyle: "short",
    timeStyle: "medium",
  });
  return [
    "| Place | Bytes | Files | Newest write (Central) | Over rule (bytes) | Keep rule |",
    "|---|---:|---:|---|---:|---|",
    ...report.places.map(
      (row) =>
        `| ${row.path.replaceAll("|", "\\|")} | ${row.bytes ?? "—"} | ${row.files ?? "—"} | ${row.newestWrite ? centralTime.format(new Date(row.newestWrite)) : "—"} | ${row.overBytes ?? "—"} | ${row.rule ?? "—"} |`,
    ),
  ].join("\n");
}

if (process.argv[1] === import.meta.filename) {
  const files = [];
  const options = { extras: [], worktreeRoots: [], tempRoots: [] };
  const destinations = {
    "--extra": options.extras,
    "--worktrees": options.worktreeRoots,
    "--temp": options.tempRoots,
    "--config": files,
  };
  let format = "both";
  let output;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === "--format" && ["both", "table", "json"].includes(args[i + 1]))
      format = args[i + 1];
    else if (args[i] === "--output" && args[i + 1]) output = NodePath.resolve(args[i + 1]);
    else if (destinations[args[i]] && args[i + 1]) destinations[args[i]].push(args[i + 1]);
    else throw new Error(`Unknown report argument: ${args[i]}`);
  }
  if (files.length === 0)
    throw new Error(
      "Usage: node t3-storage-report.mjs --config FILE [--config FILE] [--extra ROOT] [--worktrees ROOT] [--temp ROOT] [--format both|table|json]",
    );
  const result = footprint(files, options);
  const report =
    [
      ...(format === "json" ? [] : [storageTable(result)]),
      ...(format === "table" ? [] : [JSON.stringify(result, null, 2)]),
    ].join("\n\n") + "\n";
  if (output) NodeFS.writeFileSync(output, report, { flag: "wx" });
  else process.stdout.write(report);
}
