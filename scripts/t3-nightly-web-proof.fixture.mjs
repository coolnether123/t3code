import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { createPackage } from "@electron/asar";

NodeTest.test(
  "uses the sidebar group in the packaged client and its exact served bytes",
  async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-nightly-web-"));
    try {
      const source = NodePath.join(temp, "src");
      const client = NodePath.join(source, "apps/server/dist/client");
      NodeFS.mkdirSync(NodePath.join(client, "assets"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(client, "index.html"),
        '<script src="/assets/sidebar-x.js"></script>',
      );
      const asset = NodePath.join(client, "assets/sidebar-x.js");
      const markers = "Waiting on you See in Connect Scheduled tasks Copy prompt link";
      NodeFS.writeFileSync(asset, markers);
      const check = NodePath.join(import.meta.dirname, "t3-nightly-web-proof.cjs");
      const manifest = NodePath.join(import.meta.dirname, "package.json");
      const old = NodePath.join(temp, "old.asar");
      await createPackage(source, old);
      NodeAssert.match(
        NodeChildProcess.spawnSync(process.execPath, [check, manifest, old], { encoding: "utf8" })
          .stderr,
        /lack fork features: data-waiting-on-you/,
      );
      const bytes = markers + " data-waiting-on-you";
      NodeFS.writeFileSync(asset, bytes);
      const release = NodePath.join(temp, "release.asar");
      await createPackage(source, release);
      NodeAssert.deepEqual(
        JSON.parse(NodeChildProcess.execFileSync(process.execPath, [check, manifest, release])),
        {
          entry: "/assets/sidebar-x.js",
          assets: {
            "/assets/sidebar-x.js": NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
          },
        },
      );
    } finally {
      NodeFS.rmSync(temp, { recursive: true });
    }
  },
);
