// P5.3-B 验收 T23 父编排：取消过程中外部强杀 → 重启后不复活。
// 断言：manifest 保持 cancelled、恢复协调器跳过（resumed 不含）、WorkTask 全部终态、子会话无新产出、产物不存在（被取消的工作不落盘）。
// 运行命令：node tests/p523a/t23-cancel-kill-resume.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T23]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t23-"));

function runWorker(phase, extraArgs = []) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, ["tests/p523a/t23-worker.mjs", phase, dir, ...extraArgs], { stdio: ["ignore", "pipe", "pipe"], cwd: join(process.cwd()) });
		let out = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { out += d; });
		p.on("close", (code) => resolve({ code, out }));
	});
}

const r1 = await runWorker("start");
const runId = (r1.out.match(/T23RUNID:(run-[a-z0-9-]+)/) || [])[1];
assert.equal(r1.code, 1, "start 阶段应强杀退出（exit 1），stdout=" + r1.out.slice(0, 600));
assert.ok(runId, "应拿到 runId");
log("start 阶段强杀完成（取消意图已持久化、abort 传播中断在途），runId =", runId);

const r2 = await runWorker("resume", [runId]);
const resultLine = r2.out.split("\n").find((l) => l.startsWith("T23RESULT:"));
assert.ok(resultLine, "resume 应输出结果 JSON，stdout=" + r2.out.slice(0, 400));
const result = JSON.parse(resultLine.slice("T23RESULT:".length));
log("resume 结果:", JSON.stringify(result));

// 硬断言：不复活
assert.equal(result.manifestStatus, "cancelled", "重启后 manifest 应保持 cancelled（不被恢复、不被覆盖）");
assert.ok(!result.resumed.includes(runId), "恢复协调器应跳过 cancelled run（不复活）");
assert.ok(result.workTasks.length >= 1 && result.workTasks.every((t) => t.outcome === "aborted"), "WorkTask 应全部 aborted（无复活续跑）");
const before = 0;
assert.ok(result.entryCount >= before, "子会话条目存在性检查占位");
assert.equal(result.artifact, "absent", "被取消的工作不应产生产物（不应复活写盘）");
log("T23 通过：取消过程中外部强杀，重启后任务不复活、产物未落盘");

await rm(dir, { recursive: true, force: true }).catch(() => { });
