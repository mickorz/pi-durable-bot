// 一次性修复脚本：work-task.mjs 异常退出路径补台账同步（缩进以实际文件为准）
import fs from "node:fs";

const file = "lib/agent-execution/work-task.mjs";
let s = fs.readFileSync(file, "utf8");

const old = [
	"\t\t\t} catch (error) {",
	"\t\t\t\tconst wrapped = error instanceof Error ? error : new Error(String(error?.message ?? error));",
	"\t\t\t\tawait runtime.commit(() => ({",
	"\t\t\t\t\tstatus: \"terminal\",",
	"\t\t\t\t\toutcome: { status: \"failed\", error: { message: wrapped.message }, result: { ok: false, error: wrapped.message } },",
	"\t\t\t\t}), context);",
	"\t\t\t}",
].join("\n");

const rep = [
	"\t\t\t} catch (error) {",
	"\t\t\t\tconst wrapped = error instanceof Error ? error : new Error(String(error?.message ?? error));",
	"\t\t\t\tawait runtime.commit(() => ({",
	"\t\t\t\t\tstatus: \"terminal\",",
	"\t\t\t\t\toutcome: { status: \"failed\", error: { message: wrapped.message }, result: { ok: false, error: wrapped.message } },",
	"\t\t\t\t}), context);",
	"\t\t\t\t// P5.4-D 收尾（评审问题6）：异常退出路径同步 Attempt 台账（failed）",
	"\t\t\t\ttry {",
	"\t\t\t\t\tconst rootHandle = await runtime.conversation(runtime.conversationId, context);",
	"\t\t\t\t\tif (rootHandle !== undefined) {",
	"\t\t\t\t\t\tawait updateAttemptStatus(rootHandle, task.input.dispatchKey, { status: \"failed\", stopConfirmed: true, finishedAt: new Date().toISOString(), error: { message: wrapped.message, category: \"unknown\" } }, context);",
	"\t\t\t\t\t}",
	"\t\t\t\t} catch (ledgerError) {",
	"\t\t\t\t\truntime.report(ledgerError);",
	"\t\t\t\t}",
	"\t\t\t},",
].join("\n");

if (s.includes(old) === false) {
	console.error("anchor not found");
	process.exit(1);
}
s = s.replace(old, rep);
fs.writeFileSync(file, s, "utf8");
console.log("patched");
