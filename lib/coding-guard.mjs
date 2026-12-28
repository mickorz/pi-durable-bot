// CodingTools 护栏（conversation 级）：写入限定在会话工作目录的 xtemp/ 或 knowledge/ 子树；
// bash 限定白名单脚本命令（对齐 tool-web 原 opencode.json 权限模型）。
// 路径基准 = 本次调用的执行环境 cwd（Harness env 由会话 agent.cwd 决定）。
import { isAbsolute, relative, resolve, sep } from "node:path";

const SHELL_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)*/;
const SHELL_ALLOW = [
	/^python(?:3)?\s+-X\s+utf8\s+-B\s+\.opencode\/skills\/[\w./-]+\.py(?:\s|$)/,
	/^node\s+\.opencode\/skills\/[\w./-]+\.(?:mjs|js|cjs)(?:\s|$)/,
	/^node\s+tool-web\/scripts\/[\w./-]+\.(?:mjs|js|cjs)(?:\s|$)/,
];

function assertWritable(target, api) {
	const cwd = api?.env?.cwd;
	if (!cwd) throw new Error("未配置会话工作目录，拒绝写入。");
	const full = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
	const rel = relative(cwd, full);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error(`只允许写入会话工作目录内（${target}）。`);
	}
	const segments = rel.split(sep).join("/").split("/");
	const inXtemp = segments[0] === "xtemp";
	const inKnowledge = segments[0] === "knowledge" && segments.length >= 2 && !segments.some((part) => /基座|基线/.test(part));
	if (!inXtemp && !inKnowledge) {
		throw new Error(`只允许写入 xtemp/ 或 knowledge/<玩法名>/（当前：${rel}）。`);
	}
}

function assertCommand(command, api) {
	if (api?.env?.cwd === undefined) throw new Error("未配置会话执行环境，拒绝运行命令。");
	const text = String(command ?? "").trim();
	const body = text.replace(SHELL_PREFIX, "");
	if (!SHELL_ALLOW.some((pattern) => pattern.test(body))) {
		throw new Error(`Permission denied: shell 命令不在白名单（${text.slice(0, 120)}）。只允许执行工作区 .opencode/skills 下的 python/node 脚本。`);
	}
}

/** 包装 CodingTools：read 放行；write/edit 限工作区子目录；bash 限白名单命令。 */
export function guardCodingTools(extension) {
	return {
		...extension,
		tools: extension.tools.map((tool) => {
			if (tool.name === "write" || tool.name === "edit") {
				const execute = tool.execute;
				return { ...tool, execute: async (args, api, context) => { assertWritable(args?.path, api); return execute(args, api, context); } };
			}
			if (tool.name === "bash") {
				const execute = tool.execute;
				return { ...tool, execute: async (args, api, context) => { assertCommand(args?.command, api); return execute(args, api, context); } };
			}
			return tool;
		}),
	};
}
