// 诊断：dump t09man 目录的 run manifest / dispatch / attempts
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const dbPath = path.join(os.tmpdir(), "t09man", "t.sqlite");
console.log("db exists:", fs.existsSync(dbPath));
const db = new DatabaseSync(dbPath, { readOnly: true });
const docs = db.prepare("SELECT record FROM documents").all();
for (const r of docs) {
	const rec = JSON.parse(r.record);
	if (rec.runs) {
		for (const [rid, run] of Object.entries(rec.runs)) {
			console.log(JSON.stringify({
				runId: rid, status: run.status, error: run.error,
				ownerEpoch: run.ownerEpoch, ownership: run.ownership,
			}));
		}
	}
	if (rec.dispatched) console.log("dispatched:", JSON.stringify(rec.dispatched).slice(0, 200));
	if (rec.attempts) console.log("attempts:", JSON.stringify(rec.attempts).slice(0, 400));
}
db.close();
