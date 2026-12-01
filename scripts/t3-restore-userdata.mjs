import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

export const freeSpace = (path) => {
  const { bavail, bsize } = NodeFS.statfsSync(path, { bigint: true });
  return bavail * bsize;
};
const exists = (path) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const stageSize = (source, blockSize) =>
  NodeFS.readdirSync(source, { withFileTypes: true }).reduce((bytes, entry) => {
    const path = NodePath.join(entry.parentPath, entry.name);
    if (entry.isDirectory()) return bytes + blockSize + stageSize(path, blockSize);
    if (!entry.isFile()) throw new Error(`Unexpected entry in offline snapshot: ${path}`);
    const { size } = NodeFS.statSync(path, { bigint: true });
    return bytes + ((size + blockSize - 1n) / blockSize) * blockSize;
  }, 0n);

export function copyFootprint(source, destination, names = NodeFS.readdirSync(source)) {
  const { bsize } = NodeFS.statfsSync(destination, { bigint: true });
  return names.reduce((bytes, name) => {
    const path = NodePath.join(source, name);
    const stats = NodeFS.lstatSync(path, { bigint: true });
    if (stats.isDirectory()) return bytes + bsize + stageSize(path, bsize);
    if (!stats.isFile()) throw new Error(`Unexpected entry in userdata: ${path}`);
    return bytes + ((stats.size + bsize - 1n) / bsize) * bsize;
  }, bsize);
}

export function needsRestoreRedirect(source, target, data, backupRoot, freeBytes = freeSpace) {
  const entries = NodeFS.readdirSync(source).filter((name) => name !== "logs");
  const local = NodePath.dirname(data);
  const localBytes = freeBytes(local);
  const localRequired = copyFootprint(source, local, entries);
  if (localBytes >= localRequired) return false;
  if (!NodeFS.lstatSync(target).isSymbolicLink())
    throw new Error(
      `Restore needs ${localRequired} bytes on ${local} (${localBytes} available). Alternate restore requires a userdata junction.`,
    );
  const backupBytes = freeBytes(backupRoot);
  const alternateRequired = copyFootprint(source, backupRoot, entries);
  if (backupBytes < alternateRequired)
    throw new Error(
      `Restore needs ${localRequired} bytes on ${local} (${localBytes} available) or ${alternateRequired} on ${backupRoot} (${backupBytes} available)`,
    );
  return true;
}

export function restoreOfflineUserdata(
  source,
  target,
  { rename = NodeFS.renameSync, freeBytes = freeSpace } = {},
) {
  if (!NodeFS.lstatSync(source).isDirectory()) throw new Error("Invalid offline userdata snapshot");
  source = NodeFS.realpathSync(source);
  const journalPath = NodePath.join(NodePath.dirname(source), "restore-state.json");
  const backupRoot = NodePath.dirname(NodePath.dirname(source));
  const saved = exists(journalPath) ? JSON.parse(NodeFS.readFileSync(journalPath, "utf8")) : null;
  const data = saved?.redirect ? saved.data : NodeFS.realpathSync(target);

  // Keep the live logs on the SSD in the normal path. A cross-volume restore
  // switches the junction and preserves the old target, including its logs.
  const entries = NodeFS.readdirSync(source).filter((name) => name !== "logs");
  const overlap = (a, b) => {
    const relative = NodePath.relative(a, b);
    return (
      !relative ||
      (!relative.startsWith(`..${NodePath.sep}`) &&
        relative !== ".." &&
        !NodePath.isAbsolute(relative))
    );
  };
  if (overlap(data, source) || overlap(source, data) || overlap(data, backupRoot))
    throw new Error("Offline snapshot overlaps live userdata");

  let state = saved;
  const plan = () => {
    const id = NodeCrypto.randomUUID();
    const redirect = needsRestoreRedirect(source, target, data, backupRoot, freeBytes);
    return {
      version: 2,
      source,
      data,
      phase: "staging",
      ...(redirect
        ? {
            redirect: true,
            staged: NodePath.join(backupRoot, `.userdata-restored-${id}`),
            failed: `${target}.failed-${id}`,
          }
        : { staged: `${data}.restore-${id}`, failed: `${data}.failed-${id}` }),
    };
  };
  state ??= plan();

  let { staged, failed, redirect } = state;
  const ownedPath = (path, prefix) =>
    typeof path === "string" &&
    NodePath.dirname(path) === NodePath.dirname(prefix) &&
    path.startsWith(prefix) &&
    /^[a-f0-9-]{36}$/.test(path.slice(prefix.length));
  const stagedPrefix = redirect
    ? NodePath.join(backupRoot, ".userdata-restored-")
    : data + ".restore-";
  const failedPrefix = (redirect ? target : data) + ".failed-";
  if (
    ![1, 2].includes(state.version) ||
    state.source !== source ||
    state.data !== data ||
    !(
      redirect
        ? ["staging", "redirecting", "complete"]
        : ["staging", "evacuating", "installing", "complete"]
    ).includes(state.phase) ||
    !ownedPath(staged, stagedPrefix) ||
    !ownedPath(failed, failedPrefix) ||
    (exists(staged) && !NodeFS.lstatSync(staged).isDirectory()) ||
    (!redirect && exists(failed) && !NodeFS.lstatSync(failed).isDirectory()) ||
    (redirect && exists(failed) && NodeFS.realpathSync(failed) !== data) ||
    (redirect && exists(target) && ![data, staged].includes(NodeFS.realpathSync(target)))
  )
    throw new Error("Offline restore journal identity mismatch");
  let durablePhase = saved?.phase;
  const save = (phase = state.phase) => {
    const temporary = journalPath + "." + NodeCrypto.randomUUID() + ".tmp";
    const fd = NodeFS.openSync(temporary, "wx");
    try {
      try {
        NodeFS.writeFileSync(fd, JSON.stringify({ ...state, phase }));
        NodeFS.fsyncSync(fd);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(temporary, journalPath);
      durablePhase = state.phase = phase;
    } finally {
      NodeFS.rmSync(temporary, { force: true });
    }
  };

  // A crash after the junction is installed leaves the staged directory live.
  const redirected = () => redirect && exists(target) && NodeFS.realpathSync(target) === staged;
  if (state.phase === "complete") return { preserved: failed };
  const clearStage = () => NodeFS.rmSync(staged, { recursive: true, force: true });
  const clearIncompleteCopy = () => {
    const path = `${staged}.copying`;
    if (!exists(path)) return;
    if (!NodeFS.lstatSync(path).isDirectory()) throw new Error(`Invalid restore copy: ${path}`);
    NodeFS.rmSync(path, { recursive: true });
  };
  clearIncompleteCopy();
  if (saved?.phase === "staging") {
    clearStage();
    state = plan();
    ({ staged, failed, redirect } = state);
  } else if (state.version === 1 && !redirected()) {
    // The previous restorer recopied directly into the stage even after it
    // started moving userdata. Its journal cannot tell a complete copy apart.
    clearStage();
    state.version = 2;
    save();
  }
  if (state.phase === "staging") save();
  try {
    if (!redirected() && (state.phase === "staging" || !exists(staged))) {
      const missing =
        state.phase === "installing"
          ? entries.filter((name) => !exists(NodePath.join(data, name)))
          : entries;
      const parent = NodePath.dirname(staged);
      const needed = copyFootprint(source, parent, missing);
      const available = freeBytes(parent);
      if ((redirect || missing.length) && available < needed)
        throw new Error(`Restore needs ${needed} bytes on ${parent} (${available} available)`);
      if (redirect || missing.length) {
        const copying = `${staged}.copying`;
        NodeFS.mkdirSync(copying);
        for (const name of missing)
          NodeFS.cpSync(NodePath.join(source, name), NodePath.join(copying, name), {
            recursive: true,
          });
        NodeFS.renameSync(copying, staged);
      }
    }
    if (redirect) {
      if (state.phase === "staging") save("redirecting");
      if (!redirected()) {
        if (exists(target)) {
          if (exists(failed)) throw new Error(`Preserved userdata already exists: ${failed}`);
          rename(target, failed);
        }
        NodeFS.symlinkSync(staged, target, "junction");
      }
    } else {
      if (state.phase !== "installing") {
        if (state.phase === "staging") save("evacuating");
        NodeFS.mkdirSync(failed, { recursive: true });
        for (const entry of NodeFS.readdirSync(data)) {
          if (entry === "logs") continue;
          const destination = NodePath.join(failed, entry);
          if (exists(destination))
            throw new Error(`Preserved userdata already exists: ${destination}`);
          rename(NodePath.join(data, entry), destination);
        }
        save("installing");
      }
      if (
        entries.some(
          (name) => !exists(NodePath.join(data, name)) && !exists(NodePath.join(staged, name)),
        )
      )
        throw new Error("Restored userdata is missing a snapshot entry");
      if (exists(staged)) {
        for (const entry of NodeFS.readdirSync(staged)) {
          const destination = NodePath.join(data, entry);
          if (exists(destination))
            throw new Error(`Restore would overwrite userdata: ${destination}`);
          rename(NodePath.join(staged, entry), destination);
        }
        NodeFS.rmdirSync(staged);
      }
    }
    save("complete");
  } catch (failure) {
    try {
      clearIncompleteCopy();
      if (
        (durablePhase === "evacuating" &&
          (!exists(failed) || NodeFS.readdirSync(failed).length === 0)) ||
        (durablePhase === "redirecting" && exists(target) && !exists(failed))
      ) {
        save("staging");
      }
      if (durablePhase === "staging") clearStage();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        `Restore and staging cleanup failed: ${failure}; ${cleanup}`,
        { cause: cleanup },
      );
    }
    throw failure;
  }
  return { preserved: failed };
}
