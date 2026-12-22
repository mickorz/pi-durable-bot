// P5.2.3-A 诊断：T08 时间线精确追踪。
// start 强杀后立即查库；resume 后每 2 秒查一次 tasks + entries，打印全部变化。
// 运行命令：node tests/p523a/diag-t08-timeline.mjs
import { execSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const log = (...a) => console.log("[TL]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t08tl-"));
const dbPath = join(dir, "t.sqlite");
const winPath = dbPath.split("/").join("\\");

function dump(label) {
	const db = new DatabaseSync(winPath, { readOnly: true });
	const entries = db.prepare("SELECT id, record FROM entries ORDER BY id").all();
	const kinds = entries.map((e) => `${JSON.parse(e.record).kind ?? "?"}#${e.id}`);
	log(label, "entries:", kinds.join(" "));
	const tasks = db.prepare("SELECT id, kind, status, record FROM tasks ORDER BY id").all();
	for (const t of tasks) {
		const rec = JSON.parse(t.record);
		log(label, `task#${t.id} ${t.kind} status=${t.status} outcome=${JSON.stringify(rec.state?.outcome ?? null).slice(0, 120)} checkpoint=${JSON.stringify(rec.state?.checkpoint ?? null).slice(0, 120)}`);
	}
	db.close();
}

function runWorker(phase, extraArgs = []) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, ["tests/p523a/t08-worker.mjs", phase, dir, ...extraArgs], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { out += d; });
		p.on("close", (code) => resolve({ code, out }));
	});
}

const r1 = await runWorker("start");
log("start exit =", r1.code);
dump("强杀后");

const childId = (r1.out.match(/child conversationId = (\d+)/) || [])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// resume 用后台轮询：边跑边 dump
const p2 = spawn(process.execPath, ["tests/p523a/t08-worker.mjs", "resume", dir, childId ?? "2"], { stdio: ["ignore", "pipe", "pipe"] });
let resumeOut = "";
p2.stdout.on("data", (d) => { resumeOut += d; });
for (let i = 1; i <= 6; i++) {
	await sleep(2000);
	dump(`resume+${i * 2}s`);
}
await new Promise((resolve) => p2.on("close", resolve));
log("resume 输出尾部:", resumeOut.split("\n").slice(-5).join(" | "));
await rm(dir, { recursive: true, force: true }).catch(() => { });
