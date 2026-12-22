// P5 调试辅助：WorkTask wait 阶段加工具结果条目诊断（CRLF 兼容，临时脚本）
import fs from "node:fs";

const f = "lib/agent-execution/work-task.mjs";
const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
const idx = lines.findIndex((l) => l.includes("const answerEntry = answerContext.entries.find"));
if (idx === -1) throw new Error("锚点未找到");

const diagLines = [
	"\t\t\t\t// 诊断：工具执行结果条目（真实 ToolCall 证据）",
	'\t\t\t\tconst toolResultEntry = answerContext.entries.find((entry) => String(entry.kind ?? "").includes("tool"));',
	'\t\t\t\tprocess.stdout.write("[WT-TOOL] 工具结果条目: " + (toolResultEntry === undefined ? "无" : JSON.stringify(toolResultEntry).slice(0, 250)) + "\\n");',
];
lines.splice(idx, 0, ...diagLines);
fs.writeFileSync(f, lines.join("\n"));
console.log("诊断已插入 line " + (idx + 1));
