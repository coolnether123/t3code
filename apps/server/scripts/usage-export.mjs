#!/usr/bin/env node
// Exports Codex and Claude sessions as token-only JSONL for a T3 server on another machine.
// Only fields the usage parsers read leave this machine. See "Count other machines and
// accounts" in docs/user/usage.md. Usage: node usage-export.mjs --out <dir> [--days 70]
// codex=<folder>=<Codex home> claude=<folder>=<Claude projects folder>
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeZlib from "node:zlib";

const CODEX_FIELDS = {
  type: true,
  timestamp: true,
  payload: {
    type: true,
    id: true,
    session_id: true,
    model_provider: true,
    turn_id: true,
    response_id: true,
    model: true,
    service_tier: true,
    serviceTier: true,
    thread_settings: { service_tier: true },
    forked_from_id: true,
    source: { subagent: { thread_spawn: { parent_thread_id: true } } },
    info: { last_token_usage: true, total_token_usage: true, service_tier: true },
    usage: true,
  },
};
const CODEX_LINE_TYPES = new Set(["session_meta", "turn_context", "token_usage_record"]);
const CODEX_EVENT_TYPES = new Set(["token_count", "thread_settings_applied"]);

const CLAUDE_FIELDS = {
  type: true,
  timestamp: true,
  requestId: true,
  sessionId: true,
  costUSD: true,
  message: { id: true, model: true, usage: true },
};

function select(value, fields) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out = {};
  for (const [key, rule] of Object.entries(fields)) {
    if (!(key in value)) continue;
    if (rule === true) out[key] = value[key];
    else if (typeof value[key] === "string") out[key] = value[key];
    else {
      const nested = select(value[key], rule);
      if (nested !== undefined) out[key] = nested;
    }
  }
  return out;
}

/** Returns the exported line, or null when the line carries nothing T3 reads. */
function projectLine(provider, line) {
  if (provider === "codex") {
    if (!line.includes('"type"')) return null;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    const keep = CODEX_LINE_TYPES.has(parsed?.type) || CODEX_EVENT_TYPES.has(parsed?.payload?.type);
    return keep ? JSON.stringify(select(parsed, CODEX_FIELDS)) : null;
  }
  if (!line.includes('"usage"')) return null;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed?.type !== "assistant" || typeof parsed?.message?.usage !== "object") return null;
  return JSON.stringify(select(parsed, CLAUDE_FIELDS));
}

export function projectText(provider, text) {
  const lines = [];
  for (const line of text.split("\n")) {
    const projected = line.trim() === "" ? null : projectLine(provider, line);
    if (projected !== null) lines.push(projected);
  }
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
}

/** Streams one transcript, so rollouts larger than a JavaScript string still export. */
async function projectFile(provider, file, destination) {
  const input = NodeFS.createReadStream(file);
  const lines = NodeReadline.createInterface({
    input: file.endsWith(".zst") ? input.pipe(NodeZlib.createZstdDecompress()) : input,
    crlfDelay: Infinity,
  });
  const output = await NodeFSP.open(destination, "w");
  let kept = 0;
  try {
    for await (const line of lines) {
      const projected = line.trim() === "" ? null : projectLine(provider, line);
      if (projected === null) continue;
      await output.write(projected + "\n");
      kept += 1;
    }
  } finally {
    await output.close();
  }
  return kept;
}

async function* walk(dir) {
  let entries;
  try {
    entries = await NodeFSP.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && /\.jsonl(\.zst)?$/.test(entry.name)) yield full;
  }
}

// Claude folder names spell out project paths; a short hash keeps them apart without naming them.
const hashName = (name) => NodeCrypto.createHash("sha256").update(name).digest("hex").slice(0, 12);

function outputPath(provider, root, file) {
  const relative = NodePath.relative(root, file).replace(/\.zst$/, "");
  if (provider === "codex") return relative;
  const parts = relative.split(NodePath.sep);
  return [...parts.slice(0, -1).map(hashName), parts.at(-1)].join(NodePath.sep);
}

async function exportSource({ provider, folder, dir }, out, cutoffMs) {
  const target = NodePath.join(out, folder);
  const manifestPath = NodePath.join(target, ".manifest.json");
  const previous = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8").catch(() => "{}"));
  const manifest = {};
  const roots =
    provider === "codex"
      ? [NodePath.join(dir, "sessions"), NodePath.join(dir, "archived_sessions")].map((root) => ({
          root,
          prefix: NodePath.basename(root),
        }))
      : [{ root: dir, prefix: "" }];
  const counts = { files: 0, written: 0, lines: 0, failed: 0, failures: [] };
  for (const { root, prefix } of roots) {
    for await (const file of walk(root)) {
      const stat = await NodeFSP.stat(file).catch(() => null);
      if (stat === null || stat.mtimeMs < cutoffMs) continue;
      counts.files += 1;
      const relative = NodePath.join(prefix, outputPath(provider, root, file));
      const signature = `${stat.size}:${stat.mtimeMs}`;
      manifest[relative] = signature;
      if (previous[relative] === signature) continue;
      try {
        const destination = NodePath.join(target, relative);
        await NodeFSP.mkdir(NodePath.dirname(destination), { recursive: true });
        counts.lines += await projectFile(provider, file, `${destination}.tmp`);
        await NodeFSP.rename(`${destination}.tmp`, destination);
        counts.written += 1;
      } catch (error) {
        counts.failed += 1;
        if (counts.failures.length < 5)
          counts.failures.push(`${relative}: ${error?.code ?? error?.message}`);
        delete manifest[relative];
      }
    }
  }
  // Mirror moves and deletions so a rollout moved to the archive is not kept twice.
  for (const relative of Object.keys(previous)) {
    if (!(relative in manifest)) await NodeFSP.rm(NodePath.join(target, relative), { force: true });
  }
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(manifestPath, JSON.stringify(manifest));
  return { provider, folder, ...counts };
}

function parseArgs(argv) {
  const expand = (value) =>
    value.startsWith("~/") ? NodePath.join(NodeOS.homedir(), value.slice(2)) : value;
  let out = null;
  let days = 70;
  const sources = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") out = expand(argv[++index] ?? "");
    else if (arg === "--days") days = Number(argv[++index]);
    else {
      const [provider, folder, ...rest] = arg.split("=");
      if (
        !["codex", "claude"].includes(provider) ||
        !/^[\w.-]+$/.test(folder ?? "") ||
        !rest.length
      )
        throw new Error(
          `Bad source '${arg}'; use codex=<folder>=<path> or claude=<folder>=<path>.`,
        );
      sources.push({ provider, folder, dir: expand(rest.join("=")) });
    }
  }
  if (!out || !Number.isFinite(days) || sources.length === 0) {
    throw new Error("Usage: usage-export.mjs --out <dir> [--days N] provider=folder=path ...");
  }
  return { out, cutoffMs: Date.now() - days * 86_400_000, sources };
}

if (process.argv.includes("--out")) {
  const { out, cutoffMs, sources } = parseArgs(process.argv.slice(2));
  for (const source of sources) {
    console.error(JSON.stringify(await exportSource(source, out, cutoffMs)));
  }
}
