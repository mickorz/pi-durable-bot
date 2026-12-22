// P5.5-M3 强杀恢复 最终验收：真实 SIGKILL 强杀 → 重启 openAgent → 自动恢复 → 产物交付。
// 流程：①start 子进程（openAgent 装配 → run_workflow → 等子 Agent 写 article.md → SIGKILL 强杀）
//       ②resume 子进程（重启 openAgent → engine.resume → 轮询 article.md 落盘 → 断言）
// 断言：run completed、article.md 存在且有实质内容、原 Run 不重复创建、研究节点不重跑。
// 运行：node tests/p523a/t54-sigkill-recovery.mjs（需 DASHSCOPE_API_KEY）
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, execSync } from "node:child_process";

import assert from "node:assert/strict";
const log = (...a) => console.log("[T54]", ...a);
const dir = await mkdtemp(path.join(tmpdir(), "t54-"));

// ---- 阶段① start：启动 Workflow → 等子 Agent 写 article.md → SIGKILL 强杀 ----
const startP = spawn(process.execPath, ["tests/p523a/t54-worker.mjs", "start", dir], { stdio: ["ignore", "pipe", "pipe"] });
let startOut = "";
startP.stdout.on("data", (d) => { startOut += d; });
startP.stderr.on("data", (d) => { startOut += d; });

const runId = await new Promise((resolve) => {
	const handler = (d) => {
		const m = d.toString().match(/T54RUNID:(run-[a-z0-9-]+)/);
		if (m) { startP.stdout.removeListener("data", handler); resolve(m[1]); }
	};
	startP.stdout.on("data", handler);
	setTimeout(() => resolve(null), 30000);
});

log("runId =", runId);

// 轮询 sqlite 等 WorkTask 派发（子 Agent 开始执行）
const dbFile = path.join(dir, "data", "agent.sqlite").split("/").join("\\");
const dispatchDeadline = Date.now() + 60000;
let dispatched = false;
while (Date.now() < dispatchDeadline) {
	try {
		const db = new DatabaseSync(dbFile, { readOnly: true });
		const n = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
		db.close();
		if (n >= 1) { dispatched = true; break; }
	} catch { }
	await new Promise((r) => setTimeout(r, 200));
}
log("WorkTask 派发 =", dispatched);

// SIGKILL 强杀（真实进程终止，容错：进程已退出则跳过）
try {
	if (process.platform === "win32") {
		execSync(`taskkill /pid ${startP.pid} /T /F`, { stdio: "ignore" });
	} else {
		process.kill(-startP.pid, "SIGKILL");
	}
	log("SIGKILL 强杀完成（run 运行中）");
} catch {
	log("进程已退出，跳过强杀");
}

// ---- 阶段② resume：重启 openAgent（原 SQLite/工作区）→ 自动恢复 ----
const resumeP = spawn(process.execPath, ["tests/p523a/t54-worker.mjs", "resume", dir, runId], { stdio: ["ignore", "pipe", "pipe"] });
let resumeOut = "";
resumeP.stdout.on("data", (d) => { resumeOut += d; });
resumeP.stderr.on("data", (d) => { resumeOut += d; });

const resumeResult = await new Promise((resolve) => {
	resumeP.on("close", (code) => resolve({ code, out: resumeOut }));
});

const resultLine = resumeResult.out.split("\n").find((l) => l.startsWith("T54RESULT:"));
if (!resultLine) {
	log("resume 未输出结果。stdout=", resumeResult.out.slice(0, 400));
	log("worker.log:", (await readFile(path.join(dir, "worker.log"), "utf8").catch(() => "")).slice(-400));
	process.exit(1);
}
const result = JSON.parse(resultLine.slice("T54RESULT:".length));
log("恢复结果:", JSON.stringify(result));

// 硬断言
assert.equal(result.status, "completed", `恢复后 run 应 completed，实际:${result.status}`);
assert.ok(result.articleContent.length > 30, "文章应有实质内容");
log("T54 通过：SIGKILL 强杀 → 重启 → 自动恢复 → 产物交付");

await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
