import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const releaseName = /^[a-f0-9]{40}$/;
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const snapshotName = new RegExp(`^(rollback|rehearsal)-\\d{4}-\\d\\d-\\d\\dT\\d+Z-(${uuid})$`);
const buildingName = /^\.building-[a-f0-9]{40}-[a-f0-9]{32}$/;
export const rules = {
  release: "Keep the running release and the release named by its applicable rollback receipt.",
  rollback: "Keep the database rollback set named by the latest healthy deployment.",
  rehearsal: "Keep rehearsals until a healthy deploy supersedes their diagnostic purpose.",
  building: "Remove staging only after its builder recorded failure.",
  nightly:
    "Keep receipts and failure evidence. A later verified nightly replaces raw logs of a passing run.",
};

const key = (p) => NodePath.resolve(p).toLowerCase();
export const samePath = (a, b) =>
  typeof a === "string" && typeof b === "string" && key(a) === key(b);

export function localStat(file) {
  const absolute = NodePath.resolve(file);
  const parent = NodePath.dirname(absolute);
  if (parent !== absolute) {
    const owner = localStat(parent);
    if (!owner?.isDirectory() || owner.isSymbolicLink()) return undefined;
  }
  try {
    return NodeFS.lstatSync(absolute);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function localJson(file) {
  if (!localStat(file)?.isFile()) return undefined;
  return JSON.parse(NodeFS.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

export function directories(root) {
  if (!localStat(root)?.isDirectory()) return [];
  return NodeFS.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
}

export function measure(file) {
  const result = { bytes: 0, files: 0, newestWrite: null, linksSkipped: 0, unreadable: 0 };
  let newest = -Infinity;
  function visit(target, stat) {
    if (stat.isSymbolicLink()) {
      result.linksSkipped++;
      return;
    }
    if (stat.isFile()) {
      result.bytes += stat.size;
      result.files++;
      newest = Math.max(newest, stat.mtimeMs);
    }
    if (!stat.isDirectory()) return;
    newest = Math.max(newest, stat.mtimeMs);
    let names;
    try {
      names = NodeFS.readdirSync(target);
    } catch {
      result.unreadable++;
      return;
    }
    for (const name of names) {
      const child = NodePath.join(target, name);
      let childStat;
      try {
        childStat = NodeFS.lstatSync(child);
      } catch {
        result.unreadable++;
        continue;
      }
      visit(child, childStat);
    }
  }
  try {
    const stat = localStat(file);
    result.present = stat !== undefined;
    if (stat) visit(NodePath.resolve(file), stat);
  } catch {
    result.unreadable++;
  }
  if (Number.isFinite(newest)) result.newestWrite = new Date(newest).toISOString();
  return result;
}

export function deployStoragePlan(config, backupRoot) {
  const root = NodePath.resolve(config.releaseRoot);
  const state = localJson(NodePath.join(root, "state.json"));
  const last = localJson(NodePath.join(root, "last-deploy.json"));
  const current = state?.current;
  const verifiedAt = Date.parse(last?.finishedAt);
  if (
    !Array.isArray(state?.good) ||
    state.pending ||
    last?.result !== "healthy" ||
    !samePath(last.candidate, current) ||
    !state.good.some((entry) => samePath(last.previous, entry)) ||
    !Number.isFinite(verifiedAt) ||
    ![current, last.previous].every(
      (entry) =>
        typeof entry === "string" &&
        samePath(NodePath.dirname(entry), root) &&
        localStat(entry)?.isDirectory(),
    ) ||
    typeof last.backup !== "string" ||
    !localStat(last.backup)?.isDirectory()
  )
    return [];

  const plan = [];
  const historical = new Set();
  for (const entry of NodeFS.readdirSync(root)) {
    if (!new RegExp(`^receipt-${uuid}\\.json$`).test(entry)) continue;
    const receipt = localJson(NodePath.join(root, entry));
    if (receipt?.result === "healthy" && Date.parse(receipt.finishedAt) <= verifiedAt) {
      for (const release of [receipt.candidate, receipt.previous]) {
        if (typeof release === "string") historical.add(key(release));
      }
    }
  }
  const add = (target, rule) => plan.push({ path: target, rule });
  for (const entry of directories(root)) {
    const target = NodePath.join(root, entry.name);
    if (
      releaseName.test(entry.name) &&
      historical.has(key(target)) &&
      ![current, last.previous].some((keep) => samePath(keep, target)) &&
      localJson(NodePath.join(target, "release.json"))?.commit === entry.name
    ) {
      add(target, rules.release);
    } else if (
      buildingName.test(entry.name) &&
      localStat(NodePath.join(target, ".t3-build-failed"))?.isFile()
    ) {
      add(target, rules.building);
    }
  }

  for (const entry of directories(backupRoot)) {
    const target = NodePath.join(backupRoot, entry.name);
    const identity = snapshotName.exec(entry.name);
    if (!identity || samePath(target, last.backup)) continue;
    const [, kind, id] = identity;
    const receipt = localJson(NodePath.join(root, `receipt-${id}.json`));
    if (receipt?.id !== id || !(Date.parse(receipt.finishedAt) <= verifiedAt)) continue;
    if (
      kind === "rehearsal" &&
      ["healthy", "preflight-failed", "rolled-back"].includes(receipt.result)
    ) {
      add(target, rules.rehearsal);
    } else if (
      kind === "rollback" &&
      receipt.result === "healthy" &&
      samePath(receipt.backup, target)
    ) {
      const manifest = localJson(NodePath.join(target, "snapshot.json"));
      if (
        manifest?.directory === entry.name &&
        samePath(manifest.source, config.baseDir) &&
        manifest.offline === true &&
        manifest.database === "statev2.sqlite"
      ) {
        add(target, rules.rollback);
      }
    }
  }

  // Legacy snapshots copied all of userdata. The current SQLite-only backup
  // cannot supersede other files that may exist only in those full snapshots.
  return plan;
}

export function nightlyStoragePlan(artifactRoot, activeArtifact) {
  const passingRuns = [];
  for (const entry of directories(artifactRoot)) {
    if (!new RegExp(`^nightly-\\d{4}-\\d\\d-\\d\\d-${uuid}$`).test(entry.name)) continue;
    const run = NodePath.join(artifactRoot, entry.name);
    if (samePath(run, activeArtifact)) continue;
    const receipt = localJson(NodePath.join(run, "result.json"));
    const finished = Date.parse(receipt?.finishedAt);
    if (!Number.isFinite(finished) || !samePath(receipt.artifact, run)) continue;
    if (!["deployed", "published"].includes(receipt.result)) continue;
    const candidate = NodePath.join(run, "candidate");
    const checks = localJson(NodePath.join(candidate, "checks.json"));
    if (
      Array.isArray(checks) &&
      checks.length > 0 &&
      checks.every((check) => check.exit === 0 && check.classified)
    ) {
      passingRuns.push({ candidate, finished });
    }
  }
  const newest = passingRuns.reduce((latest, run) => Math.max(latest, run.finished), -Infinity);
  const rawLog =
    /^(?:(?:format|typecheck|agent-context|tests)\.log|tests-\d+\.json|related-sources\.json|lint-(?:candidate|baseline)-\d+\.(?:json|stderr\.log))$/;
  return passingRuns
    .filter((run) => run.finished < newest)
    .flatMap(({ candidate }) =>
      NodeFS.readdirSync(candidate, { withFileTypes: true })
        .filter((entry) => entry.isFile() && rawLog.test(entry.name))
        .map((entry) => ({
          path: NodePath.join(candidate, entry.name),
          rule: rules.nightly,
          file: true,
        })),
    );
}

export function appendRemoval(log, record) {
  if (!localStat(NodePath.dirname(log))?.isDirectory())
    throw new Error("Missing cleanup log directory");
  const existing = localStat(log);
  if (existing && !existing.isFile()) throw new Error("Cleanup log is not a regular file");
  NodeFS.appendFileSync(log, JSON.stringify({ time: new Date().toISOString(), ...record }) + "\n");
}

export function applyStoragePlan(plan, log) {
  const removed = [];
  const skipped = [];
  // Check the log before changing any tree.
  const existing = localStat(log);
  if (!localStat(NodePath.dirname(log))?.isDirectory() || (existing && !existing.isFile()))
    throw new Error("Unsafe cleanup log");
  for (const entry of plan) {
    const stat = localStat(entry.path);
    if (entry.file ? !stat?.isFile() : !stat?.isDirectory()) continue;
    try {
      const size = measure(entry.path);
      if (size.unreadable) throw new Error("Incomplete inventory");
      if (entry.file) {
        NodeFS.unlinkSync(entry.path);
      } else {
        // Node removes nested symlinks as links. Keep the target evidence for a partial retry.
        const evidence = new Set(["release.json", "snapshot.json", ".t3-build-failed"]);
        for (const name of NodeFS.readdirSync(entry.path)) {
          if (evidence.has(name)) continue;
          NodeFS.rmSync(NodePath.join(entry.path, name), { recursive: true });
        }
        for (const name of NodeFS.readdirSync(entry.path))
          NodeFS.unlinkSync(NodePath.join(entry.path, name));
        NodeFS.rmdirSync(entry.path);
      }
      const record = { ...entry, bytes: size.bytes };
      appendRemoval(log, record);
      removed.push(record);
    } catch (error) {
      skipped.push({ ...entry, reason: error.code ?? error.message });
    }
  }
  return { removed, skipped };
}
