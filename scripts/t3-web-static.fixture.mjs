import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import {
  PROXIED_ORIGIN_PRESERVING_PREFIXES,
  PROXIED_PATH_PREFIXES,
  createStaticWebServer,
  getMimeType,
  resolveStaticFile,
  shouldProxyPath,
} from "./t3-web-static.mjs";
import { resolveWebLaunch } from "./t3-supervisor.mjs";

function makeTempDist(t) {
  const outer = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-web-static-"));
  const dist = NodePath.join(outer, "dist");
  const assets = NodePath.join(dist, "assets");
  const viteDir = NodePath.join(dist, ".vite");
  NodeFS.mkdirSync(assets, { recursive: true });
  NodeFS.mkdirSync(viteDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(outer, "secret.txt"), "top-secret");
  NodeFS.writeFileSync(
    NodePath.join(dist, "index.html"),
    "<!doctype html><title>T3</title><div id=root></div>",
  );
  NodeFS.writeFileSync(NodePath.join(assets, "app-AbCd1234.js"), "console.log('app');");
  NodeFS.writeFileSync(NodePath.join(assets, "app-AbCd1234.css"), "body{margin:0}");
  NodeFS.writeFileSync(NodePath.join(assets, "logo.svg"), "<svg></svg>");
  NodeFS.writeFileSync(NodePath.join(assets, "engine.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  NodeFS.writeFileSync(NodePath.join(dist, "manifest.webmanifest"), '{"name":"T3"}');
  NodeFS.writeFileSync(
    NodePath.join(viteDir, "manifest.json"),
    JSON.stringify({
      "src/main.tsx": {
        file: "assets/app-AbCd1234.js",
        css: ["assets/app-AbCd1234.css"],
      },
    }),
  );
  t.after(() => NodeFS.rmSync(outer, { recursive: true, force: true }));
  return { outer, dist, assets };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function rawGet(baseUrl, pathAndQuery, headers = {}) {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const socket = NodeNet.connect(Number(url.port), url.hostname);
    socket.on("error", reject);
    socket.on("connect", () => {
      const hasConnection = Object.keys(headers).some((k) => k.toLowerCase() === "connection");
      const extra = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join("");
      socket.write(
        `GET ${pathAndQuery} HTTP/1.1\r\nHost: ${url.host}\r\n${extra}${hasConnection ? "" : "Connection: close\r\n"}\r\n`,
      );
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("end", () => {
      const split = data.indexOf("\r\n\r\n");
      const head = split === -1 ? data : data.slice(0, split);
      const body = split === -1 ? "" : data.slice(split + 4);
      const status = Number(head.split("\r\n")[0].split(" ")[1]);
      resolve({ status, head, body });
    });
  });
}

NodeTest.test("proxy prefix sets match packages/shared/src/devProxy.ts", () => {
  const source = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../packages/shared/src/devProxy.ts"),
    "utf8",
  );
  for (const prefix of PROXIED_PATH_PREFIXES) {
    NodeAssert.ok(source.includes(`"${prefix}"`), `devProxy.ts should include ${prefix}`);
    NodeAssert.equal(shouldProxyPath(prefix), prefix);
    NodeAssert.equal(shouldProxyPath(`${prefix}/sub`), prefix);
    NodeAssert.equal(shouldProxyPath(`${prefix}extra`), null);
  }
  NodeAssert.deepEqual(
    [...PROXIED_ORIGIN_PRESERVING_PREFIXES].sort(),
    ["/.well-known", "/mcp", "/oauth", "/ws"],
  );
});

NodeTest.test("serves static assets with MIME types, security headers, caching, and 304", async (t) => {
  const { dist } = makeTempDist(t);
  const server = createStaticWebServer({ staticDir: dist });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  const baseUrl = await listen(server);

  const html = await fetch(`${baseUrl}/`);
  NodeAssert.equal(html.status, 200);
  NodeAssert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
  NodeAssert.equal(html.headers.get("cache-control"), "no-cache");
  NodeAssert.equal(html.headers.get("x-frame-options"), "DENY");
  NodeAssert.equal(html.headers.get("content-security-policy"), "frame-ancestors 'none'");
  NodeAssert.equal(html.headers.get("x-content-type-options"), "nosniff");
  NodeAssert.match(await html.text(), /<title>T3<\/title>/);

  const js = await fetch(`${baseUrl}/assets/app-AbCd1234.js`);
  NodeAssert.equal(js.status, 200);
  NodeAssert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
  NodeAssert.equal(js.headers.get("cache-control"), "public, max-age=31536000, immutable");
  const etag = js.headers.get("etag");
  NodeAssert.ok(etag);
  NodeAssert.equal(await js.text(), "console.log('app');");

  const notModified = await fetch(`${baseUrl}/assets/app-AbCd1234.js`, {
    headers: { "If-None-Match": etag },
  });
  NodeAssert.equal(notModified.status, 304);

  const svg = await fetch(`${baseUrl}/assets/logo.svg`);
  NodeAssert.equal(svg.headers.get("content-type"), "image/svg+xml");
  NodeAssert.equal(svg.headers.get("cache-control"), "no-cache");

  const wasm = await fetch(`${baseUrl}/assets/engine.wasm`);
  NodeAssert.equal(wasm.headers.get("content-type"), "application/wasm");

  const manifest = await fetch(`${baseUrl}/manifest.webmanifest`);
  NodeAssert.equal(manifest.headers.get("content-type"), "application/manifest+json; charset=utf-8");

  const headRes = await fetch(`${baseUrl}/assets/app-AbCd1234.css`, { method: "HEAD" });
  NodeAssert.equal(headRes.status, 200);
  NodeAssert.equal(headRes.headers.get("content-type"), "text/css; charset=utf-8");
  NodeAssert.equal(await headRes.text(), "");

  const methodNotAllowed = await fetch(`${baseUrl}/`, { method: "POST" });
  NodeAssert.equal(methodNotAllowed.status, 405);
  NodeAssert.equal(methodNotAllowed.headers.get("allow"), "GET, HEAD");

  NodeAssert.equal(getMimeType("font.woff2"), "font/woff2");
  NodeAssert.equal(getMimeType("icon.png"), "image/png");
  NodeAssert.equal(getMimeType("unknown.binxyz"), "application/octet-stream");
});

NodeTest.test("SPA fallback serves index.html for /usage-resets and dot-routes while 404ing missing assets", async (t) => {
  const { dist } = makeTempDist(t);
  const server = createStaticWebServer({ staticDir: dist });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  const baseUrl = await listen(server);

  for (const route of ["/usage-resets", "/threads/abc-123", "/settings/appearance"]) {
    const res = await fetch(`${baseUrl}${route}`, { headers: { Accept: "*/*" } });
    NodeAssert.equal(res.status, 200, route);
    NodeAssert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    NodeAssert.match(await res.text(), /<div id=root><\/div>/);
  }

  const dotRouteHtml = await fetch(`${baseUrl}/users/jane.doe`, {
    headers: { Accept: "text/html,application/xhtml+xml" },
  });
  NodeAssert.equal(dotRouteHtml.status, 200);
  NodeAssert.match(await dotRouteHtml.text(), /<div id=root><\/div>/);

  const missingAsset = await fetch(`${baseUrl}/assets/missing-chunk.js`, {
    headers: { Accept: "*/*" },
  });
  NodeAssert.equal(missingAsset.status, 404);

  const missingAssetWithHtmlAccept = await fetch(`${baseUrl}/assets/missing-chunk.js`, {
    headers: { Accept: "text/html" },
  });
  NodeAssert.equal(missingAssetWithHtmlAccept.status, 404);
});

NodeTest.test("blocks path traversal, null bytes, malformed encoding, and escaping symlinks", async (t) => {
  const { outer, dist } = makeTempDist(t);
  const server = createStaticWebServer({ staticDir: dist });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  const baseUrl = await listen(server);

  for (const payload of [
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/assets/../../secret.txt",
    "/..\\secret.txt",
    "/%2e%2e%5csecret.txt",
    "/index.html%00.js",
    "/%E0%A4%A",
  ]) {
    const res = await rawGet(baseUrl, payload);
    NodeAssert.equal(res.status, 400, `expected 400 for ${payload}, got ${res.status}`);
    NodeAssert.ok(!res.body.includes("top-secret"));
  }

  const linkPath = NodePath.join(dist, "escape.txt");
  let symlinkCreated = false;
  try {
    NodeFS.symlinkSync(NodePath.join(outer, "secret.txt"), linkPath, "file");
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may deny file symlink creation.
  }
  if (symlinkCreated) {
    const result = resolveStaticFile(dist, "/escape.txt");
    NodeAssert.equal(result.status, 403);
    const res = await fetch(`${baseUrl}/escape.txt`);
    NodeAssert.equal(res.status, 403);
    NodeAssert.ok(!(await res.text()).includes("top-secret"));
  }
});

NodeTest.test("proxies HTTP routes with exact Host semantics and WebSocket upgrades on /ws", async (t) => {
  const { dist } = makeTempDist(t);
  const seen = [];
  const backend = NodeHTTP.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, host: req.headers.host });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          url: req.url,
          method: req.method,
          host: req.headers.host,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
  });
  const backendUpgraded = new Set();
  backend.on("upgrade", (req, socket) => {
    backendUpgraded.add(socket);
    socket.on("close", () => backendUpgraded.delete(socket));
    socket.on("error", () => {});
    if (req.url === "/ws/denied") {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndenied");
      return;
    }
    const acceptKey = NodeCrypto.createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0C85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey}\r\nX-Seen-Host: ${req.headers.host}\r\nX-Seen-Origin: ${req.headers.origin ?? ""}\r\n\r\n`,
    );
    socket.on("data", (chunk) => socket.write(chunk));
  });
  t.after(
    () =>
      new Promise((resolve) => {
        backend.close(resolve);
        for (const sock of backendUpgraded) sock.destroy();
        backend.closeAllConnections?.();
      }),
  );
  const backendUrl = await listen(backend);
  const backendHost = new URL(backendUrl).host;

  const proxy = createStaticWebServer({ staticDir: dist, proxyTarget: backendUrl });
  t.after(() => new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections?.(); }));
  const proxyUrl = await listen(proxy);
  const proxyHost = new URL(proxyUrl).host;

  // /api uses changeOrigin: true -> Host rewritten to backend.
  const apiRes = await fetch(`${proxyUrl}/api/health?x=1`, {
    method: "POST",
    body: JSON.stringify({ ping: true }),
    headers: { "Content-Type": "application/json" },
  });
  NodeAssert.equal(apiRes.status, 200);
  const apiJson = await apiRes.json();
  NodeAssert.equal(apiJson.url, "/api/health?x=1");
  NodeAssert.equal(apiJson.method, "POST");
  NodeAssert.equal(apiJson.host, backendHost);
  NodeAssert.equal(apiJson.body, '{"ping":true}');

  // /oauth, /.well-known, and /mcp preserve the client Host header.
  for (const path of ["/oauth/metadata", "/.well-known/oauth-authorization-server", "/mcp/v1"]) {
    const res = await fetch(`${proxyUrl}${path}`);
    NodeAssert.equal(res.status, 200, path);
    const json = await res.json();
    NodeAssert.equal(json.host, proxyHost, `${path} must preserve Host`);
  }

  // /ws upgrade preserves Host + Origin and tunnels bytes bidirectionally.
  const wsResult = await new Promise((resolve, reject) => {
    const url = new URL(proxyUrl);
    const socket = NodeNet.connect(Number(url.port), url.hostname);
    socket.on("error", reject);
    socket.on("connect", () => {
      socket.write(
        `GET /ws?token=abc HTTP/1.1\r\nHost: ${url.host}\r\nOrigin: http://${url.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      );
    });
    let buffer = "";
    let echoed = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!echoed && buffer.includes("\r\n\r\n")) {
        echoed = true;
        socket.write("hello-tunnel");
      }
      if (buffer.includes("hello-tunnel")) {
        socket.destroy();
        resolve(buffer);
      }
    });
  });
  NodeAssert.match(wsResult, /^HTTP\/1\.1 101 Switching Protocols/);
  NodeAssert.ok(wsResult.includes(`X-Seen-Host: ${proxyHost}`));
  NodeAssert.ok(wsResult.includes(`X-Seen-Origin: http://${proxyHost}`));
  NodeAssert.ok(wsResult.endsWith("hello-tunnel"));

  // Non-101 upgrade rejections are forwarded intact.
  const denied = await rawGet(proxyUrl, "/ws/denied", {
    Upgrade: "websocket",
    Connection: "Upgrade",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  });
  NodeAssert.equal(denied.status, 401);
  NodeAssert.equal(denied.body, "denied");
});

NodeTest.test("resolveWebLaunch prefers built static bundle and honors dev opt-in", () => {
  const releaseRoot = NodePath.resolve("A:/synthetic-release");
  const scriptDir = NodePath.resolve("A:/synthetic-control");

  const prod = resolveWebLaunch({
    releaseRoot,
    scriptDir,
    env: {},
    config: {},
    fsExists: () => true,
  });
  NodeAssert.equal(prod.mode, "static");
  NodeAssert.equal(prod.args[0], NodePath.join(scriptDir, "t3-web-static.mjs"));
  NodeAssert.ok(prod.args.includes(NodePath.join(releaseRoot, "apps/web/dist")));
  NodeAssert.ok(prod.args.includes("6803"));
  NodeAssert.ok(prod.args.includes("http://127.0.0.1:3774"));

  const envDev = resolveWebLaunch({
    releaseRoot,
    scriptDir,
    env: { T3_WEB_DEV: "1" },
    config: {},
    fsExists: () => true,
  });
  NodeAssert.equal(envDev.mode, "dev");
  NodeAssert.equal(envDev.args[1], "dev");
  NodeAssert.equal(envDev.env.T3CODE_SINGLE_ORIGIN_DEV, "1");

  const configDev = resolveWebLaunch({
    releaseRoot,
    scriptDir,
    env: {},
    config: { webDev: true },
    fsExists: () => true,
  });
  NodeAssert.equal(configDev.mode, "dev");

  const missingDist = resolveWebLaunch({
    releaseRoot,
    scriptDir,
    env: {},
    config: {},
    fsExists: () => false,
  });
  NodeAssert.equal(missingDist.mode, "dev");
});

NodeTest.test("t3-web-static CLI serves built dist on an ephemeral port", async (t) => {
  const { dist } = makeTempDist(t);
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      NodePath.join(import.meta.dirname, "t3-web-static.mjs"),
      "--root",
      dist,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = NodeEvents.once(child, "exit");
      child.kill();
      await exited;
    }
  });
  let output = "";
  const url = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if (match) resolve(match[0]);
    });
  });
  const res = await fetch(`${url}/usage-resets`);
  NodeAssert.equal(res.status, 200);
  NodeAssert.match(await res.text(), /<title>T3<\/title>/);
});
