// 诊断：dump 保留目录的 WorkflowRunsDoc events（attempt 字段结构）
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = os.tmpdir();
const dbPath = path.join(base, "t28-WokbjV", "poc.sqlite").split("/").join("\\");
console.log("db:", dbPath, fs.existsSync(dbPath));
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare("SELECT record FROM documents").all();
for (const r of rows) {
	const rec = JSON.parse(r.record);
	if (rec.runs === undefined) continue;
	for (const [rid, run] of Object.entries(rec.runs)) {
		console.log("run", rid, "events", (run.events ?? []).length);
		for (const ev of run.events ?? []) {
			console.log("  ", ev.type, "attempt=" + ev.attempt, "nodeId=" + (ev.nodeId ?? ""));
		}
	}
}
