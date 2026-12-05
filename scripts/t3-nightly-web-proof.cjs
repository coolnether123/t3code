// Read the packaged client, including the brand assets selected by the desktop builder.
const { createHash } = require("node:crypto");
const { createRequire } = require("node:module");

const [packageJson, archive] = process.argv.slice(2);
const asar = createRequire(packageJson)("@electron/asar");
const client = "apps/server/dist/client";
const index = asar.extractFile(archive, client + "/index.html").toString();
const entries = Array.from(index.matchAll(/<script\b[^>]*\bsrc="(\/assets\/[\w.-]+\.js)"/g));
if (entries.length !== 1) throw Error("Packaged web entry is uncertain.");

const needed = new Set([
  "data-waiting-on-you",
  "See in Connect",
  "Scheduled tasks",
  "Copy prompt link",
]);
const assets = {};
for (const path of asar.listPackage(archive)) {
  if (!path.startsWith("/" + client + "/assets/") || !path.endsWith(".js")) continue;
  const bytes = asar.extractFile(archive, path.slice(1));
  let matched = false;
  for (const marker of needed) {
    if (bytes.includes(marker)) {
      needed.delete(marker);
      matched = true;
    }
  }
  if (matched)
    assets[path.slice(client.length + 1)] = createHash("sha256").update(bytes).digest("hex");
  if (!needed.size) break;
}
if (needed.size) throw Error("Packaged web assets lack fork features: " + [...needed].join(", "));
console.log(JSON.stringify({ entry: entries[0][1], assets }));
