// 诊断：dump 最新 t14 目录的 attempts 台账 + WorkTask outcome（保留失败现场）
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = os.tmpdir();
const dirs = fs.readdirSync(base).filter((d) => d.startsWith("t14-")).sort();
const d = dirs.map(x => ({ x, m: fs.statSync(path.join(base, x)).mtimeMs })).sort((a, b) => b.m - a.m)[0].x;
console.log("dir:", path.join(base, d));
const dbPath = path.join(base, d, "poc.sqlite").split("/").join("\\");
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare("SELECT record FROM documents WHERE kind = 'app.workflow-attempts'").all();
for (const r of rows) {
	const rec = JSON.parse(r.record);
	console.log("ATTEMPTS:", JSON.stringify(rec.attempts).slice(0, 700));
}
const tasks = db.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all();
for (const t of tasks) {
	const rec = JSON.parse(t.record);
	console.log("WORKTASK outcome:", JSON.stringify(rec.state?.outcome).slice(0, 300));
}
