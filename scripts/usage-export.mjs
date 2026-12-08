#!/usr/bin/env node
// Exports Codex and Claude sessions as token-only JSONL for a T3 server on another machine.
// The export includes usage counters and allowlisted session metadata.
// Usage: node usage-export.mjs --out <dir> [--days 70]
// codex=<folder>=<Codex home> claude=<folder>=<Claude projects folder>
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

const PROJECTION_VERSION = 2;
const TOKEN_FIELDS = {
  input_tokens: true,
  cached_input_tokens: true,
  cache_read_input_tokens: true,
  cache_creation_input_tokens: true,
  cache_write_input_tokens: true,
  output_tokens: true,
  reasoning_output_tokens: true,
  total_tokens: true,
  cache_creation: { ephemeral_5m_input_tokens: true, ephemeral_1h_input_tokens: true },
};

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
    info: { last_token_usage: TOKEN_FIELDS, total_token_usage: TOKEN_FIELDS, service_tier: true },
    usage: TOKEN_FIELDS,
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
  message: { id: true, model: true, usage: TOKEN_FIELDS },
};

function select(value, fields) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out = {};
  for (const [key, rule] of Object.entries(fields)) {
    if (!(key in value)) continue;
    if (rule === true) out[key] = value[key];
    else {
      const nested = select(value[key], rule);
      if (nested !== undefined) out[key] = nested;
    }
  }
  return out;
}

function identifier(...values) {
  return (
    values.find(
      (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:+/-]{0,127}$/.test(value),
    ) ?? "unknown"
  );
}

function makeProjection(provider, bySession = {}) {
  let sessionId = "unknown";
  let nativeSession = {};
  let nativeTurn = {};
  return (line) => {
    if (!line.includes('"type"')) return null;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return null;
    }
    const codex = provider === "codex";
    const payload = codex ? row?.payload : row;
    if (
      !payload ||
      (codex
        ? !CODEX_LINE_TYPES.has(row.type) && !CODEX_EVENT_TYPES.has(payload.type)
        : row.type !== "assistant" || typeof row.message?.usage !== "object")
    )
      return null;
    const ownSessionId = identifier(
      codex ? (row.type === "session_meta" ? payload.id : payload.session_id) : row.sessionId,
    );
    if (ownSessionId !== "unknown" && ownSessionId !== sessionId) {
      sessionId = ownSessionId;
      nativeSession = {};
      nativeTurn = {};
    }
    if (row.type === "session_meta") nativeSession = payload;
    if (row.type === "turn_context") nativeTurn = payload;
    const metadata = Object.hasOwn(bySession, sessionId) ? bySession[sessionId] : undefined;
    const projected = select(row, codex ? CODEX_FIELDS : CLAUDE_FIELDS);
    projected.provenance = {
      sessionId,
      launcher: identifier(
        metadata?.launcher,
        payload.launcher,
        nativeSession.launcher,
        nativeSession.originator,
        nativeSession.source,
      ),
      taskId: identifier(
        metadata?.taskId,
        payload.taskId,
        payload.task_id,
        nativeSession.taskId,
        nativeSession.task_id,
      ),
      modelSettings: {
        model: identifier(
          metadata?.model,
          payload.model,
          row.message?.model,
          nativeTurn.model,
          nativeSession.model,
        ),
        effort: identifier(
          metadata?.effort,
          payload.effort,
          payload.reasoning_effort,
          nativeTurn.effort,
          nativeTurn.reasoning_effort,
          nativeSession.reasoning_effort,
        ),
        serviceTier: identifier(
          metadata?.serviceTier,
          payload.service_tier,
          payload.serviceTier,
          payload.thread_settings?.service_tier,
          nativeTurn.service_tier,
          nativeTurn.serviceTier,
          nativeTurn.thread_settings?.service_tier,
          nativeSession.service_tier,
        ),
      },
    };
    return JSON.stringify(projected);
  };
}

export function projectText(provider, text, bySession) {
  const project = makeProjection(provider, bySession);
  const lines = text
    .split("\n")
    .map(project)
    .filter((line) => line !== null);
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
}

/** Streams one transcript, so rollouts larger than a JavaScript string still export. */
async function projectFile(provider, file, destination, bySession) {
  const project = makeProjection(provider, bySession);
  const output = await NodeFSP.open(destination, "w");
  let kept = 0;
  try {
    const decompress = file.endsWith(".zst") ? NodeZlib.createZstdDecompress() : null;
    const input = NodeFS.createReadStream(file);
    (decompress ?? input).setEncoding("utf8");

    async function writeLine(line) {
      const projected = project(line);
      if (projected === null) return;
      await output.write(projected + "\n");
      kept += 1;
    }

    // Pipeline reports a close without EOF and tears down both streams on error.
    await NodeStreamPromises.pipeline(
      input,
      ...(decompress ? [decompress] : []),
      async (chunks) => {
        let pending = "";
        for await (const chunk of chunks) {
          const lines = (pending + chunk).split(/\r\n|\r|\n/);
          pending = lines.pop();
          for (const line of lines) await writeLine(line);
        }
        if (pending.length > 0) await writeLine(pending);
      },
    );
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
  const provenanceText = await NodeFSP.readFile(
    NodePath.join(dir, ".usage-provenance.json"),
    "utf8",
  ).catch((error) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const bySession = JSON.parse(provenanceText);
  if (bySession === null || typeof bySession !== "object" || Array.isArray(bySession))
    throw new Error("Expected usage provenance keyed by native session ID.");
  const provenanceRevision = hashName(provenanceText);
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
      const signature = [PROJECTION_VERSION, stat.size, stat.mtimeMs, provenanceRevision].join(":");
      manifest[relative] = signature;
      if (previous[relative] === signature) continue;
      const destination = NodePath.join(target, relative);
      const temporary = `${destination}.tmp`;
      try {
        await NodeFSP.mkdir(NodePath.dirname(destination), { recursive: true });
        const kept = await projectFile(provider, file, temporary, bySession);
        await NodeFSP.rename(temporary, destination);
        counts.lines += kept;
        counts.written += 1;
      } catch (error) {
        await NodeFSP.rm(temporary, { force: true }).catch(() => {});
        counts.failed += 1;
        if (counts.failures.length < 5) {
          const label = file.endsWith(".zst") ? `${relative}.zst` : relative;
          counts.failures.push(`${label}: ${error?.message ?? String(error)}`);
        }
        if (previous[relative] === undefined) delete manifest[relative];
        else manifest[relative] = previous[relative];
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
    const summary = await exportSource(source, out, cutoffMs);
    console.error(JSON.stringify(summary));
    if (summary.failed > 0) process.exitCode = 1;
  }
}
