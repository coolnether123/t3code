import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeHTTPS from "node:https";
import * as NodePath from "node:path";

// Mirrors packages/shared/src/devProxy.ts so the standalone Node server needs no workspace build.
export const PROXIED_PATH_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp"];
export const PROXIED_ORIGIN_PRESERVING_PREFIXES = new Set([
  "/oauth",
  "/.well-known",
  "/mcp",
  "/ws",
]);

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".cjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".eot", "application/vnd.ms-fontobject"],
  [".wasm", "application/wasm"],
  [".xml", "application/xml; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".pdf", "application/pdf"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
]);

const SPA_FRAME_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

const IMMUTABLE_ASSET_PATTERN = /^assets\/.+-[\w-]{8}\.[^/]+$/;

export function shouldProxyPath(pathname) {
  for (const prefix of PROXIED_PATH_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return prefix;
  }
  return null;
}

export function getMimeType(filePath) {
  return MIME_TYPES.get(NodePath.extname(filePath).toLowerCase()) ?? "application/octet-stream";
}

export function isWithinRoot(root, candidate) {
  const resolvedRoot = NodePath.resolve(root);
  const resolvedCandidate = NodePath.resolve(candidate);
  const normalizedRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normalizedCandidate =
    process.platform === "win32" ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  if (normalizedCandidate === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(NodePath.sep)
    ? normalizedRoot
    : `${normalizedRoot}${NodePath.sep}`;
  return normalizedCandidate.startsWith(prefix);
}

function loadImmutableBuildAssets(staticRoot) {
  const manifestPath = NodePath.join(staticRoot, ".vite", "manifest.json");
  try {
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
    const assets = new Set();
    for (const entry of Object.values(manifest)) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.file === "string") assets.add(entry.file);
      if (Array.isArray(entry.css)) {
        for (const css of entry.css) {
          if (typeof css === "string") assets.add(css);
        }
      }
      if (Array.isArray(entry.assets)) {
        for (const asset of entry.assets) {
          if (typeof asset === "string") assets.add(asset);
        }
      }
    }
    return assets;
  } catch {
    return new Set();
  }
}

function tryOpenRealFile(realRoot, candidatePath) {
  let stat;
  try {
    stat = NodeFS.statSync(candidatePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  let realPath;
  try {
    realPath = NodeFS.realpathSync(candidatePath);
  } catch {
    return null;
  }
  if (!isWithinRoot(realRoot, realPath)) return { status: 403 };
  return {
    status: 200,
    filePath: realPath,
    stat,
    relativePath: NodePath.relative(realRoot, realPath).replaceAll("\\", "/"),
  };
}

export function resolveStaticFile(staticRoot, rawPathname, acceptHeader = "") {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { status: 400 };
  }
  if (decoded.includes("\0")) return { status: 400 };

  const requestPath = decoded === "/" ? "/index.html" : decoded;
  const rawRelative = requestPath.replace(/^[/\\]+/, "");
  if (rawRelative.split(/[/\\]/).includes("..") || /^[a-zA-Z]:/.test(rawRelative)) {
    return { status: 400 };
  }
  const normalizedRelative = NodePath.normalize(rawRelative).replace(/^[/\\]+/, "");
  if (normalizedRelative.length === 0 || normalizedRelative.startsWith("..")) {
    return { status: 400 };
  }

  const resolvedRoot = NodePath.resolve(staticRoot);
  const candidatePath = NodePath.resolve(resolvedRoot, normalizedRelative);
  if (!isWithinRoot(resolvedRoot, candidatePath)) return { status: 400 };

  let realRoot;
  try {
    realRoot = NodeFS.realpathSync(resolvedRoot);
  } catch {
    return { status: 404 };
  }

  // Symlink escape must be checked even when the link targets a directory.
  try {
    const candidateReal = NodeFS.realpathSync(candidatePath);
    if (!isWithinRoot(realRoot, candidateReal)) return { status: 403 };
  } catch {
    // Missing targets fall through to SPA fallback handling below.
  }

  const direct = tryOpenRealFile(realRoot, candidatePath);
  if (direct) return direct;

  const dirIndex = tryOpenRealFile(realRoot, NodePath.join(candidatePath, "index.html"));
  if (dirIndex) return dirIndex;

  const posixRelative = normalizedRelative.replaceAll("\\", "/");
  const shouldFallback =
    !NodePath.extname(normalizedRelative) ||
    (acceptHeader.includes("text/html") && !posixRelative.startsWith("assets/"));
  if (!shouldFallback) return { status: 404 };

  const fallback = tryOpenRealFile(realRoot, NodePath.join(resolvedRoot, "index.html"));
  return fallback ?? { status: 404 };
}

function buildProxyHeaders(reqHeaders, targetUrl, prefix) {
  const headers = { ...reqHeaders };
  if (!PROXIED_ORIGIN_PRESERVING_PREFIXES.has(prefix)) {
    headers.host = targetUrl.host;
  }
  return headers;
}

function formatRawHeaders(rawHeaders) {
  let out = "";
  for (let i = 0; i < rawHeaders.length; i += 2) {
    out += `${rawHeaders[i]}: ${rawHeaders[i + 1]}\r\n`;
  }
  return out;
}

function writeTextResponse(res, status, message, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from(message, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function isNotModified(reqHeaders, etag, lastModified) {
  const ifNoneMatch = reqHeaders["if-none-match"];
  if (typeof ifNoneMatch === "string") {
    return ifNoneMatch.split(",").some((value) => {
      const candidate = value.trim();
      return (
        candidate === "*" ||
        (etag !== undefined && candidate.replace(/^W\//i, "") === etag.slice(2))
      );
    });
  }
  const ifModifiedSince = reqHeaders["if-modified-since"];
  if (typeof ifModifiedSince === "string" && lastModified !== undefined) {
    return Date.parse(lastModified) <= Date.parse(ifModifiedSince);
  }
  return false;
}

function proxyHttpRequest(req, res, targetUrl, prefix) {
  const transport = targetUrl.protocol === "https:" ? NodeHTTPS : NodeHTTP;
  const proxyReq = transport.request(
    {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: req.url,
      headers: buildProxyHeaders(req.headers, targetUrl, prefix),
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on("error", () => writeTextResponse(res, 502, "Bad Gateway"));
  req.on("error", () => {
    if (!proxyReq.destroyed) proxyReq.destroy();
  });
  res.on("close", () => {
    if (!proxyReq.destroyed && !res.writableEnded) proxyReq.destroy();
  });
  req.pipe(proxyReq);
}

function proxyUpgradeRequest(req, clientSocket, head, targetUrl, prefix) {
  clientSocket.on("error", () => {});
  const transport = targetUrl.protocol === "https:" ? NodeHTTPS : NodeHTTP;
  const proxyReq = transport.request({
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
    method: req.method,
    path: req.url,
    headers: buildProxyHeaders(req.headers, targetUrl, prefix),
  });
  proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
    proxySocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => proxySocket.destroy());
    clientSocket.on("close", () => {
      if (!proxySocket.destroyed) proxySocket.destroy();
    });
    proxySocket.on("close", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    const statusLine = `HTTP/${proxyRes.httpVersion} ${proxyRes.statusCode ?? 101} ${proxyRes.statusMessage ?? "Switching Protocols"}\r\n`;
    clientSocket.write(`${statusLine}${formatRawHeaders(proxyRes.rawHeaders)}\r\n`);
    if (proxyHead.length > 0) clientSocket.write(proxyHead);
    if (head.length > 0) proxySocket.write(head);
    proxySocket.pipe(clientSocket);
    clientSocket.pipe(proxySocket);
  });
  proxyReq.on("response", (proxyRes) => {
    proxyRes.on("error", () => clientSocket.destroy());
    const statusLine = `HTTP/${proxyRes.httpVersion} ${proxyRes.statusCode ?? 502} ${proxyRes.statusMessage ?? ""}\r\n`;
    clientSocket.write(`${statusLine}${formatRawHeaders(proxyRes.rawHeaders)}\r\n`);
    proxyRes.pipe(clientSocket);
  });
  clientSocket.on("close", () => {
    if (!proxyReq.destroyed) proxyReq.destroy();
  });
  proxyReq.on("error", () => {
    if (!clientSocket.destroyed) {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    }
  });
  proxyReq.end();
}

export function createStaticWebServer({ staticDir, proxyTarget }) {
  const staticRoot = NodePath.resolve(staticDir);
  const immutableBuildAssets = loadImmutableBuildAssets(staticRoot);
  const targetUrl = proxyTarget ? new URL(proxyTarget) : null;

  const parsePathname = (rawUrl) => {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) return "/";
    if (rawUrl.startsWith("/")) {
      const end = rawUrl.search(/[?#]/);
      return end === -1 ? rawUrl : rawUrl.slice(0, end);
    }
    try {
      return new URL(rawUrl, "http://127.0.0.1").pathname;
    } catch {
      return null;
    }
  };

  const server = NodeHTTP.createServer((req, res) => {
    const pathname = parsePathname(req.url);
    if (pathname === null) {
      writeTextResponse(res, 400, "Bad Request");
      return;
    }

    const proxyPrefix = shouldProxyPath(pathname);
    if (proxyPrefix) {
      if (!targetUrl) {
        writeTextResponse(res, 502, "Bad Gateway");
        return;
      }
      proxyHttpRequest(req, res, targetUrl, proxyPrefix);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      writeTextResponse(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
      return;
    }

    const accept = typeof req.headers.accept === "string" ? req.headers.accept : "";
    const resolved = resolveStaticFile(staticRoot, pathname, accept);
    if (resolved.status !== 200) {
      const message =
        resolved.status === 400
          ? "Invalid static file path"
          : resolved.status === 403
            ? "Forbidden"
            : "Not Found";
      writeTextResponse(res, resolved.status, message);
      return;
    }

    const mimeType = getMimeType(resolved.filePath);
    const isHtml = mimeType.startsWith("text/html");
    const isImmutable =
      !isHtml &&
      IMMUTABLE_ASSET_PATTERN.test(resolved.relativePath) &&
      immutableBuildAssets.has(resolved.relativePath);
    const headers = {
      "Content-Type": mimeType,
      "Cache-Control": isImmutable ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...(isHtml ? SPA_FRAME_HEADERS : {}),
    };
    if (!isHtml) {
      const etag = `W/"${resolved.stat.size.toString(16)}-${Math.floor(resolved.stat.mtimeMs).toString(16)}"`;
      const lastModified = resolved.stat.mtime.toUTCString();
      headers.ETag = etag;
      headers["Last-Modified"] = lastModified;
      if (isNotModified(req.headers, etag, lastModified)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
    }
    headers["Content-Length"] = String(resolved.stat.size);
    res.writeHead(200, headers);
    if (req.method === "HEAD" || resolved.stat.size === 0) {
      res.end();
      return;
    }
    const stream = NodeFS.createReadStream(resolved.filePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  });

  const upgradedSockets = new Set();
  const originalCloseAll = server.closeAllConnections?.bind(server);
  server.closeAllConnections = () => {
    for (const sock of upgradedSockets) {
      if (!sock.destroyed) sock.destroy();
    }
    upgradedSockets.clear();
    originalCloseAll?.();
  };

  server.on("upgrade", (req, clientSocket, head) => {
    upgradedSockets.add(clientSocket);
    clientSocket.on("close", () => upgradedSockets.delete(clientSocket));
    const pathname = parsePathname(req.url);
    const proxyPrefix = pathname ? shouldProxyPath(pathname) : null;
    if (!proxyPrefix) {
      clientSocket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!targetUrl) {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      return;
    }
    proxyUpgradeRequest(req, clientSocket, head, targetUrl, proxyPrefix);
  });

  return server;
}

function parseArgs(argv) {
  const options = {
    root: undefined,
    host: process.env.HOST?.trim() || "127.0.0.1",
    port: Number(process.env.PORT ?? 6803),
    proxyTarget: process.env.T3CODE_PORT ? `http://127.0.0.1:${process.env.T3CODE_PORT}` : undefined,
  };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${flag}`);
    if (flag === "--root") options.root = value;
    else if (flag === "--host") options.host = value;
    else if (flag === "--port") options.port = Number(value);
    else if (flag === "--proxy-target") options.proxyTarget = value;
    else throw new Error(`Unknown option: ${flag}`);
  }
  if (!options.root) throw new Error("Missing required --root directory");
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const server = createStaticWebServer({
    staticDir: options.root,
    proxyTarget: options.proxyTarget,
  });
  server.listen(options.port, options.host, () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.port;
    console.log(
      `t3-web-static listening on http://${options.host}:${port} (root=${NodePath.resolve(options.root)}${options.proxyTarget ? `, proxy=${options.proxyTarget}` : ""})`,
    );
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === NodePath.resolve(import.meta.filename)) {
  main();
}
