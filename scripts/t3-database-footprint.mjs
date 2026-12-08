import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { copyDatabase } from "./t3-database-rehearsal.mjs";

const [source, scratch, output] = process.argv.slice(2);
if (!source || !scratch || process.argv.length > 5) {
  throw new Error(
    "Usage: node scripts/t3-database-footprint.mjs DATABASE SCRATCH_DIR [OUTPUT_JSON]",
  );
}
const temporary = NodeFS.mkdtempSync(NodePath.join(NodePath.resolve(scratch), "t3-footprint-"));
const target = NodePath.join(temporary, "snapshot.sqlite");

try {
  const start = performance.now();
  await copyDatabase(NodePath.resolve(source), target);
  const backupSeconds = (performance.now() - start) / 1_000;
  const db = new NodeSqlite.DatabaseSync(target, { readOnly: true });
  try {
    const objects = db
      .prepare(`
      SELECT s.name, s.tbl_name AS "table", s.type, sum(d.pgsize) AS bytes, sum(d.ncell) AS rows
      FROM sqlite_schema AS s JOIN dbstat AS d ON s.name = d.name
      WHERE s.type IN ('table', 'index')
      GROUP BY s.name, s.tbl_name, s.type ORDER BY bytes DESC
    `)
      .all();
    for (const object of objects) {
      if (object.type === "table") {
        const quoted = '"' + object.name.replaceAll('"', '""') + '"';
        object.rows = db.prepare(`SELECT count(*) AS rows FROM ${quoted}`).get().rows;
      }
    }
    const report = {
      bytes: NodeFS.statSync(target).size,
      backupSeconds,
      pageSize: db.prepare("PRAGMA page_size").get().page_size,
      freePages: db.prepare("PRAGMA freelist_count").get().freelist_count,
      autoVacuum: db.prepare("PRAGMA auto_vacuum").get().auto_vacuum,
      objects,
    };
    const json = JSON.stringify(report, null, 2) + "\n";
    if (output) NodeFS.writeFileSync(output, json, { flag: "wx" });
    else process.stdout.write(json);
  } finally {
    db.close();
  }
} finally {
  NodeFS.rmSync(temporary, { recursive: true });
}
