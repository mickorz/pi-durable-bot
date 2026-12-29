// CodingTools 护栏（conversation 级）：写入限定在会话工作目录的 xtemp/ 或 knowledge/ 子树；
// bash 允许白名单脚本命令（.opencode/skills / xtemp/tools / tool-web/scripts）与只读检索命令
// （ls/cat/grep/find/head/tail/wc/sort/uniq/cut/tr 等），命令段可用 && ; | 换行 串联；只读命令的路径参数
// 不得越出会话工作目录、不得读取 .env/secrets/.git 等敏感文件，不得重定向/后台执行/命令替换。
// 注意：引号内的字符（如 grep 模式 "<controller" / "a|b"）不参与元字符与分隔符判断。
// 路径基准 = 本次调用的执行环境 cwd（Harness env 由会话 agent.cwd 决定）。
import { isAbsolute, relative, resolve, sep } from "node:path";

const SHELL_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)*/;
const SCRIPT_PY = /^(?:python|python3)(?:\s+(?:-X\s+utf8|-Xutf8|-B|-u|-E))*\s+(?:\.opencode\/skills\/|xtemp\/tools\/)[\w./-]+\.py(?:\s|$)/;
const SCRIPT_NODE = /^node(?:\s+--?[\w-]+)*\s+(?:\.opencode\/skills\/|xtemp\/tools\/|tool-web\/scripts\/)[\w./-]+\.(?:mjs|js|cjs)(?:\s|$)/;
const READONLY_HEADS = new Set([
	"ls", "cat", "grep", "egrep", "rg", "find", "head", "tail", "wc", "stat", "file", "pwd", "echo", "true", "sed",
	"sort", "uniq", "cut", "tr", "nl", "diff", "cmp", "basename", "dirname", "realpath", "readlink",
	"sha256sum", "sha1sum", "md5sum", "date", "jq", "od", "column", "comm", "paste", "fold", "seq", "expr", "which", "rev", "tac", "join", "base64",
]);
const DENY_TEXT = /(^|[/\\])\.env(\.|$)|secrets?|credential|密钥|my-info/i;
// 仅检查引号外字符：重定向、后台单个 &、反引号、$(、换行
const FORBIDDEN_UNQUOTED = /`|\$\(|(?<![<>])[<>](?![<>=])|(?<!&)&(?!&)|[\r\n]/;
const FIND_WRITE_FLAG = /\s-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b/;

function afterCwd(cwd, candidate) {
	const full = isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate);
	const rel = relative(cwd, full);
	const inside = rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
	return { full, rel, inside };
}

function assertWritable(target, api) {
	const cwd = api?.env?.cwd;
	if (!cwd) throw new Error("未配置会话工作目录，拒绝写入。");
	const { rel } = afterCwd(cwd, target);
	if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
		throw new Error(`只允许写入会话工作目录内（${target}）。`);
	}
	const segments = rel.split(sep).join("/").split("/");
	const inXtemp = segments[0] === "xtemp";
	const inKnowledge = segments[0] === "knowledge" && segments.length >= 2 && !segments.some((part) => /基座|基线/.test(part));
	if (!inXtemp && !inKnowledge) {
		throw new Error(`只允许写入 xtemp/ 或 knowledge/<玩法名>/（当前：${rel}）。`);
	}
}

function stripQuotes(value) {
	const text = String(value ?? "").trim();
	if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1);
	return text;
}

function headNameOf(segment) {
	const head = (segment.replace(SHELL_PREFIX, "").trim().split(/\s+/)[0] || "").replace(/\\/g, "/");
	return head.split("/").pop().replace(/\.exe$/i, "");
}

// 把引号内内容替换为空格，只保留引号外的 shell 语法字符
function unquotedSkeleton(text) {
	let out = "";
	let quote = null;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < text.length) { out += "  "; i++; continue; }
			if (ch === quote) { quote = null; out += " "; continue; }
			out += " ";
			continue;
		}
		if (ch === "'" || ch === '"') { quote = ch; out += " "; continue; }
		out += ch;
	}
	return out;
}

// 按引号外的 && ; | 或换行拆命令段
function splitSegments(text) {
	const parts = [];
	let buf = "";
	let quote = null;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			buf += ch;
			if (ch === "\\" && quote === '"' && i + 1 < text.length) { buf += text[++i]; continue; }
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') { quote = ch; buf += ch; continue; }
		if ((ch === "&" && text[i + 1] === "&") || ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
			if (ch === "&") i++;
			parts.push(buf);
			buf = "";
			continue;
		}
		buf += ch;
	}
	parts.push(buf);
	return parts.map((part) => part.trim()).filter(Boolean);
}

// 参数分词：尊重单/双引号（引号内空格、|、反斜杠都属同一个参数），返回 [{ text, quoted }]
function splitArgs(raw) {
	const out = [];
	let buf = "";
	let quote = null;
	let quoted = false;
	const push = () => { if (buf.length > 0 || quoted) { out.push({ text: buf, quoted }); buf = ""; quoted = false; } };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < raw.length) { buf += raw[++i]; continue; }
			if (ch === quote) { quote = null; continue; }
			buf += ch;
			continue;
		}
		if (ch === "'" || ch === '"') { quote = ch; quoted = true; continue; }
		if (/\s/.test(ch)) { push(); continue; }
		buf += ch;
	}
	push();
	return out;
}

// 只读命令的参数校验：路径参数不得越出 cwd（cd 之后以新 cwd 为准），不得命中敏感文件 deny 规则
function assertReadonlyArgs(segment, state, api) {
	const raw = segment.replace(SHELL_PREFIX, "").trim();
	const parts = splitArgs(raw).slice(1);
	const headName = headNameOf(raw);
	// grep/egrep/rg/sed 的第一个非选项参数是模式/脚本（可含 /、空格、$ 等），不是文件路径
	const TAKES_PATTERN = new Set(["grep", "egrep", "rg", "sed"]);
	let patternConsumed = false;
	let skipNextAsPattern = false;
	for (const { text: arg, quoted: wasQuoted } of parts) {
		if (!arg) continue;
		if (skipNextAsPattern) { skipNextAsPattern = false; continue; }
		if (arg === "-e" || arg === "--regexp" || arg === "-f" || arg === "--file" || arg.startsWith("--regexp=")) { skipNextAsPattern = true; continue; }
		if (arg.startsWith("-")) continue; // 选项（如 -n / -r / --include）
		if (arg === "/dev/null" || arg === "NUL" || arg === "nul") continue; // 丢弃输出用的特殊设备，不是越界路径
		if (DENY_TEXT.test(arg)) throw new Error(`Permission denied: 拒绝读取敏感路径：${arg}`);
		// 模式/脚本参数（grep/sed 首个非选项参数）跳过路径校验
		if (TAKES_PATTERN.has(headName) && !patternConsumed) { patternConsumed = true; continue; }
		// 带引号且含正则/管道/反斜杠转义的模式（如 grep "\|a\|b" 或 "a b"）不是路径参数，跳过路径校验
		if (wasQuoted && /[\\|]/.test(arg)) continue;
		if (arg.includes("..") || isAbsolute(arg) || /^[A-Za-z]:/.test(arg) || arg.includes("/") || arg.includes("\\")) {
			const resolved = isAbsolute(arg) ? resolve(arg) : resolve(state.cwd, arg);
			const { inside } = afterCwd(state.root, resolved);
			if (!inside) throw new Error(`Permission denied: 只读命令只能访问会话工作目录内路径：${arg}`);
			if (DENY_TEXT.test(resolved)) throw new Error(`Permission denied: 拒绝读取敏感路径：${arg}`);
		}
	}
	// 会写文件的选项/用法一律拒绝
	if (headName === "find" && FIND_WRITE_FLAG.test(raw)) throw new Error("Permission denied: find 不允许 -exec/-delete 等写操作。");
	if (headName === "sort" && /(?:^|\s)(?:-o|--output)(?:=|\s|$)/.test(raw)) throw new Error("Permission denied: sort 不允许 -o 写文件。");
	if (headName === "uniq" && parts.filter((part) => !part.text.startsWith("-")).length > 1) throw new Error("Permission denied: uniq 不允许指定输出文件。");
	if (headName === "date" && /(?:^|\s)(?:-s|--set)(?:\s|=|$)/.test(raw)) throw new Error("Permission denied: date 不允许 -s/--set 修改系统时间。");
	if (/^sed\b/.test(raw) && !/^sed\s+(?:-[A-Za-z]*n|--quiet|--silent)/.test(raw)) {
		throw new Error("Permission denied: sed 仅允许 -n 只读模式。");
	}
	return raw;
}

// cp 允许但受约束：源与目标都必须在会话工作目录内，目标必须落在可写前缀（xtemp/ 或 knowledge/<玩法名>/）
function assertCopySafe(body, state, api) {
	const cwd = state.cwd;
	const tokens = splitArgs(body).slice(1);
	const positional = [];
	let recursive = false;
	for (const { text } of tokens) {
		if (text.startsWith("-")) {
			if (/^-[rRfpain]+$/.test(text) || text === "--recursive" || text === "--force" || text === "--preserve") {
				if (/[rR]|recursive/.test(text)) recursive = true;
				continue;
			}
			throw new Error(`Permission denied: cp 仅支持 -r/-R/-f/-p/-a/-n 选项（收到 ${text}）。`);
		}
		positional.push(text);
	}
	if (positional.length !== 2) throw new Error("Permission denied: cp 只允许 <源> <目标> 两个参数。");
	const [source, dest] = positional;
	for (const arg of [source, dest]) {
		if (DENY_TEXT.test(arg)) throw new Error(`Permission denied: 拒绝访问敏感路径：${arg}`);
		const resolved = isAbsolute(arg) ? resolve(arg) : resolve(cwd, arg);
		const { inside } = afterCwd(state.root, resolved);
		if (!inside) throw new Error(`Permission denied: cp 只能在工作区内操作（${arg}）。`);
	}
	const fullDest = isAbsolute(dest) ? resolve(dest) : resolve(cwd, dest);
	const { rel: relDest } = afterCwd(state.root, fullDest);
	const segments = String(relDest).split(sep).join("/").split("/");
	if (segments.includes("..")) throw new Error("Permission denied: cp 目标不能越界。");
	const inXtemp = segments[0] === "xtemp";
	const inKnowledge = segments[0] === "knowledge" && segments.length >= 2 && !segments.some((part) => /基座|基线/.test(part));
	if (!inXtemp && !inKnowledge) throw new Error(`只允许写入 xtemp/ 或 knowledge/<玩法名>/（当前：${relDest}）。`);
	void fullDest; void recursive; void api;
}

// rm 允许但受约束：仅 -f（禁 -r/-R 递归），每个目标都必须在工作区内且落在可写前缀（xtemp/ 或 knowledge/<玩法名>/）
function assertRemoveSafe(body, state, api) {
	const tokens = splitArgs(body).slice(1);
	const targets = [];
	for (const { text } of tokens) {
		if (text === "-f" || text === "--force") continue;
		if (text.startsWith("-")) throw new Error(`Permission denied: rm 仅允许 -f 选项（收到 ${text}；不支持递归删除）。`);
		targets.push(text);
	}
	if (targets.length === 0) throw new Error("Permission denied: rm 需要指定文件路径。");
	for (const target of targets) {
		if (DENY_TEXT.test(target)) throw new Error(`Permission denied: 拒绝删除敏感路径：${target}`);
		if (/[*?]/.test(target)) throw new Error("Permission denied: rm 不允许通配符，请逐个指定文件。");
		const full = isAbsolute(target) ? resolve(target) : resolve(state.cwd, target);
		const { inside, rel } = afterCwd(state.root, full);
		if (!inside) throw new Error(`Permission denied: rm 只能删除会话工作区内文件（${target}）。`);
		const segments = String(rel).split(sep).join("/").split("/");
		if (segments.includes("..")) throw new Error("Permission denied: rm 目标不能越界。");
		const inXtemp = segments[0] === "xtemp";
		const inKnowledge = segments[0] === "knowledge" && segments.length >= 2 && !segments.some((part) => /基座|基线/.test(part));
		if (!inXtemp && !inKnowledge) throw new Error(`只允许删除 xtemp/ 或 knowledge/<玩法名>/ 下的文件（当前：${rel}）。`);
	}
	void api;
}

function assertSegment(segment, state, api) {
	const trimmed = segment.trim();
	if (!trimmed) return;
	const body = trimmed.replace(SHELL_PREFIX, "").trim();
	const cdMatch = body.match(/^cd\s+(.+)$/);
	if (cdMatch) {
		const target = stripQuotes(cdMatch[1]);
		const full = isAbsolute(target) ? resolve(target) : resolve(state.cwd, target);
		const { inside } = afterCwd(state.root, full);
		if (!inside) throw new Error(`Permission denied: cd 只能进入会话工作目录内（${target}）。`);
		state.cwd = full;
		return;
	}
	if (SCRIPT_PY.test(body) || SCRIPT_NODE.test(body)) {
		if (/\.\./.test(body)) throw new Error("Permission denied: 脚本路径不允许包含 ..");
		return;
	}
	// 版本探测类命令（无副作用）
	if (/^(?:python|python3|node)(?:\.exe)?\s+(?:--version|-V|-v)$/.test(body)) return;
	if (headNameOf(body) === "cp") {
		assertCopySafe(body, state, api);
		return;
	}
	if (headNameOf(body) === "rm") {
		assertRemoveSafe(body, state, api);
		return;
	}
	const headName = headNameOf(body);
	if (headName === "awk") {
		throw new Error("Permission denied: awk 不在白名单（可 system()/写文件，难以约束）。查看行区间请用 sed -n '90,260p file'；过滤请用 grep/sed/cut，或写脚本到 xtemp/tools/ 后用 run_project_script。");
	}
	if (READONLY_HEADS.has(headName)) {
		assertReadonlyArgs(body, state, api);
		return;
	}
	throw new Error(`Permission denied: shell 命令不在白名单（${trimmed.slice(0, 120)}）。可用：read / write / edit / list_workspace_files / run_project_script；只读命令 ls/cat/grep/find/head/tail/wc/sort/uniq/cut/tr 等（可用 && ; | 串联）；或 .opencode/skills、xtemp/tools 下的 python/node 脚本。`);
}

// 无害重定向：丢弃 stdout/stderr 到 /dev/null 或 2>&1，剥离后再做元字符与分段校验
function stripNullRedirects(text) {
	return text
		.replace(/[ \t]*(?:1|2)?>>?[ \t]*\/dev\/null\b/g, " ")
		.replace(/[ \t]*2>&1\b/g, " ");
}

function assertCommand(command, api) {
	if (api?.env?.cwd === undefined) throw new Error("未配置会话执行环境，拒绝运行命令。");
	const text = String(command ?? "").trim();
	if (!text) throw new Error("Permission denied: 命令为空。");
	// 明确提示内联代码：模型常用 python -c / node -e 查 JSON，被拒时给出替代做法（不做安全豁免）
	if (/(?:^|[\s;&|])(?:python|python3|node)(?:\.[\w]+)?\s+[^&|;]*(?:\s-c|\s-e)(?:\s|$)/.test(text)) {
		throw new Error("Permission denied: 不支持内联代码（python -c / node -e）。查看文件请用 read 工具；需要运行脚本请先把脚本写入 xtemp/tools/ 再用 run_project_script（scope=workspace）。");
	}
	const normalized = stripNullRedirects(text);
	if (FORBIDDEN_UNQUOTED.test(unquotedSkeleton(normalized))) {
		throw new Error("Permission denied: 命令包含不允许的 shell 元字符（重定向/后台执行/反引号/命令替换）。如需写文件或运行脚本请用 write / run_project_script。");
	}
	const rootCwd = resolve(api.env.cwd);
	const state = { root: rootCwd, cwd: rootCwd };
	for (const segment of splitSegments(normalized)) assertSegment(segment, state, api);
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
