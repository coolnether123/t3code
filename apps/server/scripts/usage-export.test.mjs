import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";
import { expect, it } from "vite-plus/test";

const exporter = NodeURL.fileURLToPath(new URL("./usage-export.mjs", import.meta.url));
const record = { type: "session_meta", timestamp: "2026-12-03", payload: { id: "test" } };

async function runExport(t, fixture, input, filename = "rollout.jsonl") {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-usage-export-"));
  t.onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const home = NodePath.join(root, "codex");
  const sessions = NodePath.join(home, "sessions");
  const out = NodePath.join(root, "out");
  await NodeFSP.mkdir(sessions, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(sessions, filename), input);
  const program = `
    import fs from "node:fs";
    import fsp from "node:fs/promises";
    import { once } from "node:events";
    import { syncBuiltinESMExports } from "node:module";
    import { Readable } from "node:stream";
    import { pathToFileURL } from "node:url";
    ${fixture}
    syncBuiltinESMExports();
    await import(pathToFileURL(process.argv[1]).href);
  `;
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      program,
      "--",
      exporter,
      "--out",
      out,
      `codex=account=${home}`,
    ],
    { encoding: "utf8", timeout: 5000, windowsHide: true },
  );
  expect(result.error).toBeUndefined();
  return { ...result, output: NodePath.join(out, "account", "sessions", "rollout.jsonl") };
}

it("exports a tiny transcript even if it can reach EOF before the output opens", async (t) => {
  const result = await runExport(
    t,
    `
    let closed;
    const createReadStream = fs.createReadStream;
    const open = fsp.open;
    fs.createReadStream = (...args) => {
      const stream = createReadStream(...args);
      closed = once(stream, "close");
      return stream;
    };
    fsp.open = async (...args) => {
      await closed;
      return open(...args);
    };
    `,
    JSON.stringify(record),
  );
  expect(result.status, result.stderr).toBe(0);
  expect(await NodeFSP.readFile(result.output, "utf8")).toBe(JSON.stringify(record) + "\n");
});

it("exits with the file name when an input closes without EOF", async (t) => {
  const result = await runExport(
    t,
    `
    fs.createReadStream = () => new Readable({
      read() { this.destroy(); }
    });
    `,
    JSON.stringify(record),
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("rollout.jsonl");
  expect(result.stderr).toContain("Premature close");
  await expect(NodeFSP.stat(result.output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("exits with the file name when decompression fails", async (t) => {
  const result = await runExport(t, "", "invalid zstd stream", "rollout.jsonl.zst");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("rollout.jsonl.zst");
  await expect(NodeFSP.stat(result.output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("exports a compressed transcript with CRLF and an unterminated final line", async (t) => {
  const line = JSON.stringify(record);
  const result = await runExport(
    t,
    "",
    NodeZlib.zstdCompressSync(line + "\r\n" + line),
    "rollout.jsonl.zst",
  );
  expect(result.status, result.stderr).toBe(0);
  expect(await NodeFSP.readFile(result.output, "utf8")).toBe(line + "\n" + line + "\n");
});
