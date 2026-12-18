// P5.2.3-A 专项 T08：ToolCall 执行后强杀重启恢复（父进程编排）
// 编排：start 子进程（工具执行并提交后强杀 process.exit(1)）-> resume 子进程（重开 storage 恢复至最终回答）。
// 硬断言：恢复后最终回答出现、探针内容正确、tool-result 恰 1 条（不重复执行）、user 恰 1 条（不重复提交）。
// 运行命令：node tests/p523a/t08-kill-resume.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T08]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t08-"));

function runWorker(phase, extraArgs = []) {
	return new Promise((resolve, reject) => {
		const p = spawn(process.execPath, ["tests/p523a/t08-worker.mjs", phase, dir, ...extraArgs], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "", err = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { err += d; });
		p.on("close", (code) => resolve({ code, out, err }));
		p.on("error", reject);
	});
}

// 阶段1：start（内部 tool-result 提交后自行强杀 exit(1)）
const r1 = await runWorker("start");
const childIdMatch = (r1.out + r1.err).match(/child conversationId = (\d+)/);
assert.ok(r1.code === 1, "start 阶段应强杀退出（exit 1），实际 code=" + r1.code + " stderr=" + r1.err.slice(0, 300));
assert.ok(childIdMatch, "应拿到子会话 ID");
const childId = childIdMatch[1];
log("start 阶段强杀完成，childId =", childId);

// 阶段2：resume（重开同一 storage）
const r2 = await runWorker("resume", [childId]);
const resultLine = r2.out.split("\n").find((l) => l.startsWith("T08RESULT:"));
assert.ok(resultLine, "resume 阶段应输出结果 JSON，stdout=" + r2.out.slice(0, 400) + " stderr=" + r2.err.slice(0, 400));
const result = JSON.parse(resultLine.slice("T08RESULT:".length));
log("resume 结果:", JSON.stringify(result));

// 硬断言
assert.equal(result.probe, "durable-ok", "探针文件应存在且内容正确");
assert.ok(result.finalText, "恢复后应出现最终回答，实际:", JSON.stringify(result));
assert.equal(result.toolResultCount, 1, "tool-result 应恰 1 条（不重复执行）");
assert.equal(result.userCount, 1, "user 输入应恰 1 条（不重复提交）");
log("T08 通过：强杀后重启恢复，工具结果持久化且无重复执行");

await rm(dir, { recursive: true, force: true }).catch(() => { });
