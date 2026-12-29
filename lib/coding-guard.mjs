// CodingTools 护栏（conversation 级）：写入限定在会话工作目录的 xtemp/ 或 knowledge/ 子树；
// bash 允许白名单脚本命令（.opencode/skills / xtemp/tools / tool-web/scripts）与只读检索命令
// （ls/cat/grep/find/head/tail/wc/sort/uniq/cut/tr 等），命令段可用 && ; | 换行 串联；只读命令的路径参数
// 不得越出会话工作目录、不得读取 .env/secrets/.git 等敏感文件，不得重定向/后台执行/命令替换。
// 注意：引号内的字符（如 grep 模式 "<controller" / "a|b"）不参与元字符与分隔符判断。
// 路径基准 = 本次调用的执行环境 cwd（Harness env 由会话 agent.cwd 决定）。
import { isAbsolute, relative, resolve, sep } from "node:path";

const SHELL_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)*/;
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

function expandVars(text, state) {
	return String(text ?? "").replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
		const name = a || b;
		return Object.prototype.hasOwnProperty.call(state.vars || {}, name) ? state.vars[name] : m;
	});
}

function assertNoUnknownVars(value, what) {
	if (/\$(?:\{|[A-Za-z_])/.test(String(value))) {
		throw new Error(`Permission denied: 未知变量或不允许的变量写法（${what}）。请先在本条命令内把变量赋值为工作区内路径再使用。`);
	}
}

/** Git Bash 风格路径 /e/foo 转成 Windows 盘符路径 E:/foo。 */
function normalizePathText(value) {
	const s = String(value ?? "");
	const m = s.match(/^\/([A-Za-z])(?:\/|$)/);
	if (!m) return s;
	return `${m[1].toUpperCase()}:/${s.slice(m[0].length)}`;
}

function resolvePathArg(value, state) {
	const expanded = expandVars(value, state);
	assertNoUnknownVars(expanded, value);
	return normalizePathText(expanded);
}

/** 记录 shell/env 变量赋值：值不能含命令替换，指向路径时必须落在会话工作区内。 */
function assignVar(rawToken, state) {
	const match = String(rawToken ?? "").match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
	if (!match) return false;
	const name = match[1];
	const value = stripQuotes(match[2]);
	if (/[`\r\n]|\$\(/.test(value)) throw new Error("Permission denied: 变量赋值不允许包含命令替换或控制字符。");
	const expanded = expandVars(value, state);
	if (expanded && (isAbsolute(expanded) || expanded.includes("/") || expanded.includes("\\"))) {
		const full = isAbsolute(expanded) ? resolve(expanded) : resolve(state.cwd, expanded);
		const { inside } = afterCwd(state.root, full);
		if (!inside) throw new Error(`Permission denied: 变量 ${name} 只能指向会话工作区内路径（${value}）。`);
	}
	state.vars[name] = value;
	return true;
}

/** 只读 JSON 格式化/校验：python -m json.tool <工作区内文件>（不允许指定输出文件或 --in-place）。 */
function assertJsonToolCommand(body, state) {
	if (!/^(?:python|python3)(?:\.exe)?(?:\s+(?:-X\s+\w+|-X\w+|-B|-u|-E|--?[\w-]+))*\s+-m\s+json\.tool(?:\s|$)/.test(body)) return false;
	const after = body.replace(/^(?:python|python3)(?:\.exe)?(?:\s+(?:-X\s+\w+|-X\w+|-B|-u|-E|--?[\w-]+))*\s+-m\s+json\.tool/, "").trim();
	if (!after) throw new Error("Permission denied: python -m json.tool 需要指定工作区内的一个 JSON 文件。");
	const args = splitArgs(after);
	const files = [];
	for (const { text } of args) {
		if (text === "--json-lines") continue;
		if (text.startsWith("-")) throw new Error(`Permission denied: python -m json.tool 仅支持 --json-lines 选项（收到 ${text}）。`);
		files.push(text);
	}
	if (files.length !== 1) throw new Error("Permission denied: python -m json.tool 只允许校验一个输入文件，不允许输出文件参数。");
	const file = resolvePathArg(files[0], state);
	if (file.includes("..")) throw new Error("Permission denied: json.tool 路径不允许包含 ..。");
	if (DENY_TEXT.test(file)) throw new Error(`Permission denied: 拒绝读取敏感路径：${file}`);
	const full = isAbsolute(file) ? resolve(file) : resolve(state.cwd, file);
	const { inside } = afterCwd(state.root, full);
	if (!inside) throw new Error(`Permission denied: json.tool 只能读取会话工作目录内文件（${file}）。`);
	return true;
}

/** 解析脚本命令（python/node + 选项 + 脚本路径），脚本必须位于受信任目录。 */
function assertScriptCommand(body, state) {
	const match = body.match(/^(python|python3|node)(?:\.exe)?((?:\s+(?:-X\s+\w+|-X\w+|-B|-u|-E|--?[\w-]+))*)\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s|$)/);
	if (!match) return false;
	const head = match[1];
	const script = match[3] || match[4] || match[5] || "";
	if (head === "node") {
		if (!/\.(?:mjs|js|cjs)$/.test(script)) return false;
	} else if (!/\.py$/.test(script)) {
		return false;
	}
	const expanded = resolvePathArg(script, state);
	if (expanded.includes("..")) throw new Error("Permission denied: 脚本路径不允许包含 ..");
	const full = isAbsolute(expanded) ? resolve(expanded) : resolve(state.cwd, expanded);
	const { inside, rel } = afterCwd(state.root, full);
	if (!inside) throw new Error(`Permission denied: 脚本必须位于会话工作区内（${expanded}）。`);
	const relPosix = rel.split(sep).join("/");
	if (/^(?:\.opencode\/skills|xtemp\/tools|tool-web\/scripts)\//.test(relPosix)) return true;
	throw new Error(`Permission denied: 仅允许运行 .opencode/skills、xtemp/tools、tool-web/scripts 下的脚本（${expanded}）。`);
}

/** mkdir 允许但受约束：目标必须落在可写前缀（xtemp/ 或 knowledge/<玩法名>/）。 */
function assertMkdirSafe(body, state, api) {
	const tokens = splitArgs(body).slice(1);
	const targets = [];
	for (const { text } of tokens) {
		if (text === "-p" || text === "--parents") continue;
		if (text.startsWith("-")) throw new Error(`Permission denied: mkdir 仅支持 -p 选项（收到 ${text}）。`);
		targets.push(text);
	}
	if (!targets.length) throw new Error("Permission denied: mkdir 需要指定目录。");
	for (const target of targets) {
		if (/[*?]/.test(target)) throw new Error("Permission denied: mkdir 不允许通配符。");
		const expanded = resolvePathArg(target, state);
		if (DENY_TEXT.test(expanded)) throw new Error(`Permission denied: 拒绝访问敏感路径：${expanded}`);
		const full = isAbsolute(expanded) ? resolve(expanded) : resolve(state.cwd, expanded);
		const { inside, rel } = afterCwd(state.root, full);
		if (!inside) throw new Error(`Permission denied: mkdir 只能在工作区内操作（${target}）。`);
		const segments = String(rel).split(sep).join("/").split("/");
		if (segments.includes("..")) throw new Error("Permission denied: mkdir 目标不能越界。");
		const inXtemp = segments[0] === "xtemp";
		const inKnowledge = segments[0] === "knowledge" && segments.length >= 2 && !segments.some((part) => /基座|基线/.test(part));
		if (!inXtemp && !inKnowledge) throw new Error(`只允许创建 xtemp/ 或 knowledge/<玩法名>/ 下的目录（当前：${rel}）。`);
	}
	void api;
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
		assertNoUnknownVars(arg, arg);
		const fsArg = normalizePathText(arg);
		if (fsArg.includes("..") || isAbsolute(fsArg) || /^[A-Za-z]:/.test(fsArg) || fsArg.includes("/") || fsArg.includes("\\")) {
			const resolved = isAbsolute(fsArg) ? resolve(fsArg) : resolve(state.cwd, fsArg);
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
	const [rawSource, rawDest] = positional;
	const source = resolvePathArg(rawSource, state);
	const dest = resolvePathArg(rawDest, state);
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
	for (const rawTarget of targets) {
		const target = resolvePathArg(rawTarget, state);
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
	// 记录前置变量赋值（KEY=VAL cmd），并剥掉它们
	const prefix = trimmed.match(SHELL_PREFIX)?.[0] || "";
	if (prefix) {
		let restPrefix = prefix.trim();
		const assignRe = /^([A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*))(?:\s+|$)/;
		for (let m = restPrefix.match(assignRe); m; m = restPrefix.match(assignRe)) {
			assignVar(m[1], state);
			restPrefix = restPrefix.slice(m[0].length);
		}
	}
	let body = trimmed.replace(SHELL_PREFIX, "").trim();
	if (!body) return;
	// 纯赋值 / export / 多赋值段（如 R="xtemp/..."; export TEMP=... TMP=...）
	const tokens = splitArgs(body);
	if (tokens.length && tokens[0].text === "export") {
		if (tokens.length < 2 || !tokens.slice(1).every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text))) {
			throw new Error("Permission denied: export 仅支持变量赋值（export KEY=VALUE）。");
		}
		for (const t of tokens.slice(1)) assignVar(t.text, state);
		return;
	}
	if (tokens.length && tokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text))) {
		for (const t of tokens) assignVar(t.text, state);
		return;
	}
	// env 前缀：env KEY=VALUE ... <白名单命令>（去掉前缀并记录变量供本段路径校验）
	if (/^env(?:\s|$)/.test(body)) {
		let rest = body.replace(/^env\s+/, "");
		let count = 0;
		const assignRe = /^([A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*))\s+/;
		for (let m = rest.match(assignRe); m; m = rest.match(assignRe)) {
			assignVar(m[1], state);
			rest = rest.slice(m[0].length);
			count++;
		}
		if (count === 0 || !rest.trim()) throw new Error("Permission denied: env 仅支持 KEY=VALUE 前缀后接白名单命令。");
		body = rest.trim();
	}
	const expandedBody = expandVars(body, state);
	const cdMatch = expandedBody.match(/^cd\s+(.+)$/);
	if (cdMatch) {
		const target = resolvePathArg(stripQuotes(cdMatch[1]), state);
		const full = isAbsolute(target) ? resolve(target) : resolve(state.cwd, target);
		const { inside } = afterCwd(state.root, full);
		if (!inside) throw new Error(`Permission denied: cd 只能进入会话工作目录内（${target}）。`);
		state.cwd = full;
		return;
	}
	if (assertJsonToolCommand(expandedBody, state)) return;
	if (assertScriptCommand(expandedBody, state)) return;
	// 版本探测类命令（无副作用）
	if (/^(?:python|python3|node)(?:\.exe)?\s+(?:--version|-V|-v)$/.test(expandedBody)) return;
	const headName = headNameOf(expandedBody);
	if (headName === "mkdir") {
		assertMkdirSafe(expandedBody, state, api);
		return;
	}
	if (headName === "cp") {
		assertCopySafe(expandedBody, state, api);
		return;
	}
	if (headName === "rm") {
		assertRemoveSafe(expandedBody, state, api);
		return;
	}
	if (headName === "awk") {
		throw new Error("Permission denied: awk 不在白名单（可 system()/写文件，难以约束）。查看行区间请用 sed -n '90,260p file'；过滤请用 grep/sed/cut，或写脚本到 xtemp/tools/ 后用 run_project_script。");
	}
	if (READONLY_HEADS.has(headName)) {
		assertReadonlyArgs(expandedBody, state, api);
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
	if (/(?:^|[\s;&|])(?:python|python3|node)(?:\.[\w]+)?\s+(?:[^\s;&|]+\s+)*-(?:c|e)(?:\s|$)/.test(text)) {
		throw new Error("Permission denied: 不支持内联代码（python -c / node -e）。查看文件请用 read 工具；需要运行脚本请先把脚本写入 xtemp/tools/ 再用 run_project_script（scope=workspace）。");
	}
	const normalized = stripNullRedirects(text);
	if (FORBIDDEN_UNQUOTED.test(unquotedSkeleton(normalized))) {
		throw new Error("Permission denied: 命令包含不允许的 shell 元字符（重定向/后台执行/反引号/命令替换）。如需写文件或运行脚本请用 write / run_project_script。");
	}
	const rootCwd = resolve(api.env.cwd);
	const state = { root: rootCwd, cwd: rootCwd, vars: {} };
	// 支持简单单层循环 for VAR in v1 v2; do <白名单命令段>; done（逐值展开变量并校验循环体）
	const forMatch = normalized.match(/^\s*for\s+([A-Za-z_]\w*)\s+in\s+([^;]+?)\s*;\s*do\s+([\s\S]*?)\s*;\s*done\s*$/);
	if (forMatch) {
		const [, varName, valuesRaw, bodyRaw] = forMatch;
		const values = valuesRaw.trim().split(/\s+/).filter(Boolean);
		if (!values.length) throw new Error("Permission denied: for 循环需要至少一个取值。");
		for (const val of values) {
			if (/[;&|<>`()$\r\n]/.test(val)) throw new Error(`Permission denied: for 循环取值包含不允许的字符（${val}）。`);
			const iterState = { root: rootCwd, cwd: state.cwd, vars: { ...state.vars, [varName]: val } };
			for (const segment of splitSegments(bodyRaw)) assertSegment(segment, iterState, api);
		}
		return;
	}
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
