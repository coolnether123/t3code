#!/usr/bin/env node
// Runs a command with tool directories prepended to PATH and extra environment variables. The Otis
// build queue accepts only a short allowlist of environment overrides, so queued T3 jobs carry
// their toolchain and settings as arguments instead:
//   node t3-tool-path.mjs [--path <dir;dir>] [--env NAME=VALUE]... -- <executable> [args...]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function toolEnvironment(base, { path = [], env = {} } = {}) {
  const result = {};
  const paths = [...path];
  for (const [name, value] of Object.entries(base)) {
    if (name.toUpperCase() === "PATH") paths.push(value);
    else result[name] = value;
  }
  // cmd.exe stops resolving commands once PATH grows past its limit (the Otis job runner's PATH
  // has hundreds of repeated entries), so keep each existing directory once, in order.
  const seen = new Set();
  result.PATH = paths
    .flatMap((value) => (value ?? "").split(NodePath.delimiter))
    .filter((dir) => {
      if (!dir.trim()) return false;
      const key = NodePath.resolve(dir)
        .toLowerCase()
        .replace(/[\\/]+$/, "");
      if (seen.has(key)) return false;
      seen.add(key);
      return NodeFS.existsSync(dir);
    })
    .join(NodePath.delimiter);
  // Package-manager .CMD shims call bare `node`; cmd.exe needs PATHEXT to find node.exe.
  if (process.platform === "win32") {
    const name = Object.keys(result).find((key) => key.toUpperCase() === "PATHEXT");
    if (!name || !result[name]) {
      if (name) delete result[name];
      result.PATHEXT = ".COM;.EXE;.BAT;.CMD";
    }
  }
  for (const [name, value] of Object.entries(env)) {
    for (const key of Object.keys(result))
      if (key.toUpperCase() === name.toUpperCase()) delete result[key];
    result[name] = value;
  }
  return result;
}

// Argument list for queueing `executable args` through this wrapper.
export function toolPathArgs(script, { path = [], env = {} }, executable, args) {
  return [
    script,
    ...(path.length ? ["--path", path.join(NodePath.delimiter)] : []),
    ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    "--",
    executable,
    ...args,
  ];
}

// Inverse of toolPathArgs for code that inspects queued job definitions.
export function unwrapToolJob(job) {
  if (!job.args?.[0]?.endsWith("t3-tool-path.mjs")) return job;
  const { options, executable, args } = parse(job.args.slice(1));
  return {
    ...job,
    command: executable,
    args,
    environment: { ...job.environment, ...options.env },
    toolPath: options.path,
  };
}

function parse(argv) {
  const options = { path: [], env: {} };
  let i = 0;
  for (; i < argv.length && argv[i] !== "--"; i += 2) {
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${argv[i]} needs a value`);
    if (argv[i] === "--path") options.path.push(value);
    else if (argv[i] === "--env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
      const at = value.indexOf("=");
      options.env[value.slice(0, at)] = value.slice(at + 1);
    } else throw new Error(`Unknown option ${argv[i]}`);
  }
  const [executable, ...args] = argv.slice(i + 1);
  if (!executable) throw new Error("Missing executable after --");
  return { options, executable, args };
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(import.meta.filename)
) {
  let parsed;
  try {
    parsed = parse(process.argv.slice(2));
  } catch (error) {
    console.error(`t3-tool-path: ${error.message}`);
    console.error(
      "usage: t3-tool-path.mjs [--path <dirs>] [--env NAME=VALUE]... -- <executable> [args...]",
    );
    process.exit(2);
  }
  const result = NodeChildProcess.spawnSync(parsed.executable, parsed.args, {
    stdio: "inherit",
    env: toolEnvironment(process.env, parsed.options),
    windowsHide: true,
  });
  if (result.error) {
    console.error(String(result.error));
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
