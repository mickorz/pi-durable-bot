// 诊断：dump WorkflowRunsDoc record.events 的 node.failed 事件完整结构
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = os.tmpdir();
const dirs = fs.readdirSync(base).filter((d) => d.startsWith("t28-"));
for (const d of dirs) {
	const dbPath = path.join(base, d, "poc.sqlite").split("/").join("\\");
	if (fs.existsSync(dbPath) === false) continue;
	console.log("=== " + d);
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const rows = db.prepare("SELECT record FROM documents WHERE kind = 'app.workflow-runs'").all();
	for (const r of rows) {
		const rec = JSON.parse(r.record);
		for (const [runId, run] of Object.entries(rec.runs ?? {})) {
			console.log("run:", runId, "events:", (run.events ?? []).length);
			for (const ev of run.events ?? []) {
				if (String(ev.type).includes("failed")) console.log("  ", JSON.stringify(ev).slice(0, 260));
			}
		}
	}
}
