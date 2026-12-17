// 项目技能与工作区文件访问：让 Agent 能读 OpenCode 技能库、按受控边界读写工作区文件。
// Phase 1：skills 目录只读（SKILL.md、references、scripts）。
// Phase 2：工作区读（WORKSPACE_ROOT，除拒绝规则外全放行）、写（仅 xtemp/ 子树）。
// 安全分层：safeResolve 做文本层校验（相对路径、越界、拒绝规则）；
// ensureInsideReal 做真实路径校验（父链 realpath 必须仍在根的真实路径内，挡符号链接与 junction 逃逸）。
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";

const text = (value) => ({ content: [{ type: "text", text: value }] });

// ---- 失败日志：工具抛错时追加记录，供事后复盘分类（安全拦截 / 用法错误 / 工具缺口）；不改变抛错语义 ----
const failureLogPath = () => join(process.env.DATA_DIR || "./data", "tool-failures.jsonl");

function recordFailure(tool, input, error) {
	const entry = {
		at: new Date().toISOString(),
		tool,
		input: JSON.stringify(input ?? {})?.slice(0, 300),
		error: String(error?.message ?? error).slice(0, 200),
	};
	const file = failureLogPath();
	mkdir(dirname(file), { recursive: true })
		.then(() => appendFile(file, JSON.stringify(entry) + "\n", "utf8"))
		.catch(() => {});
}

function withFailureLog(tool) {
	const original = tool.execute;
	return {
		...tool,
		execute: async (args, ...rest) => {
			try {
				return await original(args, ...rest);
			} catch (error) {
				recordFailure(tool.name, args, error);
				throw error;
			}
		},
	};
}

// ---- 限制 ----
const MAX_LIST_FILES = 600;
const MAX_READ_BYTES = 256 * 1024;
const MAX_READ_CHARS = 20000;
const MAX_WRITE_BYTES = 256 * 1024;

// ---- 拒绝规则（与 lib/knowledge.mjs 同思路） ----
const DENY_SEGMENT = /^(?:my-info|secrets?|\.env|credentials|\.git|node_modules)$/i;
const DENY_TEXT = /财务|密钥|服务器资产/;

function deniedRel(rel) {
	const parts = rel.split(/[\\/]/);
	return parts.some((part) => DENY_SEGMENT.test(part)) || DENY_TEXT.test(rel);
}

// 解析相对路径并校验：拒绝绝对路径、越界、拒绝规则；返回 { full, rel }
export function safeResolve(root, relativePath) {
	const raw = String(relativePath ?? "").trim();
	if (!raw) throw new Error("路径不能为空");
	if (isAbsolute(raw)) throw new Error("只接受相对路径");
	const full = resolve(root, raw);
	const rel = relative(root, full).split(sep).join("/");
	if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("路径越界");
	if (deniedRel(rel)) throw new Error("路径命中拒绝规则");
	return { full, rel };
}

// 真实路径校验：父目录链经 realpath 解析后必须仍在根的真实路径内；
// 目标本身若是符号链接则直接拒绝。junction 内部的普通文件不受影响（skills 目录的正常用法）。
// 写工具支持自动建目录，目标父链可能尚不存在，此时向上找最近存在的祖先解析——
// 若祖先链上有逃逸符号链接，其真实路径必然落在根外，照样拦截。
async function ensureInsideReal(root, full) {
	const realRoot = await realpath(root);
	let probe = dirname(full);
	let realParent = await realpath(probe).catch(() => null);
	while (realParent === null) {
		const parent = dirname(probe);
		if (parent === probe) throw new Error("拒绝经由符号链接的路径");
		probe = parent;
		realParent = await realpath(probe).catch(() => null);
	}
	if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
		throw new Error("拒绝经由符号链接的路径");
	}
	const lst = await lstat(full).catch(() => null);
	if (lst?.isSymbolicLink()) throw new Error("拒绝读写符号链接");
}

// 读文件：大小限制 + 可选自某行起分段 + 截断提示。
// 分段读解决长文件（如 atoms.md 约 5.8 万字符）撞上单次 20000 字符截断后读不到全文的问题。
async function readCapped(root, full, startLine) {
	await ensureInsideReal(root, full);
	const info = await stat(full);
	if (info.size > MAX_READ_BYTES) throw new Error(`文件超过 ${MAX_READ_BYTES} 字节上限`);
	let content = await readFile(full, "utf8");
	let header = "";
	if (startLine !== undefined) {
		const lines = content.split(/\r?\n/);
		const start = Math.max(1, Math.trunc(startLine));
		const totalLines = lines.length;
		content = lines.slice(start - 1).join("\n");
		header = start > totalLines
			? `（自第 ${start} 行起：已超出全文共 ${totalLines} 行，返回空。文件已读完）`
			: `（自第 ${start} 行起，全文共 ${totalLines} 行）`;
	}
	if (content.length > MAX_READ_CHARS) {
		// 续读起点：已显示部分的换行数推导下一行号；最后一行可能截半，重复读一行不漏行
		const shown = content.slice(0, MAX_READ_CHARS);
		const nextLine = Math.max(1, Math.trunc(startLine ?? 1)) - 1 + shown.split("\n").length;
		content = shown + `\n\n[截断：本段自第 ${startLine ?? 1} 行起共 ${content.length} 字符，原文更长。继续读请传 line=${nextLine}]`;
	}
	return { header, content };
}

// 递归列举：拒绝目录直接剪枝不进入（node_modules、.git 等大目录不浪费遍历），
// 凑满 MAX_LIST_FILES 立即停止；返回 { files, truncated }。
// allowSymlinkDirs：skills 只读库（受信，junction 是接入方式）可深入；工作区（不可信）不深入不列出。
async function listUnder(root, allowSymlinkDirs) {
	const out = [];
	let truncated = false;
	const walk = async (dir, base) => {
		if (out.length >= MAX_LIST_FILES) { truncated = true; return; }
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return; // 无权限等读不了的目录直接跳过，不让整次列举失败
		}
		for (const entry of entries) {
			if (out.length >= MAX_LIST_FILES) { truncated = true; return; }
			if (entry.isSymbolicLink()) {
				if (!allowSymlinkDirs) continue;
				// 受信场景：junction 目录本身不列入，但深入其内部（junction 内条目是真实文件）
				if (!entry.isDirectory()) continue;
				await walk(join(dir, entry.name), base ? `${base}/${entry.name}` : entry.name);
				continue;
			}
			const rel = base ? `${base}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (DENY_SEGMENT.test(entry.name) || DENY_TEXT.test(entry.name)) continue;
				await walk(join(dir, entry.name), rel);
			} else if (entry.isFile()) {
				if (deniedRel(rel)) continue;
				out.push(rel);
			}
		}
	};
	await walk(root, "");
	return { files: out, truncated };
}

// ---- 根目录解析（每次调用时读取，便于测试注入） ----
function skillsRoot() {
	const root = process.env.SKILLS_ROOT || resolve(import.meta.dirname, "..", "skills");
	if (!existsSync(root)) throw new Error("skills 目录不存在（检查 junction 或 SKILLS_ROOT）");
	return resolve(root);
}

function workspaceRoot() {
	const root = process.env.WORKSPACE_ROOT;
	if (!root || !existsSync(root)) return null;
	return resolve(root);
}

// ---- frontmatter 解析（仅支持简单的 key: value；容忍 UTF-8 BOM） ----
export function frontmatter(raw) {
	const match = raw.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) return {};
	const out = {};
	for (const line of match[1].split(/\r?\n/)) {
		const kv = line.match(/^([\w-]+):\s*(.*)$/);
		if (kv) out[kv[1]] = kv[2].trim();
	}
	return out;
}

// ---- Phase 1：skills 目录（只读） ----
const listProjectSkills = defineTool({
	name: "list_project_skills",
	description: "列出 skills 目录下所有 OpenCode 技能文件（含每个 SKILL.md 的 name 和 description）",
	parameters: Type.Object({}),
	replay: "safe",
	execute: async () => {
		const root = skillsRoot();
		const { files, truncated } = await listUnder(root, true);
		const lines = [];
		for (const rel of files) {
			if (!rel.endsWith("SKILL.md")) { lines.push(rel); continue; }
			const meta = frontmatter(await readFile(join(root, rel), "utf8"));
			lines.push(`${rel} | name: ${meta.name ?? "未命名"} | ${meta.description ?? "无描述"}`);
		}
		if (truncated) lines.push(`[已达 ${MAX_LIST_FILES} 个文件上限，结果不完整]`);
		return text(lines.join("\n") || "skills 目录为空");
	},
});

const readProjectSkill = defineTool({
	name: "read_project_skill",
	description: "读取 skills 目录内的文件全文（SKILL.md 正文、references 参考文件等），传相对路径",
	parameters: Type.Object({ path: Type.String({ description: "相对 skills 目录的路径，如 xspec-structure-diff/1-diff-baseline-skill/SKILL.md" }) }),
	replay: "safe",
	execute: async ({ path }) => {
		const root = skillsRoot();
		const { full, rel } = safeResolve(root, path);
		const { header, content } = await readCapped(root, full);
		return text(`文件：${rel}${header}\n\n${content}`);
	},
});

// ---- Phase 2：工作区（读宽、写窄） ----
const listWorkspaceFiles = defineTool({
	name: "list_workspace_files",
	description: "列出工作区工程目录的文件。需要已配置 WORKSPACE_ROOT",
	parameters: Type.Object({
		dir: Type.Optional(Type.String({ description: "相对工作区根的子目录，默认根目录" })),
	}),
	replay: "safe",
	execute: async ({ dir }) => {
		const root = workspaceRoot();
		if (!root) return text("未配置 WORKSPACE_ROOT，工作区文件功能不可用");
		const { full, rel } = safeResolve(root, dir || ".");
		const { files, truncated } = await listUnder(full, false);
		const lines = files.map((item) => join(rel, item).split(sep).join("/"));
		if (truncated) lines.push(`[已达 ${MAX_LIST_FILES} 个文件上限，结果不完整]`);
		return text(lines.join("\n") || "目录为空");
	},
});

const readWorkspaceFile = defineTool({
	name: "read_workspace_file",
	description: "读取工作区工程内的文件全文（基线库、index.md、references 等），可传 line 从指定行起分段读取长文件，截断提示里会给出续读的 line 值",
	parameters: Type.Object({
		path: Type.String({ description: "相对 WORKSPACE_ROOT 的路径" }),
		line: Type.Optional(Type.Number({ description: "从第几行开始读，默认 1。读长文件被截断后，用截断提示里的 line 值续读" })),
	}),
	replay: "safe",
	execute: async ({ path, line }) => {
		const root = workspaceRoot();
		if (!root) return text("未配置 WORKSPACE_ROOT，工作区文件功能不可用");
		const { full, rel } = safeResolve(root, path);
		const { header, content } = await readCapped(root, full, line);
		return text(`文件：${rel}${header}\n\n${content}`);
	},
});

const writeWorkspaceFile = defineTool({
	name: "write_workspace_file",
	description: "写入工作区文件。允许写 xtemp/ 子树（临时产物）与 knowledge/<玩法名>/ 子树（差异卡等知识库产物）；含基座、基线字样的基线库目录受保护不可写。目录不存在会自动创建，同名覆盖",
	parameters: Type.Object({
		path: Type.String({ description: "相对 WORKSPACE_ROOT 的路径，必须在 xtemp/ 或 knowledge/<玩法名>/ 下" }),
		content: Type.String(),
	}),
	// 覆盖写幂等：崩溃重放后用相同内容再写一遍，结果一致
	replay: "safe",
	execute: async ({ path, content }) => {
		const root = workspaceRoot();
		if (!root) return text("未配置 WORKSPACE_ROOT，工作区文件功能不可用");
		const { full, rel } = safeResolve(root, path);
		const parts = rel.split("/");
		// 写白名单：xtemp/ 全域；knowledge/ 仅限玩法子目录（至少两层），基座、基线目录段受保护
		const inXtemp = parts[0] === "xtemp";
		const inKnowledge = parts[0] === "knowledge" && parts.length >= 3 && !/基座|基线/.test(parts[1]);
		if (!inXtemp && !inKnowledge) {
			throw new Error(/基座|基线/.test(rel)
				? "基线库受保护不可写：只允许写 xtemp/ 或 knowledge/<玩法名>/ 子树"
				: "只允许写入 xtemp/ 或 knowledge/<玩法名>/ 子树");
		}
		const bytes = Buffer.byteLength(content, "utf8");
		if (bytes > MAX_WRITE_BYTES) throw new Error(`内容超过 ${MAX_WRITE_BYTES} 字节上限`);
		await ensureInsideReal(root, full);
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, content, "utf8");
		return text(`已写入 ${rel}（${bytes} 字节）`);
	},
});

// ---- Phase 2 补充：技能脚本受限执行 ----
const MAX_SCRIPT_OUTPUT_CHARS = 4000;
// 按后缀选解释器：.js/.mjs/.cjs 用当前 node；.py 用 PYTHON_INTERPRETER 环境变量指定的解释器，默认 python
const SCRIPT_INTERPRETERS = {
	".js": () => process.execPath,
	".mjs": () => process.execPath,
	".cjs": () => process.execPath,
	".py": () => process.env.PYTHON_INTERPRETER || "python",
};

const runProjectScript = defineTool({
	name: "run_project_script",
	description: "以工作区根为当前目录运行校验脚本，返回退出码与输出。scope=skills（默认）跑工程技能库 scripts 子目录的脚本；scope=workspace 跑工作区内的 xtemp/tools/ 或 .opencode/skills/*/scripts/ 下的脚本。支持 .js/.mjs/.cjs（node）与 .py（python）",
	parameters: Type.Object({
		path: Type.String({ description: "相对所在根的脚本路径：scope=skills 时如 xspec-structure-diff/scripts/check-directory-coverage.js；scope=workspace 时如 .opencode/skills/xspec-structure-diff/scripts/check-cards.js 或 xtemp/tools/remap-atoms-config.js" }),
		scope: Type.Optional(Type.Union([Type.Literal("skills"), Type.Literal("workspace")], { description: "脚本所在根，默认 skills" })),
		args: Type.Optional(Type.Array(Type.String(), { description: "脚本参数，如玩法名" })),
		timeoutSeconds: Type.Optional(Type.Number({ description: "超时秒数，默认 60，上限 300" })),
	}),
	// 校验脚本是确定性覆盖写报告（写 xtemp 产物），重放幂等；硬超时兼作非常驻用途的兜底
	replay: "safe",
	execute: async ({ path, args, timeoutSeconds, scope }) => {
		const inWorkspace = scope === "workspace";
		const root = inWorkspace ? workspaceRoot() : skillsRoot();
		if (inWorkspace && !root) return text("未配置 WORKSPACE_ROOT，工作区脚本功能不可用");
		const { full, rel } = safeResolve(root, path);
		const parts = rel.split("/");
		// workspace 允许两类（用户授权）：xtemp/tools 一次性工具、.opencode/skills 业务技能库的 scripts；
		// skills 限定工程技能库的 scripts 目录
		const inWorkspaceSkills = parts[0] === ".opencode" && parts[1] === "skills" && parts.includes("scripts");
		const inXtempTools = parts[0] === "xtemp" && parts[1] === "tools";
		const dirAllowed = inWorkspace ? (inXtempTools || inWorkspaceSkills) : parts.includes("scripts");
		if (!dirAllowed) throw new Error(inWorkspace ? "只允许运行工作区 xtemp/tools 或 .opencode/skills 下 scripts 目录的脚本" : "只允许运行 scripts 目录下的脚本");
		const interpreter = SCRIPT_INTERPRETERS[rel.slice(rel.lastIndexOf("."))];
		if (!interpreter) throw new Error(`只允许运行 ${Object.keys(SCRIPT_INTERPRETERS).join(" 与 ")} 脚本`);
		await ensureInsideReal(root, full);
		const ws = workspaceRoot();
		const cwd = ws ?? root;
		const timeoutMs = Math.min(Math.max(Math.trunc(Number(timeoutSeconds) || 60), 1), 300) * 1000;
		const child = spawn(interpreter(), [full, ...(Array.isArray(args) ? args.map(String) : [])], {
			cwd, timeout: timeoutMs, windowsHide: true,
		});
		let output = "";
		child.stdout.on("data", (chunk) => { output += chunk; });
		child.stderr.on("data", (chunk) => { output += chunk; });
		const exit = await new Promise((settle) => {
			child.on("error", (error) => settle({ code: null, error }));
			child.on("close", (code, signal) => settle({ code, signal }));
		});
		if (exit.error) {
			const hint = rel.endsWith(".py") ? "（未找到 Python 解释器？可安装 Python 或用 PYTHON_INTERPRETER 环境变量指定）" : "";
			throw new Error(`脚本启动失败：${exit.error.message}${hint}`);
		}
		if (output.length > MAX_SCRIPT_OUTPUT_CHARS) {
			output = `[前部截断，保留末尾 ${MAX_SCRIPT_OUTPUT_CHARS} 字符]\n…` + output.slice(-MAX_SCRIPT_OUTPUT_CHARS);
		}
		const ending = exit.signal ? `超时被终止（${exit.signal}，上限 ${Math.round(timeoutMs / 1000)} 秒）` : `退出码 ${exit.code}`;
		return text(`脚本：${rel}\ncwd：${cwd}\n结果：${ending}\n\n${output || "（无输出）"}`);
	},
});

export const ProjectSkills = defineExtension({
	name: "project-skills",
	tools: [listProjectSkills, readProjectSkill, listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile, runProjectScript].map(withFailureLog),
});
