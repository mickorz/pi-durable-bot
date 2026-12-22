// 诊断：dump 最新 t23 目录的 run manifest（error/status/journal）
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = os.tmpdir();
const dirs = fs.readdirSync(base).filter((d) => d.startsWith("t23-"));
for (const d of dirs) {
	const dbPath = path.join(base, d, "poc.sqlite").split("/").join("\\");
	if (fs.existsSync(dbPath) === false) continue;
	console.log("=== " + d);
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const rows = db.prepare("SELECT record FROM documents WHERE kind = 'app.workflow-runs'").all();
	for (const r of rows) {
		const rec = JSON.parse(r.record);
		for (const [runId, run] of Object.entries(rec.runs ?? {})) {
			console.log("run:", runId);
			console.log("  status:", run.status, "| error:", JSON.stringify(run.error));
			console.log("  cancellation:", JSON.stringify(run.cancellation));
			console.log("  journal:", JSON.stringify((run.journal ?? []).map((j) => ({ key: j.key, attempt: j.attempt }))));
			console.log("  events node.failed:", JSON.stringify((run.events ?? []).filter((e) => String(e.type).includes("failed")).map((e) => ({ type: e.type, attempt: e.attempt, nodeId: e.nodeId }))));
		}
	}
}
