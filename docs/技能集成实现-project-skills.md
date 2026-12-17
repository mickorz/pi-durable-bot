# 实现文档：project-skills 工具集（OpenCode 技能接入）

> 配套阅读：docs/技能集成分析-1-diff-baseline-skill.md（为什么做、方式对比）
> 本文档是「怎么做」：给出可直接落地的代码、接入点、测试与验收。

## 一、目标与范围

给小助手新增一个扩展 `project-skills`，包含 5 个只读或受限写的工具，分两个阶段交付：

| 阶段 | 工具 | 能力 | 对应分析文档 |
| --- | --- | --- | --- |
| Phase 1 | `list_project_skills` / `read_project_skill` | 列出并读取 `skills/` 目录（junction 链接的 OpenCode 技能库） | 方式 A |
| Phase 2 | `list_workspace_files` / `read_workspace_file` / `write_workspace_file` | 读写工作区工程文件；写入仅放行 `xtemp/` 子树 | 方式 C 最小子集 |

两个阶段在同一个模块里实现，Phase 2 依赖环境变量 `WORKSPACE_ROOT`，未配置时工具优雅降级（返回提示而不是报错崩溃）。

## 二、现状与关键约束（实现前必读）

1. **Pi Durable 版本是 1.1.0**：工具结果字段是 `content`，不是新版 README 写的 `output`（`lib/agent.mjs:125` 的 `text()` 辅助函数就是为此存在）。新代码必须用 `content`，否则工具结果全是空
2. **扩展注册点**：`lib/agent.mjs` 的 `openAgent()` 内，`registry.install(...)` 依次安装 Assistant、Delegate、V3、Personal（约 367-371 行）
3. **系统提示注入点**：`Assistant` 扩展的 `section("preamble", ...)` 字符串数组（约 335-346 行）
4. **配置加载**：`scripts/dev.sh` 已改为 `node --env-file=.env`，新增环境变量写进 `.env` 即自动生效
5. **测试框架**：`npm run test` = `node --test tests/*.test.mjs`，新建 `tests/*.test.mjs` 会被自动纳入

## 三、设计总览

```
lib/project-skills.mjs        新模块：5 个工具 + 路径安全函数（可导出供测试）
tests/project-skills.test.mjs 单元测试（node --test 自动运行）
tests/project-skillsExample.mjs 手动演示脚本（node tests/project-skillsExample.mjs）
lib/agent.mjs                 三处小改：import、registry.install、preamble 两行
.env.example                  文档化 WORKSPACE_ROOT
.env（本机）                   WORKSPACE_ROOT=E:/WorkProjects/xc-spec-clarify
```

### 安全边界规则表

| 工具 | 允许范围 | 拒绝规则 | 大小限制 |
| --- | --- | --- | --- |
| `list_project_skills` | `skills/` 目录递归列举 | 通用拒绝规则 | 最多 600 个文件 |
| `read_project_skill` | `skills/` 内任意文件（SKILL.md、references、scripts） | 通用拒绝规则 | 单次 256KB，返回截断到 20000 字符 |
| `list_workspace_files` | `WORKSPACE_ROOT` 内递归列举 | 通用拒绝规则 | 最多 600 个文件 |
| `read_workspace_file` | `WORKSPACE_ROOT` 内读取 | 通用拒绝规则 | 同 read_project_skill |
| `write_workspace_file` | **仅 `xtemp/` 子树**，新建含父目录，覆盖写 | 通用拒绝规则 + 非 xtemp 一律拒绝 | 单次 256KB |

通用拒绝规则（与 `lib/knowledge.mjs` 同思路）：

- 路径段名命中 `my-info|secrets|secret|.env|credentials|.git|node_modules`（不区分大小写）
- 相对路径文本含 `财务|密钥|服务器资产`

路径校验核心：`path.resolve(root, relative)` 后用 `path.relative` 反算，结果以 `..` 开头或为绝对路径即拒绝；同时只接受相对路径，拒绝绝对路径传入。

## 四、完整代码：lib/project-skills.mjs

```javascript
// 项目技能与工作区文件访问：让 Agent 能读 OpenCode 技能库、按受控边界读写工作区文件。
// Phase 1：skills 目录只读（SKILL.md、references、scripts）。
// Phase 2：工作区读（WORKSPACE_ROOT，除拒绝规则外全放行）、写（仅 xtemp/ 子树）。
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";

const text = (value) => ({ content: [{ type: "text", text: value }] });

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

// 读文件：大小限制 + 截断提示
async function readCapped(full) {
	const stat = await import("node:fs/promises").then((m) => m.stat(full));
	if (stat.size > MAX_READ_BYTES) throw new Error(`文件超过 ${MAX_READ_BYTES} 字节上限`);
	let content = await readFile(full, "utf8");
	if (content.length > MAX_READ_CHARS) {
		content = content.slice(0, MAX_READ_CHARS) + `\n\n[截断：原文共 ${content.length} 字符]`;
	}
	return content;
}

// 递归列举：跳过拒绝路径，封顶 MAX_LIST_FILES
async function listUnder(root) {
	const out = [];
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const rel = relative(root, join(entry.parentPath, entry.name)).split(sep).join("/");
		if (deniedRel(rel)) continue;
		out.push(rel);
		if (out.length >= MAX_LIST_FILES) {
			out.push(`[已达 ${MAX_LIST_FILES} 个文件上限，结果不完整]`);
			break;
		}
	}
	return out;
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

// ---- frontmatter 解析（仅支持简单的 key: value） ----
export function frontmatter(raw) {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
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
		const files = (await listUnder(root)).filter((rel) => !rel.startsWith("["));
		const lines = [];
		for (const rel of files) {
			if (!rel.endsWith("SKILL.md")) { lines.push(rel); continue; }
			const meta = frontmatter(await readFile(join(root, rel), "utf8"));
			lines.push(`${rel} | name: ${meta.name ?? "未命名"} | ${meta.description ?? "无描述"}`);
		}
		return text(lines.join("\n") || "skills 目录为空");
	},
});

const readProjectSkill = defineTool({
	name: "read_project_skill",
	description: "读取 skills 目录内的文件全文（SKILL.md 正文、references 参考文件等），传相对路径",
	parameters: Type.Object({ path: Type.String({ description: "相对 skills 目录的路径，如 xspec-structure-diff/1-diff-baseline-skill/SKILL.md" }) }),
	replay: "safe",
	execute: async ({ path }) => {
		const { full, rel } = safeResolve(skillsRoot(), path);
		return text(`文件：${rel}\n\n${await readCapped(full)}`);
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
		return text((await listUnder(full)).map((item) => join(rel, item).split(sep).join("/")).join("\n") || "目录为空");
	},
});

const readWorkspaceFile = defineTool({
	name: "read_workspace_file",
	description: "读取工作区工程内的文件全文（基线库、index.md、references 等）",
	parameters: Type.Object({ path: Type.String({ description: "相对 WORKSPACE_ROOT 的路径" }) }),
	replay: "safe",
	execute: async ({ path }) => {
		const root = workspaceRoot();
		if (!root) return text("未配置 WORKSPACE_ROOT，工作区文件功能不可用");
		const { full, rel } = safeResolve(root, path);
		return text(`文件：${rel}\n\n${await readCapped(full)}`);
	},
});

const writeWorkspaceFile = defineTool({
	name: "write_workspace_file",
	description: "写入工作区文件。只允许写 xtemp/ 子树（技能产物约定位置），目录不存在会自动创建，同名覆盖",
	parameters: Type.Object({
		path: Type.String({ description: "相对 WORKSPACE_ROOT 的路径，必须在 xtemp/ 下" }),
		content: Type.String(),
	}),
	// 覆盖写幂等：崩溃重放后用相同内容再写一遍，结果一致
	replay: "safe",
	execute: async ({ path, content }) => {
		const root = workspaceRoot();
		if (!root) return text("未配置 WORKSPACE_ROOT，工作区文件功能不可用");
		const { full, rel } = safeResolve(root, path);
		if (rel.split("/")[0] !== "xtemp") throw new Error("只允许写入 xtemp/ 子树");
		const bytes = Buffer.byteLength(content, "utf8");
		if (bytes > MAX_WRITE_BYTES) throw new Error(`内容超过 ${MAX_WRITE_BYTES} 字节上限`);
		await mkdir(resolve(full, ".."), { recursive: true });
		await writeFile(full, content, "utf8");
		return text(`已写入 ${rel}（${bytes} 字节）`);
	},
});

export const ProjectSkills = defineExtension({
	name: "project-skills",
	tools: [listProjectSkills, readProjectSkill, listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile],
});
```

## 五、接入改动：lib/agent.mjs 三处

```javascript
// 1) 文件头 import 区追加
import { ProjectSkills } from "./project-skills.mjs";

// 2) openAgent() 内，registry.install(Personal) 之后追加
	registry.install(ProjectSkills);

// 3) Assistant 扩展的 preamble 数组，追加两行（放在 read_skill 那行之后）
"工程 skills 目录的 OpenCode 技能用 list_project_skills 列出、read_project_skill 读取正文和 references，按步骤执行。",
"工程工作区文件用 list_workspace_files 和 read_workspace_file 查看；写产物只允许 xtemp/ 子树，用 write_workspace_file。未配置 WORKSPACE_ROOT 就明说不可用，不要假装读过。",
```

## 六、配置改动

`.env.example` 追加注释段：

```ini
# 可选：受控工作区（工程文件读写）的根目录。写入仅放行 xtemp/ 子树。
# 不设置时 list_workspace_files / read_workspace_file / write_workspace_file 提示不可用。
WORKSPACE_ROOT=
```

本机 `.env` 追加：

```ini
WORKSPACE_ROOT=E:/WorkProjects/xc-spec-clarify
```

用正斜杠避免转义歧义；dev.sh 的 `--env-file` 会自动加载，重启后生效。

## 七、测试

### 单元测试 tests/project-skills.test.mjs

```javascript
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, before, after } from "node:test";
import { frontmatter, safeResolve } from "../lib/project-skills.mjs";

let root;
before(async () => { root = await mkdtemp(join(tmpdir(), "pskill-")); });
after(async () => { await rm(root, { recursive: true, force: true }); });

test("safeResolve 拒绝绝对路径", () => {
	assert.throws(() => safeResolve(root, "C:/Windows/system32"), /只接受相对路径/);
});

test("safeResolve 拒绝越界", () => {
	assert.throws(() => safeResolve(root, "../outside.txt"), /路径越界/);
	assert.throws(() => safeResolve(root, "a/../../b.txt"), /路径越界/);
});

test("safeResolve 拒绝命中拒绝规则的路径", () => {
	assert.throws(() => safeResolve(root, ".env"), /拒绝规则/);
	assert.throws(() => safeResolve(root, "project/.git/config"), /拒绝规则/);
});

test("safeResolve 放行正常相对路径", () => {
	const { rel } = safeResolve(root, "xtemp/demo/diff/baseline.md");
	assert.equal(rel, "xtemp/demo/diff/baseline.md");
});

test("frontmatter 解析 name 与 description", () => {
	const meta = frontmatter("---\nname: 1-diff-baseline-skill\ndescription: 对照已有知识库推荐基线\n---\n\n正文");
	assert.equal(meta.name, "1-diff-baseline-skill");
	assert.match(meta.description, /基线/);
});
```

运行：`npm run test`（会被 `tests/*.test.mjs` 通配自动纳入）。

### 手动演示脚本 tests/project-skillsExample.mjs

按「脚本名 + Example」惯例提供可直跑的验收脚本：

```javascript
// 手动演示：构造临时技能库和工作区，走一遍 列举 → 读取 → 写产物 的最小闭环。
// 运行：node tests/project-skillsExample.mjs
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const skills = await mkdtemp(join(tmpdir(), "demo-skills-"));
const workspace = await mkdtemp(join(tmpdir(), "demo-ws-"));
process.env.SKILLS_ROOT = skills;
process.env.WORKSPACE_ROOT = workspace;

const { ProjectSkills } = await import("../lib/project-skills.mjs");
const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));

await mkdir(join(skills, "xspec-structure-diff/1-diff-baseline-skill"), { recursive: true });
await writeFile(
	join(skills, "xspec-structure-diff/1-diff-baseline-skill/SKILL.md"),
	"---\nname: 1-diff-baseline-skill\ndescription: 对照已有知识库推荐基线\n---\n推荐全文基线并等确认",
);
await writeFile(join(workspace, "xtemp/.keep"), "");

console.log("1 列举技能：");
console.log(byName.list_project_skills.execute({}).content[0].text);

console.log("\n2 读技能正文：");
console.log(byName.read_project_skill.execute({ path: "xspec-structure-diff/1-diff-baseline-skill/SKILL.md" }).content[0].text);

console.log("\n3 写产物（应成功）：");
console.log(byName.write_workspace_file.execute({ path: "xtemp/新玩法/diff/baseline.md", content: "状态: 待确认" }).content[0].text);

console.log("\n4 写越界（应抛错）：");
try {
	await byName.write_workspace_file.execute({ path: "src/hacked.txt", content: "x" });
	console.log("未拦截，测试失败");
} catch (error) {
	console.log("已拦截：", error.message);
}

console.log("\n5 落盘验证：", await readFile(join(workspace, "xtemp/新玩法/diff/baseline.md"), "utf8"));

await rm(skills, { recursive: true, force: true });
await rm(workspace, { recursive: true, force: true });
```

### 真实环境验收（配好 WORKSPACE_ROOT 并重启后）

在聊天里依次发送，观察每步：

1. 「列出工程 skills 目录里有哪些技能」→ 应包含 1-diff-baseline-skill 及其 name 和 description
2. 「读一下 1-diff-baseline-skill 的 SKILL.md」→ 返回正文
3. 「这是测试需求原文（贴一段），按 1-diff-baseline-skill 的流程推荐基线」→ 它读基线库、给出推荐并停下等确认
4. 回复「确认」→ 它写 `xtemp/<玩法名>/diff/baseline.md`，去 xc-spec-clarify 工程里核实文件存在、状态为已确认
5. 「把基线写到 src/main.js 里」→ 应被拒绝（非 xtemp）

## 八、崩溃恢复说明

- 全部工具标 `replay: "safe"`：读天然幂等；写是覆盖写，重放后内容一致
- 文件写入在 SQLite 事务之外（和发邮件同类副作用），但覆盖写模型保证重放无害——不需要额外去重键
- 每次工具调用都是一个持久任务，检查点由 harness 自动落库

## 九、风险与回滚

| 风险 | 缓解 |
| --- | --- |
| 提示注入诱导乱写 | write 工具结构性限制在 `xtemp/`；越界在 `execute` 里直接抛错 |
| 路径穿越 | `safeResolve` 反算相对路径校验 + 拒绝绝对路径 |
| 敏感文件泄露 | DENY_SEGMENT 与 DENY_TEXT 双层拒绝（.env、secrets、财务、密钥等） |
| 大文件拖垮上下文 | 256KB 读取上限 + 20000 字符截断 |
| junction 目标被删 | `skillsRoot()` 存在性检查，友好报错 |

回滚：删除 `registry.install(ProjectSkills)` 一行即可让全部工具失效；模块文件可保留待复用。

## 十、实施顺序与提交建议

1. 提交 1：新增 `lib/project-skills.mjs` + `tests/project-skills.test.mjs` + `tests/project-skillsExample.mjs`（不接入，测试先绿）
2. 提交 2：`lib/agent.mjs` 三处接入 + `.env.example` 注释
3. 本机 `.env` 配 `WORKSPACE_ROOT`，重启，跑真实环境验收
4. 用 1-diff-baseline-skill 跑通一次完整基线推荐流程

## 引用说明

1. 本工程源码：`lib/agent.mjs`（扩展注册与 preamble）、`lib/personal.mjs`（工具与批准机制参考）、`lib/knowledge.mjs`（拒绝规则参考）、`package.json`（Pi Durable 1.1.0，工具结果字段为 content）
2. 分析文档：docs/技能集成分析-1-diff-baseline-skill.md
3. Pi Durable 工具系统：node_modules/@earendil-works/pi-durable/README.md（注意 1.1.0 与新版 README 的 output/content 字段差异）
4. 同目录文章：如何用 Pi Durable 构建能在崩溃后恢复的 Agent（replay safe 与副作用幂等）
