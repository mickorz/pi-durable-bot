// 一次性修复脚本 v2：work-task.mjs 移除 TaskRuntime 上下文内的台账写入
import fs from "node:fs";

const file = "lib/agent-execution/work-task.mjs";
let s = fs.readFileSync(file, "utf8");

// 移除 run 正常路径台账推进（注释+try/catch 块）
const normalLedger = [
	"\t\t\t\t// P5.4-D 收尾（评审问题6修复）：Attempt 台账改用 conversation 对象（此前传 conversationId 导致台账从未写入）",
	"\t\t\t\ttry {",
	"\t\t\t\t\tconst rootHandle = await runtime.conversation(runtime.conversationId, context);",
	"\t\t\t\t\tif (rootHandle !== undefined) {",
	"\t\t\t\t\t\tawait updateAttemptStatus(rootHandle, task.input.dispatchKey, { status: ok ? \"succeeded\" : \"failed\", finishedAt: new Date().toISOString(), error: failureReason === undefined ? undefined : { message: failureReason.message, category: artifactsOk ? \"model\" : \"artifact\" } }, context);",
	"\t\t\t\t\t}",
	"\t\t\t\t} catch (ledgerError) {",
	"\t\t\t\t\truntime.report(ledgerError);",
	"\t\t\t\t}",
].join("\n");
if (s.includes(normalLedger) === false) { console.error("normal ledger not found"); process.exit(1); }
s = s.replace(normalLedger, "\t\t\t\t// P5.4-D 收尾：Attempt 台账终态推进由外层 runner 层统一处理（TaskRuntime 内 commit root 会话有死锁风险）");

// 移除异常退出路径台账推进
const errorLedger = [
	"\t\t\t\t// P5.4-D 收尾（评审问题6）：异常退出路径同步 Attempt 台账（failed）",
	"\t\t\t\ttry {",
	"\t\t\t\t\tconst rootHandle = await runtime.conversation(runtime.conversationId, context);",
	"\t\t\t\t\tif (rootHandle !== undefined) {",
	"\t\t\t\t\t\tawait updateAttemptStatus(rootHandle, task.input.dispatchKey, { status: \"failed\", stopConfirmed: true, finishedAt: new Date().toISOString(), error: { message: wrapped.message, category: \"unknown\" } }, context);",
	"\t\t\t\t\t}",
	"\t\t\t\t} catch (ledgerError) {",
	"\t\t\t\t\truntime.report(ledgerError);",
	"\t\t\t\t}",
].join("\n");
if (s.includes(errorLedger) === false) { console.error("error ledger not found"); process.exit(1); }
s = s.replace(errorLedger, "\t\t\t\t// P5.4-D 收尾：异常退出路径的 Attempt 台账同步由外层 runner 层统一处理");

// 移除 abort 路径台账推进
const abortLedger = [
	"\t\t// P5.4-D 收尾（评审问题6）：abort 路径同步 Attempt 台账（cancelled）",
	"\t\ttry {",
	"\t\t\tconst rootHandle = await runtime.conversation(runtime.conversationId, context);",
	"\t\t\tif (rootHandle !== undefined) {",
	"\t\t\t\tawait updateAttemptStatus(rootHandle, task.input.dispatchKey, { status: \"cancelled\", stopConfirmed: true, finishedAt: new Date().toISOString() }, context);",
	"\t\t\t}",
	"\t\t} catch (ledgerError) {",
	"\t\t\truntime.report(ledgerError);",
	"\t\t}",
].join("\n");
if (s.includes(abortLedger) === false) { console.error("abort ledger not found"); process.exit(1); }
s = s.replace(abortLedger, "\t\t// P5.4-D 收尾：abort 路径的 Attempt 台账同步由外层 runner 层统一处理");

fs.writeFileSync(file, s, "utf8");
console.log("patched");
