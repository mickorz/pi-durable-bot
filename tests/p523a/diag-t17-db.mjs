// 诊断：查 t17 临时目录的 agent.sqlite 派发/run 记录
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = os.tmpdir();
const dirs = fs.readdirSync(base).filter((d) => d.startsWith("t17-det-")).sort();
const d = dirs[dirs.length - 1];
const dbPath = path.join(base, d, "data", "agent.sqlite").split("/").join("\\");
const db = new DatabaseSync(dbPath, { readOnly: true });
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
console.log("tables:", tables.join(","));
for (const t of tables) {
	if (t === "durable_schema" || t === "durable_metadata") continue;
	let rows;
	try { rows = db.prepare(`SELECT record FROM ${t}`).all(); } catch { continue; }
	const interesting = rows.map((r) => String(r.record)).filter((s) => s.includes("workflow-start") || s.includes("run-"));
	console.log(`table ${t}: ${rows.length} rows, ${interesting.length} 含 workflow/run 标记`);
	for (const s of interesting.slice(0, 3)) console.log("  ", s.slice(0, 300));
}
