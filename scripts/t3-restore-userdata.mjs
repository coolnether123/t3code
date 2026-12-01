import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

const freeSpace = (path) => {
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

export function restoreOfflineUserdata(
  source,
  target,
  { rename = NodeFS.renameSync, freeBytes = freeSpace } = {},
) {
  source = NodeFS.realpathSync(source);
  const journalPath = NodePath.join(NodePath.dirname(source), "restore-state.json");
  const backupRoot = NodePath.dirname(NodePath.dirname(source));
  const saved = exists(journalPath) ? JSON.parse(NodeFS.readFileSync(journalPath, "utf8")) : null;
  const data = saved?.redirect ? saved.data : NodeFS.realpathSync(target);

  // Keep the live logs on the SSD in the normal path. A cross-volume restore
  // switches the junction and preserves the old target, including its logs.
  const entries = NodeFS.readdirSync(source).filter((name) => name !== "logs");
  const required = (destination, names) => {
    const { bsize } = NodeFS.statfsSync(destination, { bigint: true });
    return names.reduce((bytes, name) => {
      const path = NodePath.join(source, name);
      const stats = NodeFS.lstatSync(path, { bigint: true });
      if (stats.isDirectory()) return bytes + bsize + stageSize(path, bsize);
      if (!stats.isFile()) throw new Error(`Unexpected entry in offline snapshot: ${path}`);
      return bytes + ((stats.size + bsize - 1n) / bsize) * bsize;
    }, bsize);
  };

  let state = saved;
  if (!state) {
    const local = NodePath.dirname(data);
    const id = NodeCrypto.randomUUID();
    const localBytes = freeBytes(local);
    const localRequired = required(local, entries);
    const redirect = localBytes < localRequired;
    if (redirect) {
      if (!NodeFS.lstatSync(target).isSymbolicLink())
        throw new Error(
          `Restore needs ${localRequired} bytes on ${local} (${localBytes} available). Alternate restore requires a userdata junction.`,
        );
      const backupBytes = freeBytes(backupRoot);
      const alternateRequired = required(backupRoot, entries);
      if (backupBytes < alternateRequired)
        throw new Error(
          `Restore needs ${localRequired} bytes on ${local} (${localBytes} available) or ${alternateRequired} on ${backupRoot} (${backupBytes} available)`,
        );
    }
    state = {
      version: 1,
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
  }

  const { staged, failed, redirect } = state;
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
    state.version !== 1 ||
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
    (redirect && exists(failed) && NodeFS.realpathSync(failed) !== data) ||
    (redirect && exists(target) && ![data, staged].includes(NodeFS.realpathSync(target)))
  )
    throw new Error("Offline restore journal identity mismatch");
  const save = () => {
    const temporary = journalPath + "." + NodeCrypto.randomUUID() + ".tmp";
    const fd = NodeFS.openSync(temporary, "wx");
    try {
      NodeFS.writeFileSync(fd, JSON.stringify(state));
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(temporary, journalPath);
  };

  // A crash after the junction is installed leaves the staged directory live.
  const redirected = () => redirect && exists(target) && NodeFS.realpathSync(target) === staged;
  if (state.phase === "complete") return { preserved: failed };
  const clearStage = () => NodeFS.rmSync(staged, { recursive: true, force: true });
  save();
  try {
    if (!redirected()) {
      const missing =
        state.phase === "installing"
          ? entries.filter((name) => !exists(NodePath.join(data, name)))
          : entries;
      clearStage();
      const parent = NodePath.dirname(staged);
      const needed = required(parent, missing);
      const available = freeBytes(parent);
      if (available < needed)
        throw new Error(`Restore needs ${needed} bytes on ${parent} (${available} available)`);
      NodeFS.mkdirSync(staged);
      for (const name of missing)
        NodeFS.cpSync(NodePath.join(source, name), NodePath.join(staged, name), {
          recursive: true,
        });
    }
    if (redirect) {
      state.phase = "redirecting";
      save();
      if (!redirected()) {
        if (exists(target)) rename(target, failed);
        NodeFS.symlinkSync(staged, target, "junction");
      }
    } else {
      if (state.phase !== "installing") {
        NodeFS.mkdirSync(failed, { recursive: true });
        state.phase = "evacuating";
        save();
        for (const entry of NodeFS.readdirSync(data)) {
          if (entry !== "logs") rename(NodePath.join(data, entry), NodePath.join(failed, entry));
        }
        state.phase = "installing";
        save();
      }
      for (const entry of NodeFS.readdirSync(staged))
        rename(NodePath.join(staged, entry), NodePath.join(data, entry));
      NodeFS.rmdirSync(staged);
    }
    state.phase = "complete";
    save();
  } catch (failure) {
    try {
      if (!redirected()) clearStage();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        `Restore and staging cleanup failed: ${failure}; ${cleanup}`,
        { cause: failure },
      );
    }
    throw failure;
  }
  return { preserved: failed };
}
