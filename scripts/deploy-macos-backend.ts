// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off globalTimers:off globalConsole:off - This is an intentionally standalone macOS operator script boundary.
/**
 * Guarded Millie T3 backend deployment. Without `--execute` it only plans;
 * `--execute` needs the exact commit, fresh backup and smoke roots and the
 * inspected PID. It never guesses who owns a port or a LaunchAgent.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as Schema from "effect/Schema";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
export const MINIMUM_FREE_BYTES = 20 * 1024 * 1024 * 1024;

export const assertCapacity = (available: number, allocation = 0): void => {
  if (
    !Number.isFinite(available) ||
    !Number.isFinite(allocation) ||
    allocation < 0 ||
    available - allocation < MINIMUM_FREE_BYTES
  )
    fail(
      `Less than 20 GiB projected free; refusing T3 step (available=${available}, allocation=${allocation}).`,
    );
};

const requireCapacity = async (path: string, allocation = 1024 * 1024): Promise<void> => {
  const volume = await NodeFSP.statfs(path);
  assertCapacity(volume.bavail * volume.bsize, allocation);
};

export const startupAllocation = async (directory: string): Promise<number> => {
  const current = NodePath.join(directory, "statev2.sqlite");
  const currentInfo = await optionalLstat(current);
  if (currentInfo) {
    await requireNoSymlink(current, "current SQLite database");
    if (!currentInfo.isFile()) fail("Current SQLite database is not a file.");
    return 1024 * 1024;
  }
  const legacy = NodePath.join(directory, "state.sqlite");
  await requireNoSymlink(legacy, "legacy SQLite database");
  const legacyInfo = await NodeFSP.stat(legacy);
  if (!legacyInfo.isFile()) fail("Legacy SQLite database is not a file.");
  const wal = await optionalLstat(`${legacy}-wal`);
  if (wal && (!wal.isFile() || wal.isSymbolicLink())) fail("Invalid legacy SQLite WAL.");
  return legacyInfo.size + (wal?.size ?? 0) + 1024 * 1024;
};

const requireStartupCapacity = async (baseDir: string): Promise<void> => {
  await requireCapacity(baseDir, await startupAllocation(NodePath.join(baseDir, "userdata")));
};

export const DEFAULT_BASE_DIR = "/Users/millie/.t3";
export const DEFAULT_CANDIDATE =
  "/Users/millie/Codex_Workroom/staging/t3-two-macs-20260905/backend-candidate";
export const DEFAULT_NODE = "/Users/millie/.local/lib/node-v24.18.0/bin/node";
export const DEFAULT_OLD_ENTRY =
  "/Users/millie/.npm/_npx/b56d26d977534b62/node_modules/t3/dist/bin.mjs";
export const DEFAULT_LABEL = "com.christinesmith.t3-fork.backend";
export const DEFAULT_PORT = 3773;
export const DEFAULT_SMOKE_PORT = 38773;
export const DEPLOYMENT_MARKER = "t3-fork-backend-deployment-v1";
export const WRAPPER_MARKER = `# ${DEPLOYMENT_MARKER}`;

const VALID_PID = /^[1-9][0-9]*$/;
const VALID_SHA = /^[0-9a-f]{40}$/i;
const VALID_LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,126}$/;

export interface BackendDeployOptions {
  readonly candidate: string;
  readonly commit: string;
  readonly baseDir: string;
  readonly nodePath: string;
  readonly oldEntry: string;
  readonly oldNodePath: string;
  readonly backupRoot: string;
  readonly smokeHome: string;
  readonly port: number;
  readonly smokePort: number;
  readonly label: string;
  readonly expectedOldPid: number | undefined;
  readonly dryRun: boolean;
  readonly nightlyV2?: boolean;
}

export interface LsofListener {
  readonly pid: number;
  readonly name: string;
}

export interface ProcessIdentityInput {
  readonly expectedPid: number;
  readonly actualPid: number;
  readonly command: string;
  readonly oldEntry: string;
  readonly baseDir: string;
  readonly host: string;
  readonly port: number;
}

export class DeploymentGuardError extends Schema.TaggedError<DeploymentGuardError>()(
  "DeploymentGuardError",
  { message: Schema.String },
) {}

const isDeploymentGuardError = Schema.is(DeploymentGuardError);

const fail = (message: string): never => {
  throw new DeploymentGuardError({ message });
};

const absolute = (value: string, name: string): string => {
  if (!NodePath.isAbsolute(value)) fail(`${name} must be an absolute path.`);
  return NodePath.normalize(value);
};

const validatePort = (value: number, name: string): number => {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    fail(`${name} must be an integer between 1 and 65535.`);
  }
  return value;
};

export const validateOptions = (input: BackendDeployOptions): BackendDeployOptions => {
  const candidate = absolute(input.candidate, "--candidate");
  const baseDir = absolute(input.baseDir, "--base-dir");
  const nodePath = absolute(input.nodePath, "--node");
  const oldEntry = absolute(input.oldEntry, "--old-entry");
  const oldNodePath = absolute(input.oldNodePath, "--old-node");
  const backupRoot = absolute(input.backupRoot, "--backup-root");
  const smokeHome = absolute(input.smokeHome, "--smoke-home");
  if (!VALID_SHA.test(input.commit)) fail("--commit must be the full 40-character SHA.");
  if (!VALID_LABEL.test(input.label)) fail("--label contains invalid LaunchAgent characters.");
  if (input.port === input.smokePort) fail("--smoke-port must differ from the live --port.");
  validatePort(input.port, "--port");
  validatePort(input.smokePort, "--smoke-port");
  if (input.expectedOldPid !== undefined && !VALID_PID.test(String(input.expectedOldPid))) {
    fail("--expected-old-pid must be a positive integer.");
  }
  if (!input.dryRun && input.expectedOldPid === undefined) {
    fail("--execute requires --expected-old-pid from the operator's fresh inspection.");
  }
  if (baseDir === "/" || candidate === "/" || backupRoot === "/" || smokeHome === "/") {
    fail("refusing a filesystem root as an operational path.");
  }
  return {
    ...input,
    candidate,
    baseDir,
    nodePath,
    oldEntry,
    oldNodePath,
    backupRoot,
    smokeHome,
    commit: input.commit.toLowerCase(),
  };
};

const optionalLstat = async (path: string): Promise<NodeFS.Stats | undefined> => {
  try {
    return await NodeFSP.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const requireNoSymlink = async (path: string, description: string): Promise<NodeFS.Stats> => {
  const stat = await optionalLstat(path);
  if (!stat) throw new DeploymentGuardError({ message: `${description} is missing: ${path}` });
  if (stat.isSymbolicLink()) fail(`${description} must not be a symlink: ${path}`);
  return stat;
};

const ensurePrivateDirectory = async (path: string, description: string, fresh: boolean) => {
  const existing = await optionalLstat(path);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      fail(`${description} must be a real directory: ${path}`);
    }
    if (fresh) fail(`${description} must not already exist: ${path}`);
    return;
  }
  await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  await NodeFSP.chmod(path, 0o700);
};

const walkSymlinksInside = async (root: string): Promise<void> => {
  const entries = await NodeFSP.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = NodePath.join(root, entry.name);
    const stat = await NodeFSP.lstat(path);
    if (stat.isSymbolicLink()) {
      let target: string | undefined;
      try {
        target = await NodeFSP.realpath(path);
      } catch {
        fail(`candidate contains an unresolved symlink: ${path}`);
      }
      if (target === undefined) fail(`candidate symlink target could not be resolved: ${path}`);
      const relative = NodePath.relative(root, target as string);
      if (relative.startsWith("..") || NodePath.isAbsolute(relative))
        fail(`candidate symlink escapes its bundle: ${path}`);
      continue;
    }
    if (stat.isDirectory()) await walkSymlinksInside(path);
  }
};

export const candidateEntryPath = async (candidate: string): Promise<string> => {
  const entry = NodePath.join(candidate, "dist/bin.mjs");
  if (!(await optionalLstat(entry))) fail("candidate is missing dist/bin.mjs.");
  return entry;
};

const requireClientBundle = async (root: string): Promise<void> => {
  const client = NodePath.join(root, "dist/client");
  const index = NodePath.join(client, "index.html");
  const indexStat = await optionalLstat(index);
  if (!indexStat?.isFile()) fail(`bundle is missing dist/client/index.html: ${root}`);
  const assets = NodePath.join(client, "assets");
  const assetsStat = await optionalLstat(assets);
  if (!assetsStat?.isDirectory()) fail(`bundle is missing dist/client/assets files: ${root}`);
  const hasFile = async (directory: string): Promise<boolean> => {
    for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
      if (entry.isFile()) return true;
      if (entry.isDirectory() && (await hasFile(NodePath.join(directory, entry.name)))) return true;
    }
    return false;
  };
  if (!(await hasFile(assets))) fail(`bundle is missing dist/client/assets files: ${root}`);
};

export const candidateCommitMarkerPaths = (candidate: string): ReadonlyArray<string> => [
  NodePath.join(candidate, ".t3-source-commit"),
  NodePath.join(candidate, "SOURCE_COMMIT"),
];

export const validateCandidate = async (options: BackendDeployOptions): Promise<void> => {
  const candidate = await requireNoSymlink(options.candidate, "candidate");
  if (!candidate.isDirectory()) fail(`candidate must be a directory: ${options.candidate}`);
  const entry = await candidateEntryPath(options.candidate);
  const entryStat = await requireNoSymlink(entry, "candidate server entry");
  if (!entryStat.isFile()) fail(`candidate server entry must be a file: ${entry}`);
  // npm/pnpm dependency trees legitimately contain package-manager symlinks.
  // Only the executable bundle itself is containment-checked; runtime package
  // links are followed below and must still resolve to a directory.
  await walkSymlinksInside(NodePath.dirname(entry));
  await requireClientBundle(options.candidate);
  const runtimeDependencyCandidates = [
    NodePath.join(options.candidate, "node_modules/node-pty"),
    NodePath.join(options.candidate, "apps/server/node_modules/node-pty"),
  ];
  let hasRuntimeDependency = false;
  for (const path of runtimeDependencyCandidates) {
    const stat = await optionalLstat(path);
    if (!stat) continue;
    let targetStat: NodeFS.Stats | undefined;
    try {
      targetStat = await NodeFSP.stat(path);
    } catch {
      fail(`bundled node-pty dependency is unresolved: ${path}`);
    }
    if (!targetStat || !targetStat.isDirectory())
      fail(`bundled node-pty dependency is unsafe: ${path}`);
    hasRuntimeDependency = true;
    break;
  }
  if (!hasRuntimeDependency) {
    fail("candidate is missing the bundled node-pty runtime dependency.");
  }
  const markers: string[] = [];
  for (const markerPath of candidateCommitMarkerPaths(options.candidate)) {
    const stat = await optionalLstat(markerPath);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile())
      fail(`candidate commit marker is unsafe: ${markerPath}`);
    markers.push((await NodeFSP.readFile(markerPath, "utf8")).trim());
  }
  if (markers.length === 0 || markers.some((marker) => marker !== options.commit)) {
    fail("candidate commit marker does not match --commit; refusing to install an unpinned build.");
  }
};

export const parseLsofListeners = (
  output: string,
  host: string,
  port: number,
): ReadonlyArray<LsofListener> => {
  const listeners: LsofListener[] = [];
  let pid: number | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = VALID_PID.test(String(parsed)) ? parsed : undefined;
      continue;
    }
    if (!line.startsWith("n") || pid === undefined) continue;
    const name = line.slice(1);
    if (name === `${host}:${port}` || name === `[${host}]:${port}`) listeners.push({ pid, name });
  }
  return listeners;
};

export const assertSingleLoopbackListener = (
  listeners: ReadonlyArray<LsofListener>,
  expectedPid: number,
): void => {
  if (listeners.length !== 1)
    fail(`expected one exact loopback listener, observed ${listeners.length}.`);
  if (listeners[0]?.pid !== expectedPid) {
    fail(
      `listener PID ${String(listeners[0]?.pid ?? "unknown")} does not match expected PID ${expectedPid}.`,
    );
  }
};

export const assertProcessIdentity = (input: ProcessIdentityInput): void => {
  if (input.actualPid !== input.expectedPid)
    fail("the observed listener PID changed; refusing to stop an unowned process.");
  const tokens = input.command.trim().split(/\s+/);
  const oldEntryAlias = NodePath.join(
    NodePath.dirname(NodePath.dirname(input.oldEntry)),
    "..",
    ".bin",
    "t3",
  );
  if (!tokens.includes(input.oldEntry) && !tokens.includes(oldEntryAlias)) {
    fail("old server command is missing its exact T3 entry identity guard.");
  }
  const flags: ReadonlyArray<readonly [string, string]> = [
    ["--base-dir", input.baseDir],
    ["--host", input.host],
    ["--port", String(input.port)],
  ];
  for (const [flag, value] of flags) {
    const index = tokens.indexOf(flag);
    if (index < 0 || tokens[index + 1] !== value)
      fail(`old server command is missing its exact ${flag} identity guard.`);
  }
};

const xml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

export const renderWrapper = (
  nodePath: string,
  installPath: string,
  server: Pick<BackendDeployOptions, "label" | "baseDir" | "port"> = {
    label: DEFAULT_LABEL,
    baseDir: DEFAULT_BASE_DIR,
    port: DEFAULT_PORT,
  },
): string => {
  const serve = `serve --host 127.0.0.1 --port ${server.port} --base-dir ${server.baseDir}`;
  return [
    "#!/bin/sh",
    WRAPPER_MARKER,
    "set -eu",
    // SSH callers must reuse the persistent owner instead of racing it at login.
    `if [ "\${T3CODE_BACKEND_LAUNCHD:-0}" != "1" ] && [ "$*" = ${shellQuote(serve)} ]; then`,
    `  exec launchctl kickstart "gui/$(id -u)/${server.label}"`,
    "fi",
    `exec ${shellQuote(nodePath)} ${shellQuote(NodePath.join(installPath, "dist/bin.mjs"))} "$@"`,
    "",
  ].join("\n");
};

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const renderLaunchAgentPlist = (input: {
  readonly label: string;
  readonly commit: string;
  readonly wrapperPath: string;
  readonly baseDir: string;
  readonly port: number;
  readonly environment: Readonly<Record<string, string>>;
}): string => {
  const safeEnvironment: Record<string, string> = {};
  for (const key of [
    "HOME",
    "PATH",
    "CODEX_HOME",
    "CODEX_BIN",
    "CODEX_APP_SERVER_TRANSPORT",
    "CODEX_APP_SERVER_BIN",
    "T3_WORK_BROWSER_BINDING",
    "T3_WORK_BROWSER_MACHINE",
  ]) {
    const value = input.environment[key];
    if (value !== undefined && value !== "") safeEnvironment[key] = value;
  }
  const environment = Object.entries({
    ...safeEnvironment,
    HOME: input.environment.HOME ?? "/Users/millie",
    T3CODE_HOME: input.baseDir,
    T3CODE_HOST: "127.0.0.1",
    T3CODE_PORT: String(input.port),
    T3CODE_NO_BROWSER: "true",
    T3CODE_BACKEND_LAUNCHD: "1",
    T3_FORK_DEPLOYMENT_MARKER: DEPLOYMENT_MARKER,
    T3_FORK_DEPLOYMENT_COMMIT: input.commit,
  }).sort(([a], [b]) => a.localeCompare(b));
  const envXml = environment
    .map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`)
    .join("\n");
  const args = [
    input.wrapperPath,
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(input.port),
    "--base-dir",
    input.baseDir,
  ];
  const argsXml = args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>SoftResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>16384</integer>
  </dict>
  <key>HardResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>16384</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(NodePath.join(input.baseDir, "userdata/logs/t3-fork-backend.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(NodePath.join(input.baseDir, "userdata/logs/t3-fork-backend.error.log"))}</string>
</dict>
</plist>
`;
};

export const isOwnedWrapper = (content: string): boolean =>
  content.startsWith(`#!/bin/sh\n${WRAPPER_MARKER}\n`);

export const isOwnedPlist = (content: string, label: string): boolean =>
  content.includes(`<string>${xml(label)}</string>`) &&
  content.includes(`<string>${DEPLOYMENT_MARKER}</string>`);

export const assertOwnedDestinationContent = (
  content: string,
  kind: "wrapper" | "plist",
  label: string,
): void => {
  const owned = kind === "wrapper" ? isOwnedWrapper(content) : isOwnedPlist(content, label);
  if (!owned) fail(`${kind} destination is not owned by this deployment helper.`);
};

export const assertLaunchAgentState = (
  loaded: boolean,
  plistContent: string | undefined,
  label: string,
): void => {
  if (plistContent !== undefined) assertOwnedDestinationContent(plistContent, "plist", label);
  if (loaded && plistContent === undefined) {
    fail(
      "LaunchAgent label is loaded without a matching on-disk owned plist; refusing to claim it.",
    );
  }
};

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await NodeFSP.readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const copyIfPresent = async (
  source: string,
  destination: string,
  links = false,
): Promise<boolean> => {
  const stat = await optionalLstat(source);
  if (!stat) return false;
  if (stat.isSymbolicLink()) {
    if (!links) fail(`refusing to back up a symlink: ${source}`);
    await requireCapacity(NodePath.dirname(destination), 1024 * 1024);
    await NodeFSP.symlink(await NodeFSP.readlink(source), destination);
    return true;
  }
  if (stat.isDirectory()) {
    if (links) {
      await cloneCodeTree(source, destination);
      return true;
    }
    await requireCapacity(NodePath.dirname(destination));
    await NodeFSP.mkdir(destination, { mode: 0o700 });
    for (const entry of await NodeFSP.readdir(source))
      await copyIfPresent(NodePath.join(source, entry), NodePath.join(destination, entry), links);
  } else await forceClone(source, destination);
  return true;
};

const forceClone = async (source: string, destination: string): Promise<void> => {
  await requireCapacity(NodePath.dirname(destination), 1024 * 1024);
  await requireCommandSuccess(
    "/usr/bin/python3",
    [
      "-c",
      [
        "import ctypes,os,sys",
        "lib=ctypes.CDLL('/usr/lib/libSystem.B.dylib',use_errno=True)",
        "clone=lib.clonefile;clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_int];clone.restype=ctypes.c_int",
        "result=clone(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[2]),0)",
        "assert result==0, 'clonefile errno='+str(ctypes.get_errno())",
      ].join("\n"),
      source,
      destination,
    ],
    "forced APFS clone",
  );
};

/** Clone a code tree in one process while retaining per-file APFS and capacity admission. */
export const cloneCodeTree = async (source: string, destination: string): Promise<void> => {
  await requireCapacity(NodePath.dirname(destination));
  await requireCommandSuccess(
    "/usr/bin/python3",
    [
      NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "macos-storage.py"),
      "clone",
      source,
      destination,
    ],
    "forced APFS code tree clone",
    0,
  );
};

let liveSwitchDeadline = 0;
const runCommand = async (command: string, args: ReadonlyArray<string>, timeout = 30_000) => {
  const remaining = liveSwitchDeadline - Date.now();
  if (liveSwitchDeadline > 0 && remaining <= 0)
    return { stdout: "", stderr: "live switch budget exhausted; restore the old backend", code: 1 };
  try {
    const result = await execFile(command, [...args], {
      encoding: "utf8",
      timeout: liveSwitchDeadline > 0 ? Math.min(timeout || remaining, remaining) : timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { stdout: String(result.stdout), stderr: String(result.stderr), code: 0 };
  } catch (error) {
    const child = error as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      status?: number | null;
    };
    return { stdout: child.stdout ?? "", stderr: child.stderr ?? "", code: child.status ?? 1 };
  }
};

const requireCommandSuccess = async (
  command: string,
  args: ReadonlyArray<string>,
  description: string,
  timeout = 30_000,
) => {
  const result = await runCommand(command, args, timeout);
  if (result.code !== 0) fail(`${description} failed; refusing to continue.`);
  return result.stdout;
};

const nightlyScript = (name: string) => NodeURL.fileURLToPath(new URL(name, import.meta.url));

const nightlyAgent = async (input: {
  readonly options: BackendDeployOptions;
  readonly action: "idle" | "verify";
  readonly node: string;
  readonly entry: string;
  readonly environmentId: string;
  readonly pid: number;
}) => {
  const result = await runCommand(
    input.options.nodePath,
    [
      nightlyScript("./t3-macos-nightly-gates.mjs"),
      input.action,
      input.node,
      input.entry,
      input.options.baseDir,
      input.environmentId,
      String(input.pid),
    ],
    input.action === "idle" ? 180_000 : 480_000,
  );
  if (result.code !== 0)
    fail(`Authenticated nightly ${input.action} failed: ${result.stderr.trim()}`);
  return result.stdout;
};

export const inspectListeners = async (
  options: BackendDeployOptions,
  allowEmpty = false,
  inspect = runCommand,
): Promise<ReadonlyArray<LsofListener>> => {
  const result = await inspect("lsof", ["-nP", `-iTCP:${options.port}`, "-sTCP:LISTEN", "-Fpctn"]);
  if (result.code !== 0) {
    if (allowEmpty && result.stdout.trim() === "" && result.stderr.trim() === "") return [];
    fail("lsof could not inspect the live listener; refusing to claim ownership.");
  }
  const occupiedNames = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1))
    .filter((name) => name.endsWith(`:${options.port}`));
  if (
    occupiedNames.some(
      (name) => name !== `127.0.0.1:${options.port}` && name !== `[127.0.0.1]:${options.port}`,
    )
  ) {
    fail(
      `port ${options.port} has a non-loopback or ambiguous listener; refusing to claim ownership.`,
    );
  }
  return parseLsofListeners(result.stdout, "127.0.0.1", options.port);
};

const assertPortFree = async (port: number): Promise<void> => {
  const result = await runCommand("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpctn"]);
  if (result.code === 0 && result.stdout.trim() !== "")
    fail(`smoke port ${port} is already occupied; refusing to trust smoke health.`);
  if (result.code !== 0 && (result.stdout.trim() !== "" || result.stderr.trim() !== ""))
    fail(`could not prove smoke port ${port} is free.`);
};

const assertSmokeChildOwnsPort = async (
  child: NodeChildProcess.ChildProcess,
  port: number,
): Promise<void> => {
  if (child.pid === undefined)
    fail("candidate smoke process has no PID; refusing to trust smoke health.");
  const result = await runCommand("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpctn"]);
  if (result.code !== 0) fail("could not verify the candidate smoke listener owner.");
  const names = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("n") && line.slice(1).endsWith(`:${port}`))
    .map((line) => line.slice(1));
  if (
    names.length !== 1 ||
    (names[0] !== `127.0.0.1:${port}` && names[0] !== `[127.0.0.1]:${port}`)
  ) {
    fail("candidate smoke listener is not an unambiguous loopback listener.");
  }
  const listeners = parseLsofListeners(result.stdout, "127.0.0.1", port);
  assertSingleLoopbackListener(listeners, child.pid as number);
};

const currentCommand = async (pid: number): Promise<string> => {
  const result = await runCommand("ps", ["-p", String(pid), "-o", "command="]);
  if (result.code !== 0 || result.stdout.trim() === "")
    fail(`could not inspect command for PID ${pid}.`);
  return result.stdout.trim() as string;
};

const readEnvironmentId = async (baseDir: string): Promise<string> => {
  const id = (await readText(NodePath.join(baseDir, "userdata/environment-id")))?.trim();
  if (!id) fail("live T3 environment-id is absent; refusing to restart.");
  return id as string;
};

const sqliteQuery = async (dbPath: string, query: string, description: string): Promise<string> => {
  return (await requireCommandSuccess("sqlite3", ["-readonly", dbPath, query], description)).trim();
};

const sqliteColumns = async (dbPath: string, table: string): Promise<ReadonlySet<string>> => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) fail("invalid SQLite table name in idle guard.");
  const rows = await sqliteQuery(dbPath, `PRAGMA table_info(${table});`, `inspect ${table} schema`);
  const columns = new Set<string>();
  for (const row of rows.split(/\r?\n/)) {
    const column = row.split("|")[1];
    if (column) columns.add(column);
  }
  return columns;
};

const requireSqliteColumns = async (
  dbPath: string,
  table: string,
  required: ReadonlyArray<string>,
) => {
  const columns = await sqliteColumns(dbPath, table);
  if (columns.size === 0 || required.some((column) => !columns.has(column))) {
    fail(`SQLite idle guard cannot prove the ${table} schema; refusing to restart.`);
  }
};

export const idleGuardQueries = {
  unknownRuntime:
    "SELECT COUNT(*) FROM provider_session_runtime WHERE status IS NULL OR status NOT IN ('starting','running','stopped','error');",
  activeRuntime:
    "SELECT COUNT(*) FROM provider_session_runtime r LEFT JOIN projection_thread_sessions s ON s.thread_id=r.thread_id WHERE r.status='starting' OR (r.status='running' AND (s.thread_id IS NULL OR s.status IS NULL OR s.status<>'ready' OR s.active_turn_id IS NOT NULL));",
  unknownSessions:
    "SELECT COUNT(*) FROM projection_thread_sessions WHERE status IS NULL OR status NOT IN ('idle','starting','running','ready','interrupted','stopped','error');",
  unknownApprovals:
    "SELECT COUNT(*) FROM projection_pending_approvals WHERE status IS NULL OR status NOT IN ('pending','resolved','stale');",
  invalidInputs:
    "SELECT COUNT(*) FROM projection_threads WHERE pending_user_input_count IS NULL OR pending_user_input_count < 0;",
  unaccountedProjectionActivity:
    "SELECT COUNT(*) FROM projection_thread_sessions AS s LEFT JOIN provider_session_runtime AS r ON r.thread_id = s.thread_id WHERE (s.status IN ('starting','running') OR s.active_turn_id IS NOT NULL) AND (r.thread_id IS NULL OR r.status NOT IN ('stopped','error'));",
  pendingApprovals:
    "SELECT COUNT(*) FROM projection_pending_approvals AS a LEFT JOIN provider_session_runtime AS r ON r.thread_id = a.thread_id WHERE a.status = 'pending' AND (r.thread_id IS NULL OR r.status NOT IN ('stopped','error'));",
  pendingInputs:
    "SELECT COUNT(*) FROM projection_threads AS t LEFT JOIN provider_session_runtime AS r ON r.thread_id = t.thread_id WHERE t.pending_user_input_count > 0 AND (r.thread_id IS NULL OR r.status NOT IN ('stopped','error'));",
} as const;

const sqliteCount = async (dbPath: string, query: string, description: string): Promise<number> => {
  const value = await sqliteQuery(dbPath, query, description);
  if (!/^\d+$/.test(value))
    fail(`${description} returned an uncertain count; refusing to restart.`);
  return Number(value);
};

/**
 * The agent snapshot command is intentionally not used here.  On some T3
 * builds it runs migrations before returning its supposedly read-only JSON.
 * This guard only uses sqlite3 -readonly and fails closed on schema drift.
 */
export const assertLiveIdleReadOnly = async (dbPath: string): Promise<void> => {
  const manifest = process.env.T3CODE_GUARD_MANIFEST;
  const checkpointManifest = manifest
    ? JSON.parse(await NodeFSP.readFile(manifest, "utf8"))
    : undefined;
  if (manifest && checkpointManifest?.active_checkpoint === true) {
    if (NodePath.resolve(checkpointManifest.database) !== NodePath.resolve(dbPath))
      fail("Active checkpoint is for a different T3 database.");
    const guard = NodePath.join(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "macos-activation-guard.py",
    );
    await requireCommandSuccess(
      "/usr/bin/python3",
      [guard, "--manifest", manifest, "--gate-only"],
      "active checkpoint identity gate",
    );
    return;
  }
  await requireNoSymlink(dbPath, "live SQLite database");
  const currentPath = NodePath.join(NodePath.dirname(dbPath), "statev2.sqlite");
  if (await optionalLstat(currentPath)) {
    await requireNoSymlink(currentPath, "current SQLite database");
    await requireSqliteColumns(currentPath, "orchestration_v2_projection_runs", ["status"]);
    const busyCurrent = await sqliteCount(
      currentPath,
      "SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE status IS NULL OR status NOT IN ('completed','interrupted','failed','cancelled','rolled_back');",
      "SQLite current database idle guard",
    );
    if (busyCurrent)
      fail("T3 has active or unknown current orchestration runs; refusing to restart.");
  }
  const hasV2Runs = await sqliteCount(
    dbPath,
    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='orchestration_v2_projection_runs';",
    "SQLite orchestration version guard",
  );
  if (hasV2Runs) {
    await requireSqliteColumns(dbPath, "orchestration_v2_projection_runs", ["status"]);
    const busyV2 = await sqliteCount(
      dbPath,
      "SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE status IS NULL OR status NOT IN ('completed','interrupted','failed','cancelled','rolled_back');",
      "SQLite current orchestration idle guard",
    );
    if (busyV2) fail("T3 has active or unknown current orchestration runs; refusing to restart.");
  }
  await requireSqliteColumns(dbPath, "projection_thread_sessions", [
    "thread_id",
    "status",
    "active_turn_id",
  ]);
  await requireSqliteColumns(dbPath, "projection_pending_approvals", [
    "request_id",
    "thread_id",
    "status",
  ]);
  await requireSqliteColumns(dbPath, "projection_threads", [
    "thread_id",
    "pending_user_input_count",
  ]);
  await requireSqliteColumns(dbPath, "provider_session_runtime", ["thread_id", "status"]);
  const unknownRuntime = await sqliteCount(
    dbPath,
    idleGuardQueries.unknownRuntime,
    "SQLite provider runtime status guard",
  );
  const activeRuntime = await sqliteCount(
    dbPath,
    idleGuardQueries.activeRuntime,
    "SQLite active provider runtime guard",
  );
  const unknownSessions = await sqliteCount(
    dbPath,
    idleGuardQueries.unknownSessions,
    "SQLite session status guard",
  );
  const unknownApprovals = await sqliteCount(
    dbPath,
    idleGuardQueries.unknownApprovals,
    "SQLite approval status guard",
  );
  const invalidInputs = await sqliteCount(
    dbPath,
    idleGuardQueries.invalidInputs,
    "SQLite pending-input guard",
  );
  // Runtime 'running' also represents a connected, ready provider. Only an
  // explicit ready session with no active turn is exempt; starting, missing
  // or unknown session state still blocks. The external guard checks native work.
  const unaccountedProjectionActivity = await sqliteCount(
    dbPath,
    idleGuardQueries.unaccountedProjectionActivity,
    "SQLite projection/runtime reconciliation guard",
  );
  const pendingApprovals = await sqliteCount(
    dbPath,
    idleGuardQueries.pendingApprovals,
    "SQLite pending-approval guard",
  );
  const pendingInputs = await sqliteCount(
    dbPath,
    idleGuardQueries.pendingInputs,
    "SQLite pending-input count guard",
  );
  const preservePending = process.env.T3CODE_PRESERVE_PENDING_REQUESTS === "1";
  if (preservePending && !process.env.T3CODE_PRESTOP_GUARD)
    fail("Pending preservation requires the exact pre-stop fingerprint guard.");
  if (
    unknownRuntime ||
    activeRuntime ||
    unknownSessions ||
    unknownApprovals ||
    invalidInputs ||
    unaccountedProjectionActivity ||
    (!preservePending && (pendingApprovals || pendingInputs))
  ) {
    fail(
      "T3 is not idle (active session, approval, user input, or unknown state); refusing to restart.",
    );
  }
};

/** The first start on a new database migrates before it serves; it may take this long. */
export const FIRST_START_HEALTH_MS = 30 * 60_000;
/** A first start whose database files stop changing for this long is treated as stuck. */
export const FIRST_START_STALL_MS = 10 * 60_000;

export interface HealthWaitPolicy {
  readonly timeoutMs: number;
  /** Returns a value that changes while startup work progresses. */
  readonly progress?: () => Promise<string>;
  readonly stallMs?: number;
}

export interface HealthWaitClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

const realClock: HealthWaitClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Retries `probe` until it passes or the timeout ends. With `progress`, it also
 * stops once the progress signature has stayed the same for `stallMs`.
 */
export const waitWithProgress = async (
  probe: () => Promise<void>,
  policy: HealthWaitPolicy,
  clock: HealthWaitClock = realClock,
): Promise<{ readonly passed: boolean; readonly reason: string; readonly lastError: unknown }> => {
  const started = clock.now();
  const deadline = started + policy.timeoutMs;
  const stallMs = policy.stallMs ?? FIRST_START_STALL_MS;
  let lastError: unknown;
  let signature = policy.progress ? await policy.progress() : "";
  let changedAt = started;
  while (clock.now() < deadline) {
    try {
      await probe();
      return { passed: true, reason: "healthy", lastError: undefined };
    } catch (error) {
      lastError = error;
    }
    if (policy.progress) {
      const next = await policy.progress();
      if (next !== signature) {
        signature = next;
        changedAt = clock.now();
      } else if (clock.now() - changedAt >= stallMs) {
        return { passed: false, reason: "startup stopped making database progress", lastError };
      }
    }
    await clock.sleep(1_000);
  }
  return { passed: false, reason: `no health within ${policy.timeoutMs} ms`, lastError };
};

/** Sizes and times of the current database files and any in-flight V1 import snapshot. */
export const migrationProgress = async (userdata: string): Promise<string> => {
  const names = ["statev2.sqlite", "statev2.sqlite-wal"];
  for (const entry of await NodeFSP.readdir(userdata).catch((): string[] => []))
    if (entry.startsWith(".v2-import-")) names.push(NodePath.join(entry, "snapshot.sqlite"));
  const parts: string[] = [];
  for (const name of names.toSorted()) {
    const info = await optionalLstat(NodePath.join(userdata, name));
    parts.push(info ? `${name}:${info.size}:${info.mtimeMs}` : `${name}:-`);
  }
  return parts.join("|");
};

/**
 * Moves a current database created by a failed first start out of the live directory.
 * The old server keeps writing state.sqlite, so a later start must copy it afresh.
 */
export const setAsideFirstStartDatabase = async (
  userdata: string,
  destination: string,
): Promise<ReadonlyArray<string>> => {
  const names = (await NodeFSP.readdir(userdata)).filter(
    (entry) =>
      entry === "statev2.sqlite" ||
      entry === "statev2.sqlite-wal" ||
      entry === "statev2.sqlite-shm" ||
      entry.startsWith(".v2-import-"),
  );
  if (names.length === 0) return [];
  await NodeFSP.mkdir(destination, { mode: 0o700 });
  for (const name of names)
    await NodeFSP.rename(NodePath.join(userdata, name), NodePath.join(destination, name));
  return names;
};

const probeHttp = async (port: number, expectedEnvironmentId?: string): Promise<void> => {
  const response = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  const body = (await response.json()) as { environmentId?: unknown };
  if (expectedEnvironmentId !== undefined && body.environmentId !== expectedEnvironmentId)
    fail("health identity does not match the preserved T3 environment.");
  const root = await fetch(`http://127.0.0.1:${port}/`, {
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
  });
  assertRootHttpStatus(root.status);
  const health = await fetch(`http://127.0.0.1:${port}/api/health`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (health.status !== 200) throw new Error(`health status ${health.status}`);
};

const waitForHttp = async (
  port: number,
  expectedEnvironmentId?: string,
  timeoutMs = 60_000,
  progress?: () => Promise<string>,
): Promise<void> => {
  const result = await waitWithProgress(
    () => probeHttp(port, expectedEnvironmentId),
    progress ? { timeoutMs, progress } : { timeoutMs },
  );
  if (!result.passed)
    fail(
      `HTTP health did not pass on loopback port ${port} (${result.reason}): ${String(result.lastError)}.`,
    );
};

export const assertRootHttpStatus = (status: number): void => {
  if (status !== 200) fail(`GET / returned HTTP ${status}; expected 200 from the web client.`);
};

const spawnServer = (
  nodePath: string,
  entry: string,
  home: string,
  port: number,
  env: NodeJS.ProcessEnv,
) =>
  NodeChildProcess.spawn(
    nodePath,
    [entry, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", home],
    {
      env: {
        ...env,
        HOME: env.HOME ?? NodeOS.homedir(),
        T3CODE_HOME: home,
        T3CODE_HOST: "127.0.0.1",
        T3CODE_PORT: String(port),
        T3CODE_NO_BROWSER: "true",
      },
      stdio: "ignore",
    },
  );

const stopChild = async (child: NodeChildProcess.ChildProcess): Promise<void> => {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 10_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
};

const runIsolatedSmoke = async (options: BackendDeployOptions): Promise<void> => {
  const preflight = NodePath.join(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "macos-release-preflight.py",
  );
  await requireCommandSuccess(
    "/usr/bin/python3",
    [
      preflight,
      "--backend",
      await candidateEntryPath(options.candidate),
      "--node",
      options.nodePath,
      "--home",
      options.baseDir,
      "--output",
      options.smokeHome + "-real-state",
    ],
    "copied-state candidate preflight",
    600_000,
  );
  await ensurePrivateDirectory(options.smokeHome, "smoke home", true);
  await assertPortFree(options.smokePort);
  const child = spawnServer(
    options.nodePath,
    await candidateEntryPath(options.candidate),
    options.smokeHome,
    options.smokePort,
    process.env,
  );
  try {
    await waitForHttp(options.smokePort, undefined, 90_000);
    if (child.exitCode !== null) fail("candidate smoke process exited before health completed.");
    await assertSmokeChildOwnsPort(child, options.smokePort);
  } finally {
    await stopChild(child);
    await NodeFSP.rm(options.smokeHome, { recursive: true, force: true });
  }
};

const ensureOwnedDestination = async (
  path: string,
  kind: "wrapper" | "plist",
  label: string,
): Promise<void> => {
  const stat = await optionalLstat(path);
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isFile())
    fail(`${kind} destination is not a regular file: ${path}`);
  const content = await NodeFSP.readFile(path, "utf8");
  try {
    assertOwnedDestinationContent(content, kind, label);
  } catch (error) {
    if (isDeploymentGuardError(error)) fail(`${error.message}: ${path}`);
    throw error;
  }
};

const atomicWriteOwned = async (
  path: string,
  content: string,
  mode: number,
  kind: "wrapper" | "plist",
  label: string,
) => {
  await ensureOwnedDestination(path, kind, label);
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${NodeCrypto.randomUUID()}`;
  const handle = await NodeFSP.open(temp, "wx", mode);
  try {
    await handle.writeFile(content, "utf8");
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
  try {
    await ensureOwnedDestination(path, kind, label);
    await NodeFSP.rename(temp, path);
    await NodeFSP.chmod(path, mode);
  } catch (error) {
    await NodeFSP.rm(temp, { force: true });
    throw error;
  }
};

export const backupDatabase = async (dbPath: string, destination: string): Promise<void> => {
  await requireNoSymlink(dbPath, "live SQLite database");
  if (await optionalLstat(destination)) fail("Database rollback already exists.");
  const pendingWal = await optionalLstat(`${dbPath}-wal`);
  await requireCapacity(NodePath.dirname(destination), (pendingWal?.size ?? 0) * 2 + 1024 * 1024);
  // Stop the writer, then recover a private DB+WAL clone without evicting other readers.
  await requireCommandSuccess(
    "/usr/bin/python3",
    [
      NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "macos-storage.py"),
      "snapshot",
      dbPath,
      destination,
    ],
    "quiescent SQLite snapshot",
  );
  await NodeFSP.chmod(destination, 0o600);
};

export const verifyDatabaseBackup = async (destination: string): Promise<void> => {
  const check = await requireCommandSuccess(
    "/usr/bin/python3",
    [
      "-c",
      [
        "import pathlib,sqlite3,sys",
        "database=sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri()+'?mode=ro&immutable=1',uri=True)",
        "rows=database.execute('PRAGMA integrity_check').fetchall()",
        "assert rows==[('ok',)], 'SQLite snapshot integrity check failed'",
        "database.close();print('ok')",
      ].join("\n"),
      destination,
    ],
    "SQLite integrity check",
    0,
  );
  if (check.trim() !== "ok") fail("SQLite integrity check did not return ok.");
};

/** A recovery may activate an existing identical bundle, never replace its contents. */
export const assertInstallMatches = async (candidate: string, installed: string): Promise<void> => {
  const fingerprint = async (root: string): Promise<string> => {
    const digest = NodeCrypto.createHash("sha256");
    const walk = async (directory: string): Promise<void> => {
      for (const name of (await NodeFSP.readdir(directory)).toSorted()) {
        const path = NodePath.join(directory, name);
        const stat = await NodeFSP.lstat(path);
        digest.update(`${NodePath.relative(root, path)}\0`);
        if (stat.isSymbolicLink()) digest.update(`link:${await NodeFSP.readlink(path)}\0`);
        else if (stat.isDirectory()) {
          digest.update("directory\0");
          await walk(path);
        } else {
          digest.update(`file:${stat.size}\0`);
          digest.update(await NodeFSP.readFile(path));
        }
      }
    };
    await walk(root);
    return digest.digest("hex");
  };
  if ((await fingerprint(candidate)) !== (await fingerprint(installed)))
    fail("Existing install differs from the verified candidate; refusing to overwrite it.");
};

/** Only this deployer's receipt-owned prior rollback is eligible for retirement. */
export const retirePreviousRollback = async (
  backupRoot: string,
  current: string,
  archive: (directory: string) => Promise<void> = async (directory) => {
    await requireCommandSuccess(
      "/usr/bin/python3",
      [
        NodeURL.fileURLToPath(new URL("./macos-rollback-archive.py", import.meta.url)),
        "archive",
        directory,
        "millie",
        NodePath.basename(directory),
        "rollback",
      ],
      "verified recoverable local rollback archive",
      // Full inventories of large cold databases share the host operation's
      // deadline, not the short deadline used for process-inspection commands.
      0,
    );
  },
): Promise<void> => {
  await requireNoSymlink(current, "current rollback");
  await requireNoSymlink(NodePath.join(current, "state.sqlite"), "current rollback database");
  const marker = NodePath.join(backupRoot, "latest-rollback.json");
  const text = await readText(marker);
  let obsolete: string | undefined;
  if (text) {
    const previous = JSON.parse(text) as { marker?: string; directory?: string };
    if (previous.marker !== DEPLOYMENT_MARKER || typeof previous.directory !== "string")
      throw new DeploymentGuardError({
        message: "Previous rollback marker is not owned by this deployer.",
      });
    const root = await NodeFSP.realpath(backupRoot);
    const old = await NodeFSP.realpath(previous.directory);
    if (NodePath.dirname(old) !== root || old === root)
      fail("Rollback retirement escapes its root.");
    if (old !== (await NodeFSP.realpath(current))) {
      await requireNoSymlink(previous.directory, "previous rollback");
      await requireNoSymlink(NodePath.join(old, "state.sqlite"), "previous rollback database");
      if (!/^[0-9]+-[0-9a-f]{12}$/.test(NodePath.basename(old)))
        fail("Previous rollback directory is not an install receipt.");
      obsolete = old;
    }
  }
  const temporary = `${marker}.${NodeCrypto.randomUUID()}.pending`;
  await requireCapacity(backupRoot);
  const pendingPath = NodePath.join(backupRoot, "pending-rollback-retirement.json");
  if (await optionalLstat(pendingPath))
    await requireNoSymlink(pendingPath, "pending retirement receipt");
  const pendingText = await readText(pendingPath);
  const pending: { marker: string; current: string; directories: string[] } = pendingText
    ? JSON.parse(pendingText)
    : { marker: DEPLOYMENT_MARKER, current, directories: [] };
  const root = await NodeFSP.realpath(backupRoot);
  if (
    pending.marker !== DEPLOYMENT_MARKER ||
    !Array.isArray(pending.directories) ||
    pending.directories.some(
      (directory) =>
        typeof directory !== "string" ||
        NodePath.dirname(directory) !== root ||
        !/^[0-9]+-[0-9a-f]{12}$/.test(NodePath.basename(directory)),
    )
  )
    fail("Pending rollback retirement escapes its receipt root.");
  if (obsolete && !pending.directories.includes(obsolete)) pending.directories.push(obsolete);
  pending.current = current;
  await NodeFSP.writeFile(pendingPath, JSON.stringify(pending), { mode: 0o600 });
  await NodeFSP.writeFile(
    temporary,
    JSON.stringify({ marker: DEPLOYMENT_MARKER, directory: current }),
    { mode: 0o600, flag: "wx" },
  );
  await NodeFSP.rename(temporary, marker);
  for (const directory of pending.directories) {
    await archive(directory);
    if (await optionalLstat(directory))
      await NodeFSP.rm(directory, { recursive: true, force: false });
  }
  await NodeFSP.unlink(pendingPath);
};

const backupConfig = async (baseDir: string, destination: string): Promise<void> => {
  const state = NodePath.join(baseDir, "userdata");
  const files = [
    "settings.json",
    "keybindings.json",
    "environment-id",
    "anonymous-id",
    "server-runtime.json",
  ];
  const directories = ["secrets", "providers", "attachments"];
  await NodeFSP.mkdir(destination, { recursive: true, mode: 0o700 });
  for (const relative of files)
    await copyIfPresent(NodePath.join(state, relative), NodePath.join(destination, relative));
  for (const relative of directories) {
    const source = NodePath.join(state, relative);
    const stat = await optionalLstat(source);
    if (!stat) continue;
    await copyIfPresent(source, NodePath.join(destination, relative));
  }
};

const backupPath = async (path: string, destination: string): Promise<void> => {
  const stat = await optionalLstat(path);
  if (!stat) return;
  if (stat.isSymbolicLink()) fail(`refusing to back up symlink ${path}`);
  await copyIfPresent(path, destination);
};

export const localEnvironment = (
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const key of [
    "HOME",
    "PATH",
    "CODEX_HOME",
    "CODEX_BIN",
    "CODEX_APP_SERVER_TRANSPORT",
    "CODEX_APP_SERVER_BIN",
    "T3_WORK_BROWSER_BINDING",
    "T3_WORK_BROWSER_MACHINE",
  ]) {
    const value = environment[key];
    if (value !== undefined && value !== "") result[key] = value;
  }
  const inheritedPath = result.PATH ?? "";
  const preferredPath = [
    "/Users/millie/.local/bin",
    "/Users/millie/.local/lib/node-v24.18.0/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  result.PATH = [
    ...preferredPath,
    ...inheritedPath.split(":").filter((entry) => entry !== "" && !preferredPath.includes(entry)),
  ].join(":");
  result.HOME ??= "/Users/millie";
  return result;
};

const launchAgentPath = (label: string): string =>
  NodePath.join(NodeOS.homedir(), "Library/LaunchAgents", `${label}.plist`);
const wrapperPath = (): string => NodePath.join(NodeOS.homedir(), ".local/bin/t3");
const installPath = (commit: string): string =>
  NodePath.join(NodeOS.homedir(), ".local/lib/t3-fork", commit);

const launchctlPrint = async (uid: number, label: string): Promise<boolean> => {
  const result = await runCommand("launchctl", ["print", `gui/${uid}/${label}`]);
  return result.code === 0;
};

/** HTTP and environment identity alone can belong to an SSH fallback that won the stop gap. */
export const requireLaunchAgentPid = (output: string): number => {
  const matches = [...output.matchAll(/^\s*pid = (\d+)\s*$/gm)];
  const pid = Number(matches[0]?.[1]);
  if (matches.length !== 1 || !Number.isSafeInteger(pid) || pid <= 0)
    fail("candidate LaunchAgent has no unambiguous running PID; health is not deployment proof.");
  return pid;
};

const assertInstalledBackendOwner = async (
  options: BackendDeployOptions,
  uid: number,
  destination: string,
): Promise<void> => {
  const job = await requireCommandSuccess(
    "launchctl",
    ["print", `gui/${uid}/${options.label}`],
    "candidate LaunchAgent ownership",
  );
  const pid = requireLaunchAgentPid(job);
  assertSingleLoopbackListener(await inspectListeners(options), pid);
  assertProcessIdentity({
    expectedPid: pid,
    actualPid: pid,
    command: await currentCommand(pid),
    oldEntry: NodePath.join(destination, "dist/bin.mjs"),
    baseDir: options.baseDir,
    host: "127.0.0.1",
    port: options.port,
  });
};

/**
 * `launchctl bootout` returns before launchd finishes removing the job, and a
 * bootstrap issued in that window fails with an I/O error. Wait until the
 * label is gone so the following bootstrap starts from a clean domain.
 */
const bootoutAndWait = async (uid: number, label: string, description: string): Promise<void> => {
  await runCommand("launchctl", ["bootout", `gui/${uid}/${label}`]);
  for (let wait = 0; wait < 10; wait += 1) {
    if (!(await launchctlPrint(uid, label))) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  fail(`${description} left ${label} loaded; refusing to bootstrap over it.`);
};

const waitForListenerRelease = async (options: BackendDeployOptions): Promise<void> => {
  for (let wait = 0; wait < 10; wait += 1) {
    if ((await inspectListeners(options, true)).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  fail("server did not release its exact listener; refusing to start a second server.");
};

const runPlan = (options: BackendDeployOptions): void => {
  const destination = installPath(options.commit);
  const plist = launchAgentPath(options.label);
  for (const line of [
    `candidate: ${options.candidate}`,
    `commit: ${options.commit}`,
    `install: ${destination}`,
    `wrapper: ${wrapperPath()}`,
    `launch agent: ${plist}`,
    `live backend: 127.0.0.1:${options.port} with base ${options.baseDir}`,
    `smoke validation: fresh ${options.smokeHome} on 127.0.0.1:${options.smokePort}`,
    "PLAN ONLY: no SSH, launchctl, process, database, or filesystem mutation will occur.",
  ])
    console.log(line);
};

const rollbackDeployment = async (input: {
  readonly options: BackendDeployOptions;
  readonly uid: number;
  readonly plist: string;
  readonly wrapper: string;
  readonly oldPlist: string | undefined;
  readonly oldWrapper: string | undefined;
  readonly oldLaunchAgentWasLoaded: boolean;
  readonly environmentId: string;
  readonly firstStartDatabaseAside?: string;
  readonly databaseBackup?: string;
  readonly installedEntry?: string;
  readonly preserveDatabase?: string;
}): Promise<void> => {
  if (input.options.nightlyV2 && input.installedEntry !== undefined) {
    const listeners = await inspectListeners(input.options, true);
    if (listeners.length !== 0) {
      const pid = listeners[0]!.pid;
      assertSingleLoopbackListener(listeners, pid);
      assertProcessIdentity({
        expectedPid: pid,
        actualPid: pid,
        command: await currentCommand(pid),
        oldEntry: input.installedEntry,
        baseDir: input.options.baseDir,
        host: "127.0.0.1",
        port: input.options.port,
      });
      await nightlyAgent({
        options: input.options,
        action: "idle",
        node: input.options.nodePath,
        entry: input.installedEntry,
        environmentId: input.environmentId,
        pid,
      });
    }
  }
  await bootoutAndWait(input.uid, input.options.label, "rollback bootout");
  await waitForListenerRelease(input.options);
  const liveDatabase = NodePath.join(input.options.baseDir, "userdata/statev2.sqlite");
  if (input.preserveDatabase !== undefined) {
    try {
      await backupDatabase(liveDatabase, input.preserveDatabase);
      await verifyDatabaseBackup(input.preserveDatabase);
    } catch (error) {
      await requireCommandSuccess(
        "launchctl",
        ["bootstrap", `gui/${input.uid}`, input.plist],
        "restart current backend after rollback backup failure",
      );
      await waitForHttp(input.options.port, input.environmentId, 30_000);
      throw error;
    }
  }
  if (input.databaseBackup !== undefined) {
    const restore = (source: string) =>
      requireCommandSuccess(
        input.options.nodePath,
        [nightlyScript("./t3-database-rehearsal.mjs"), "restore", source, liveDatabase],
        "SQLite rollback into the existing file",
        0,
      );
    try {
      await restore(input.databaseBackup);
    } catch (error) {
      if (input.preserveDatabase !== undefined) {
        await restore(input.preserveDatabase);
        await requireCommandSuccess(
          "launchctl",
          ["bootstrap", `gui/${input.uid}`, input.plist],
          "restart current backend after rollback restore failure",
        );
        await waitForHttp(input.options.port, input.environmentId, 30_000);
      }
      throw error;
    }
  }
  await restoreDeploymentFiles(input.plist, input.wrapper, input.oldPlist, input.oldWrapper);
  let setAsideError: unknown;
  if (input.firstStartDatabaseAside !== undefined) {
    try {
      const moved = await setAsideFirstStartDatabase(
        NodePath.join(input.options.baseDir, "userdata"),
        input.firstStartDatabaseAside,
      );
      console.error(`set aside the failed first-start database: ${moved.join(", ") || "none"}`);
    } catch (error) {
      setAsideError = error;
    }
  }
  if (input.oldLaunchAgentWasLoaded) {
    await requireCommandSuccess(
      "launchctl",
      ["bootstrap", `gui/${input.uid}`, input.plist],
      "owned LaunchAgent rollback bootstrap",
    );
    await waitForHttp(input.options.port, input.environmentId, 30_000);
  } else {
    const old = spawnServer(
      input.options.oldNodePath,
      input.options.oldEntry,
      input.options.baseDir,
      input.options.port,
      process.env,
    );
    await waitForHttp(input.options.port, input.environmentId, 30_000);
    if (old.exitCode !== null) fail("rollback old server exited before health completed.");
  }
  await signalReleaseHealth();
  if (setAsideError !== undefined)
    fail(`could not set aside the failed first-start database: ${String(setAsideError)}`);
};

type DeploymentPhase = "prepared" | "stopped" | "candidate-start-attempted";

export const recoverFailedDeployment = async (input: {
  readonly phase: DeploymentPhase;
  readonly error: unknown;
  readonly restore: () => Promise<void>;
  readonly rollback: () => Promise<void>;
  readonly listeners: () => Promise<ReadonlyArray<LsofListener>>;
}): Promise<never> => {
  try {
    if (input.phase === "prepared") await input.restore();
    else {
      // The old listener fingerprint is invalid after stopping it; ownership remains checked by rollback.
      if (input.phase !== "candidate-start-attempted" && (await input.listeners()).length !== 0) {
        fail("a listener appeared before candidate startup; refusing rollback mutation.");
      }
      await input.rollback();
    }
  } catch (recoveryError) {
    const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
    throw new AggregateError(
      [input.error, recoveryError],
      `deployment failed: ${message(input.error)}; recovery failed: ${message(recoveryError)}`,
      { cause: recoveryError },
    );
  }
  throw input.error;
};

const requireExternalPreStopGuard = async (captureRecovery = false): Promise<void> => {
  const guard = process.env.T3CODE_PRESTOP_GUARD;
  if (guard) {
    await requireCommandSuccess("/usr/bin/python3", [guard, "--gate-only"], "overnight idle gate");
  }
  const recovery = process.env.T3CODE_RELEASE_RECOVERY_MANIFEST;
  if (captureRecovery && recovery) {
    await requireCommandSuccess(
      "/usr/bin/python3",
      [
        NodeURL.fileURLToPath(new URL("./macos-release-supervisor.py", import.meta.url)),
        "capture-host",
        recovery,
      ],
      "release lane inventory",
    );
  }
};

const signalReleaseHealth = async (): Promise<void> => {
  const recovery = process.env.T3CODE_RELEASE_RECOVERY_MANIFEST;
  if (!recovery) return;
  try {
    await requireCommandSuccess(
      "/usr/bin/python3",
      [
        NodeURL.fileURLToPath(new URL("./macos-release-supervisor.py", import.meta.url)),
        "mark-health",
        recovery,
      ],
      "release health signal",
    );
  } catch {
    console.error("early recovery health signal held; final recovery remains pending");
  }
};

export const stopOwnedBackend = async (input: {
  readonly loaded: boolean;
  readonly prepare: () => Promise<void>;
  readonly onStopping: () => void;
  readonly bootout: () => Promise<void>;
  readonly listeners: () => Promise<ReadonlyArray<LsofListener>>;
  readonly identity: ProcessIdentityInput;
  readonly command: () => Promise<string>;
  readonly guard: () => Promise<void>;
  readonly stop: () => void;
}): Promise<void> => {
  await input.prepare();
  await input.guard();
  if (input.loaded) {
    input.onStopping();
    await input.bootout();
  }
  // A reconnect may have left an SSH-owned listener beside the stale job.
  // Reconcile the port after unloading, never assume bootout stopped it.
  const remaining = await input.listeners();
  if (remaining.length === 0) return;
  assertSingleLoopbackListener(remaining, input.identity.expectedPid);
  let command: string;
  try {
    command = await input.command();
  } catch (error) {
    if ((await input.listeners()).length === 0) return;
    throw error;
  }
  assertProcessIdentity({ ...input.identity, command });
  const beforeSignal = await input.listeners();
  if (beforeSignal.length === 0) return;
  assertSingleLoopbackListener(beforeSignal, input.identity.expectedPid);
  if (!input.loaded) input.onStopping();
  try {
    input.stop();
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ESRCH" &&
      (await input.listeners()).length === 0
    )
      return;
    throw error;
  }
};

const restoreDeploymentFiles = async (
  plist: string,
  wrapper: string,
  oldPlist: string | undefined,
  oldWrapper: string | undefined,
): Promise<void> => {
  await NodeFSP.rm(plist, { force: true });
  if (oldPlist !== undefined) await NodeFSP.writeFile(plist, oldPlist, { mode: 0o600 });
  await NodeFSP.rm(wrapper, { force: true });
  if (oldWrapper !== undefined) await NodeFSP.writeFile(wrapper, oldWrapper, { mode: 0o700 });
};

const assertMillieHost = (): void => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone host-side operator has no Effect runtime; the deployment guard requires the real host platform.
  if (process.platform !== "darwin") fail("--execute is restricted to macOS.");
  if (NodeOS.userInfo().username !== "millie" || NodeOS.homedir() !== "/Users/millie")
    fail("--execute must run as the millie user with /Users/millie as HOME.");
};

const fileDigest = async (file: string): Promise<string> => {
  await requireNoSymlink(file, "rollback receipt input");
  const digest = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
};

const receiptFile = "nightly-rollback.json";

const rollbackNightly = async (path: string): Promise<void> => {
  assertMillieHost();
  const receiptPath = absolute(path, "--rollback-nightly");
  await requireNoSymlink(receiptPath, "rollback receipt");
  const receipt = JSON.parse(await NodeFSP.readFile(receiptPath, "utf8"));
  const options = validateOptions(receipt.options);
  const runDir = NodePath.dirname(receiptPath);
  if (
    receipt.schema !== 1 ||
    !options.nightlyV2 ||
    options.dryRun ||
    NodePath.basename(receiptPath) !== receiptFile ||
    NodePath.dirname(runDir) !== options.backupRoot ||
    !new RegExp(`^\\d{17}-${options.commit.slice(0, 12)}$`).test(NodePath.basename(runDir)) ||
    (await NodeFSP.realpath(runDir)) !== runDir
  )
    fail("Invalid nightly rollback receipt path or options.");
  const environmentId = await readEnvironmentId(options.baseDir);
  if (receipt.environmentId !== environmentId)
    fail("Rollback receipt belongs to another environment.");
  const installed = installPath(options.commit);
  const installedEntry = await candidateEntryPath(installed);
  if (
    typeof receipt.oldLaunchAgentWasLoaded !== "boolean" ||
    (await fileDigest(installedEntry)) !== receipt.installedEntryDigest ||
    (await fileDigest(options.oldEntry)) !== receipt.oldEntryDigest
  ) {
    fail("Installed or previous release does not match the rollback receipt.");
  }
  const databaseBackup = NodePath.join(runDir, "statev2.sqlite");
  await requireNoSymlink(databaseBackup, "rollback database");
  await verifyDatabaseBackup(databaseBackup);
  const plist = launchAgentPath(options.label);
  const wrapper = wrapperPath();
  if (
    (await fileDigest(plist)) !== receipt.installedPlistDigest ||
    (await fileDigest(wrapper)) !== receipt.installedWrapperDigest
  ) {
    fail("The installed LaunchAgent or wrapper changed since deployment.");
  }
  const priorText = async (file: string, digest: unknown) => {
    const archive = NodePath.join(runDir, file);
    if (digest === null && !(await optionalLstat(archive))) return undefined;
    if ((await fileDigest(archive)) !== digest)
      fail(`Rollback file ${file} differs from its receipt.`);
    return await NodeFSP.readFile(archive, "utf8");
  };
  const oldPlist = await priorText("previous-launch-agent.plist", receipt.oldPlistDigest);
  const oldWrapper = await priorText("previous-t3-wrapper", receipt.oldWrapperDigest);
  assertLaunchAgentState(receipt.oldLaunchAgentWasLoaded, oldPlist, options.label);
  if (oldWrapper !== undefined) assertOwnedDestinationContent(oldWrapper, "wrapper", options.label);
  const uid = Number((await requireCommandSuccess("id", ["-u"], "user identity")).trim());
  await assertInstalledBackendOwner(options, uid, installed);
  await requireCapacity(runDir);
  const preserveDatabase = NodePath.join(
    runDir,
    `before-manual-rollback-${NodeCrypto.randomUUID()}.sqlite`,
  );
  await rollbackDeployment({
    options,
    uid,
    plist,
    wrapper,
    oldPlist,
    oldWrapper,
    oldLaunchAgentWasLoaded: receipt.oldLaunchAgentWasLoaded,
    environmentId,
    databaseBackup,
    installedEntry,
    preserveDatabase,
  });
  console.log(`Previous backend restored; later database retained at ${preserveDatabase}`);
};

const deploy = async (options: BackendDeployOptions): Promise<void> => {
  assertMillieHost();
  await validateCandidate(options);
  await requireCapacity(options.baseDir);
  await requireStartupCapacity(options.baseDir);
  await requireNoSymlink(options.baseDir, "live T3 base directory");
  const environmentId = await readEnvironmentId(options.baseDir);
  const currentDatabase = NodePath.join(options.baseDir, "userdata/statev2.sqlite");
  const listeners = await inspectListeners(options);
  const pid = options.expectedOldPid!;
  assertSingleLoopbackListener(listeners, pid);
  assertProcessIdentity({
    expectedPid: pid,
    actualPid: pid,
    command: await currentCommand(pid),
    oldEntry: options.oldEntry,
    baseDir: options.baseDir,
    host: "127.0.0.1",
    port: options.port,
  });
  const idle = () =>
    options.nightlyV2
      ? nightlyAgent({
          options,
          action: "idle",
          node: options.oldNodePath,
          entry: options.oldEntry,
          environmentId,
          pid,
        })
      : assertLiveIdleReadOnly(NodePath.join(options.baseDir, "userdata/state.sqlite"));
  if (options.nightlyV2) await requireNoSymlink(currentDatabase, "current SQLite database");
  await idle();
  await runIsolatedSmoke(options);

  const runId = `${new Date().toISOString().replaceAll(/[-:.TZ]/g, "")}-${options.commit.slice(0, 12)}`;
  const runDir = NodePath.join(options.backupRoot, runId);
  await ensurePrivateDirectory(options.backupRoot, "backup root", false);
  await ensurePrivateDirectory(runDir, "backup run directory", true);
  if (options.nightlyV2) {
    const preflight = NodePath.join(runDir, "preflight");
    const database = await NodeFSP.stat(currentDatabase);
    const wal = await optionalLstat(`${currentDatabase}-wal`);
    if (wal && !wal.isFile()) fail("Invalid current SQLite write-ahead log.");
    await requireCapacity(runDir, database.size + (wal?.size ?? 0));
    await ensurePrivateDirectory(preflight, "SQLite rehearsal backup directory", true);
    const helper = nightlyScript("./t3-database-rehearsal.mjs");
    const backup = await requireCommandSuccess(
      options.nodePath,
      [helper, "backup", currentDatabase, NodePath.join(preflight, "statev2.sqlite")],
      "online SQLite backup",
      0,
    );
    await NodeFSP.writeFile(NodePath.join(runDir, "online-backup.json"), backup, { mode: 0o600 });
    const rehearsal = await requireCommandSuccess(
      options.nodePath,
      [helper, await candidateEntryPath(options.candidate), preflight],
      "candidate startup on the SQLite rehearsal copy",
      420_000,
    );
    await NodeFSP.writeFile(NodePath.join(runDir, "rehearsal.json"), rehearsal, { mode: 0o600 });
    await requireCapacity(runDir);
  }
  const plist = launchAgentPath(options.label);
  const wrapper = wrapperPath();
  const oldPlist = await readText(plist);
  const oldWrapper = await readText(wrapper);
  const uid = Number((await requireCommandSuccess("id", ["-u"], "user identity")).trim());
  const oldLaunchAgentWasLoaded = await launchctlPrint(uid, options.label);
  assertLaunchAgentState(oldLaunchAgentWasLoaded, oldPlist, options.label);
  if (oldWrapper !== undefined) assertOwnedDestinationContent(oldWrapper, "wrapper", options.label);
  await backupPath(plist, NodePath.join(runDir, "previous-launch-agent.plist"));
  await backupPath(wrapper, NodePath.join(runDir, "previous-t3-wrapper"));

  const destination = installPath(options.commit);
  const destinationParent = NodePath.dirname(destination);
  await NodeFSP.mkdir(destinationParent, { recursive: true, mode: 0o700 });
  await requireNoSymlink(destinationParent, "versioned install parent");
  if (await optionalLstat(destination)) {
    if (process.env.T3CODE_REUSE_VERIFIED_INSTALL !== "1")
      fail(`versioned install already exists; refusing to overwrite ${destination}`);
    await requireNoSymlink(destination, "existing install");
    await validateCandidate({ ...options, candidate: destination });
    await assertInstallMatches(options.candidate, destination);
  } else {
    const temporaryInstall = NodePath.join(
      destinationParent,
      `.${options.commit}.tmp-${process.pid}-${NodeCrypto.randomUUID()}`,
    );
    await ensurePrivateDirectory(temporaryInstall, "temporary install", true);
    try {
      for (const entry of await NodeFSP.readdir(options.candidate)) {
        await copyIfPresent(
          NodePath.join(options.candidate, entry),
          NodePath.join(temporaryInstall, entry),
          true,
        );
      }
      if (await optionalLstat(destination))
        fail("versioned install appeared during copy; refusing to replace it.");
      await NodeFSP.rename(temporaryInstall, destination);
    } catch (error) {
      await NodeFSP.rm(temporaryInstall, { recursive: true, force: true });
      throw error;
    }
    await validateCandidate({ ...options, candidate: destination });
  }

  let phase: DeploymentPhase = "prepared";
  let firstCurrentStart = false;
  try {
    await atomicWriteOwned(
      wrapper,
      renderWrapper(options.nodePath, destination, options),
      0o700,
      "wrapper",
      options.label,
    );
    await atomicWriteOwned(
      plist,
      renderLaunchAgentPlist({
        label: options.label,
        commit: options.commit,
        wrapperPath: wrapper,
        baseDir: options.baseDir,
        port: options.port,
        environment: localEnvironment(),
      }),
      0o600,
      "plist",
      options.label,
    );
    await idle();
    const secondListeners = await inspectListeners(options);
    assertSingleLoopbackListener(secondListeners, pid);
    assertProcessIdentity({
      expectedPid: pid,
      actualPid: pid,
      command: await currentCommand(pid),
      oldEntry: options.oldEntry,
      baseDir: options.baseDir,
      host: "127.0.0.1",
      port: options.port,
    });
    if (!options.nightlyV2) await requireExternalPreStopGuard();
    await requireCapacity(options.baseDir);
    await requireStartupCapacity(options.baseDir);
    await stopOwnedBackend({
      loaded: oldLaunchAgentWasLoaded,
      prepare: async () => {
        if (!options.nightlyV2 && process.env.T3CODE_GUARD_MANIFEST) {
          const checkpoint = NodePath.join(
            NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
            "macos-active-checkpoint.py",
          );
          await requireCommandSuccess(
            "/usr/bin/python3",
            [checkpoint, "--prepare"],
            "active checkpoint preparation",
          );
        }
      },
      onStopping: () => {
        phase = "stopped";
        liveSwitchDeadline = Date.now() + 45_000;
      },
      bootout: () => bootoutAndWait(uid, options.label, "owned LaunchAgent bootout"),
      listeners: () => inspectListeners(options, true),
      identity: {
        expectedPid: pid,
        actualPid: pid,
        command: "",
        oldEntry: options.oldEntry,
        baseDir: options.baseDir,
        host: "127.0.0.1",
        port: options.port,
      },
      command: () => currentCommand(pid),
      guard: async () => {
        if (options.nightlyV2) await idle();
        else await requireExternalPreStopGuard(true);
      },
      stop: () => {
        process.kill(pid, "SIGTERM");
      },
    });
    await waitForListenerRelease(options);
    if (!options.nightlyV2) {
      await backupDatabase(
        NodePath.join(options.baseDir, "userdata/state.sqlite"),
        NodePath.join(runDir, "state.sqlite"),
      );
    }
    firstCurrentStart = !(await optionalLstat(currentDatabase));
    if (options.nightlyV2 && firstCurrentStart) fail("The current SQLite database disappeared.");
    if (!firstCurrentStart) {
      await backupDatabase(currentDatabase, NodePath.join(runDir, "statev2.sqlite"));
      if (options.nightlyV2) await verifyDatabaseBackup(NodePath.join(runDir, "statev2.sqlite"));
    }
    if (options.nightlyV2) {
      const path = NodePath.join(runDir, receiptFile);
      const receipt = {
        schema: 1,
        options,
        environmentId,
        oldLaunchAgentWasLoaded,
        installedEntryDigest: await fileDigest(await candidateEntryPath(destination)),
        oldEntryDigest: await fileDigest(options.oldEntry),
        installedPlistDigest: await fileDigest(plist),
        installedWrapperDigest: await fileDigest(wrapper),
        oldPlistDigest:
          oldPlist === undefined
            ? null
            : await fileDigest(NodePath.join(runDir, "previous-launch-agent.plist")),
        oldWrapperDigest:
          oldWrapper === undefined
            ? null
            : await fileDigest(NodePath.join(runDir, "previous-t3-wrapper")),
      };
      await NodeFSP.writeFile(path, JSON.stringify(receipt), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      console.log(`Rollback receipt ${path}`);
    }
    if (!options.nightlyV2 && process.env.T3CODE_DEPLOY_CODE_ONLY !== "1") {
      await backupConfig(options.baseDir, NodePath.join(runDir, "config"));
    }
    phase = "candidate-start-attempted";
    await requireCommandSuccess(
      "launchctl",
      ["bootstrap", `gui/${uid}`, plist],
      "candidate LaunchAgent bootstrap",
    );
    await waitForHttp(options.port, environmentId, Math.max(1, liveSwitchDeadline - Date.now()));
    liveSwitchDeadline = 0;
    await assertInstalledBackendOwner(options, uid, destination);
    if (options.nightlyV2) {
      const installedListeners = await inspectListeners(options);
      const proof = await nightlyAgent({
        options,
        action: "verify",
        node: options.nodePath,
        entry: await candidateEntryPath(destination),
        environmentId,
        pid: installedListeners[0]!.pid,
      });
      await NodeFSP.writeFile(NodePath.join(runDir, "live-verification.json"), proof, {
        mode: 0o600,
      });
    }
    await signalReleaseHealth();
    if (!options.nightlyV2) {
      await verifyDatabaseBackup(NodePath.join(runDir, "state.sqlite"));
      if (!firstCurrentStart) await verifyDatabaseBackup(NodePath.join(runDir, "statev2.sqlite"));
    }
    await assertInstalledBackendOwner(options, uid, destination);
    console.log(`deployment passed for ${options.commit}; backup: ${runDir}`);
  } catch (error) {
    liveSwitchDeadline = 0;
    await recoverFailedDeployment({
      phase,
      error,
      restore: () => restoreDeploymentFiles(plist, wrapper, oldPlist, oldWrapper),
      listeners: () => inspectListeners(options, true),
      rollback: () =>
        rollbackDeployment({
          options,
          uid,
          plist,
          wrapper,
          oldPlist,
          oldWrapper,
          oldLaunchAgentWasLoaded,
          environmentId,
          ...(options.nightlyV2 && phase === "candidate-start-attempted"
            ? {
                databaseBackup: NodePath.join(runDir, "statev2.sqlite"),
                installedEntry: NodePath.join(destination, "dist/bin.mjs"),
              }
            : {}),
          ...(firstCurrentStart
            ? { firstStartDatabaseAside: NodePath.join(runDir, "failed-first-start-database") }
            : {}),
        }),
    });
  }
  if (!options.nightlyV2) await retirePreviousRollback(options.backupRoot, runDir);
};

export const parseArgs = (argv: ReadonlyArray<string>): BackendDeployOptions => {
  const values = new Map<string, string>();
  let dryRun = true;
  let nightlyV2 = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string | undefined;
    if (arg === undefined) fail("missing command-line argument.");
    const currentArg = arg as string;
    if (currentArg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (currentArg === "--execute") {
      dryRun = false;
      continue;
    }
    if (currentArg === "--nightly-v2") {
      nightlyV2 = true;
      continue;
    }
    if (!currentArg.startsWith("--")) fail(`unknown argument ${currentArg}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`${currentArg} requires a value.`);
    values.set(currentArg.slice(2), value as string);
    index += 1;
  }
  const get = (key: string, fallback?: string): string => {
    const value = values.get(key) ?? fallback;
    if (value === undefined) fail(`--${key} is required.`);
    return value as string;
  };
  const result: BackendDeployOptions = {
    candidate: get("candidate", DEFAULT_CANDIDATE),
    commit: get("commit", ""),
    baseDir: get("base-dir", DEFAULT_BASE_DIR),
    nodePath: get("node", DEFAULT_NODE),
    oldEntry: get("old-entry", DEFAULT_OLD_ENTRY),
    oldNodePath: get("old-node", DEFAULT_NODE),
    backupRoot: get("backup-root"),
    smokeHome: get("smoke-home"),
    port: Number(get("port", String(DEFAULT_PORT))),
    smokePort: Number(get("smoke-port", String(DEFAULT_SMOKE_PORT))),
    label: get("label", DEFAULT_LABEL),
    expectedOldPid: values.has("expected-old-pid") ? Number(get("expected-old-pid")) : undefined,
    dryRun,
    ...(nightlyV2 ? { nightlyV2 } : {}),
  };
  return validateOptions(result);
};

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodeURL.fileURLToPath(import.meta.url) === NodePath.resolve(process.argv[1]);

if (isEntrypoint) {
  void (async () => {
    const args = process.argv.slice(2);
    if (args[0] === "--rollback-nightly") {
      if (args.length !== 2 || args[1] === undefined)
        fail("--rollback-nightly requires the exact receipt path.");
      await rollbackNightly(args[1]!);
      return;
    }
    const options = parseArgs(args);
    if (options.dryRun) {
      await validateCandidate(options);
      runPlan(options);
    } else await deploy(options);
  })().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "deployment guard failed");
    process.exitCode = 1;
  });
}
