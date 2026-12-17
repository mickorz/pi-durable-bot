// project-skills 单元测试：纯函数层（safeResolve、frontmatter）与真实路径逃逸拦截。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { frontmatter, safeResolve } from "../lib/project-skills.mjs";

test("list_workspace_files 剪枝拒绝目录且不深入符号链接目录", async () => {
	const ws = await mkdtemp(join(tmpdir(), "pskill-ws-"));
	try {
		// node_modules 深层大目录应被剪枝：里面的文件不应出现在结果里
		await mkdir(join(ws, "node_modules/pkg/dist/deep"), { recursive: true });
		await writeFile(join(ws, "node_modules/pkg/dist/deep/index.js"), "x");
		await mkdir(join(ws, "src"), { recursive: true });
		await writeFile(join(ws, "src/main.js"), "x");
		// 符号链接目录不深入：指向 ws 外的目标内容不应被列出
		const outside = await mkdtemp(join(tmpdir(), "pskill-out-"));
		await writeFile(join(outside, "leak.txt"), "x");
		try {
			await symlink(outside, join(ws, "extlink"), "junction");
		} catch {
			await symlink(outside, join(ws, "extlink"), "dir");
		}
		process.env.WORKSPACE_ROOT = ws;
		const { ProjectSkills } = await import("../lib/project-skills.mjs");
		const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));
		const listed = (await byName.list_workspace_files.execute({})).content[0].text;
		assert.match(listed, /src\/main\.js/);
		assert.doesNotMatch(listed, /node_modules/);
		assert.doesNotMatch(listed, /leak\.txt/);
	} finally {
		await rm(ws, { recursive: true, force: true });
	}
});

test("read_workspace_file 按 line 分段读长文件并给出续读提示", async () => {
	const ws = await mkdtemp(join(tmpdir(), "pskill-lines-"));
	try {
		const body = Array.from({ length: 40 }, (_, index) => `第${index + 1}行内容`).join("\n");
		await writeFile(join(ws, "long.md"), body);
		process.env.WORKSPACE_ROOT = ws;
		const { ProjectSkills } = await import("../lib/project-skills.mjs");
		const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));
		const page = (await byName.read_workspace_file.execute({ path: "long.md", line: 31 })).content[0].text;
		assert.match(page, /自第 31 行起，全文共 40 行/);
		assert.match(page, /第31行内容/);
		assert.doesNotMatch(page, /第1行内容/);
		// 超出行数时空结果并明示读完
		const past = (await byName.read_workspace_file.execute({ path: "long.md", line: 99 })).content[0].text;
		assert.match(past, /已超出全文共 40 行/);
	} finally {
		await rm(ws, { recursive: true, force: true });
	}
});

let root;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "pskill-"));
	// 失败日志统一隔离到临时目录，避免单测污染工程 data/
	process.env.DATA_DIR = join(root, "data");
});
after(async () => { await rm(root, { recursive: true, force: true }); });

test("safeResolve 拒绝绝对路径（用平台无关的绝对路径构造）", () => {
	assert.throws(() => safeResolve(root, join(root, "outside.txt")), /只接受相对路径/);
});

test("safeResolve 拒绝越界", () => {
	assert.throws(() => safeResolve(root, "../outside.txt"), /路径越界/);
	assert.throws(() => safeResolve(root, "a/../../b.txt"), /路径越界/);
});

test("safeResolve 拒绝命中拒绝规则的路径", () => {
	assert.throws(() => safeResolve(root, ".env"), /拒绝规则/);
	assert.throws(() => safeResolve(root, "project/.git/config"), /拒绝规则/);
	assert.throws(() => safeResolve(root, "node_modules/pkg/index.js"), /拒绝规则/);
	assert.throws(() => safeResolve(root, "docs/财务说明.md"), /拒绝规则/);
});

test("safeResolve 放行正常相对路径", () => {
	const { rel } = safeResolve(root, "xtemp/demo/diff/baseline.md");
	assert.equal(rel, "xtemp/demo/diff/baseline.md");
});

test("frontmatter 解析 name 与 description，容忍 BOM 与 CRLF", () => {
	const meta = frontmatter("---\nname: 1-diff-baseline-skill\ndescription: 对照已有知识库推荐基线\n---\n\n正文");
	assert.equal(meta.name, "1-diff-baseline-skill");
	assert.match(meta.description, /基线/);
	const crlf = frontmatter("\uFEFF---\r\nname: 甲\r\ndescription: 乙\r\n---\r\n正文");
	assert.equal(crlf.name, "甲");
	assert.equal(crlf.description, "乙");
});

test("frontmatter 无 frontmatter 时返回空对象", () => {
	assert.deepEqual(frontmatter("没有 frontmatter 的正文"), {});
});

test("工具经真实路径拦截 junction 或符号链接逃逸", async () => {
	// 结构：root/real/outside.txt 与 root/ws/xtemp/link（junction，失败则退化为符号链接）指向 real
	await mkdir(join(root, "real"), { recursive: true });
	await mkdir(join(root, "ws", "xtemp"), { recursive: true });
	await writeFile(join(root, "real", "outside.txt"), "机密");
	const link = join(root, "ws", "xtemp", "link");
	try {
		await symlink(join(root, "real"), link, "junction");
	} catch {
		await symlink(join(root, "real"), link, "dir");
	}
	process.env.SKILLS_ROOT = root;
	process.env.WORKSPACE_ROOT = join(root, "ws");
	const { ProjectSkills } = await import("../lib/project-skills.mjs");
	const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));

	// 文本层放行（xtemp/link/outside.txt 是合法相对路径），真实路径层必须拦住读写
	await assert.rejects(
		() => byName.read_workspace_file.execute({ path: "xtemp/link/outside.txt" }),
		/符号链接|真实路径/,
	);
	await assert.rejects(
		() => byName.write_workspace_file.execute({ path: "xtemp/link/hack.txt", content: "x" }),
		/符号链接|真实路径/,
	);

	// 正常路径读写不受影响
	await writeFile(join(root, "ws", "normal.txt"), "正常内容");
	const read = await byName.read_workspace_file.execute({ path: "normal.txt" });
	assert.match(read.content[0].text, /正常内容/);
});

test("write_workspace_file 放行 knowledge 玩法目录并保护基线库", async () => {
	const ws = await mkdtemp(join(tmpdir(), "pskill-know-"));
	try {
		process.env.WORKSPACE_ROOT = ws;
		const { ProjectSkills } = await import("../lib/project-skills.mjs");
		const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));
		// 玩法目录可写
		const ok = await byName.write_workspace_file.execute({ path: "knowledge/曲靖飞小鸡麻将/ST-005-发牌.md", content: "# ST-005 发牌" });
		assert.match(ok.content[0].text, /已写入 knowledge\/曲靖飞小鸡麻将/);
		// 基座、基线目录拒绝
		await assert.rejects(
			() => byName.write_workspace_file.execute({ path: "knowledge/云南麻将基座/ST-005-发牌.md", content: "x" }),
			/受保护/,
		);
		await assert.rejects(
			() => byName.write_workspace_file.execute({ path: "knowledge/通用基线/a.md", content: "x" }),
			/受保护/,
		);
		// knowledge 根下散文件拒绝（必须两层）
		await assert.rejects(
			() => byName.write_workspace_file.execute({ path: "knowledge/loose.md", content: "x" }),
			/只允许写入/,
		);
		// xtemp 仍可写
		const keep = await byName.write_workspace_file.execute({ path: "xtemp/keep.txt", content: "x" });
		assert.match(keep.content[0].text, /已写入 xtemp/);
	} finally {
		await rm(ws, { recursive: true, force: true });
	}
});

test("run_project_script 拒绝 scripts 以外的路径与非 js 文件", async () => {
	const ws = await mkdtemp(join(tmpdir(), "pskill-run-"));
	try {
		process.env.WORKSPACE_ROOT = ws;
		process.env.SKILLS_ROOT = ws; // 复用同一目录当技能根，便于构造越权路径
		await mkdir(join(ws, "scripts"), { recursive: true });
		await writeFile(join(ws, "scripts", "ok.js"), "console.log('脚本输出', process.cwd() === process.env.WORKSPACE_ROOT);");
		await writeFile(join(ws, "outside.js"), "console.log('x');");
		await writeFile(join(ws, "scripts", "run.cmd"), "echo x");
		await writeFile(join(ws, "scripts", "hello.py"), "import sys, os\nprint('py 脚本输出', sys.version_info[0], os.path.basename(os.getcwd()))");
		await writeFile(join(ws, "scripts", "mod.mjs"), "import os from 'node:os';\nconsole.log('mjs 输出', typeof os.homedir === 'function');");
		const { ProjectSkills } = await import("../lib/project-skills.mjs");
		const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));
		await assert.rejects(
			() => byName.run_project_script.execute({ path: "outside.js" }),
			/scripts 目录/,
		);
		await assert.rejects(
			() => byName.run_project_script.execute({ path: "scripts/run.cmd" }),
			/只允许运行/,
		);
		const ok = await byName.run_project_script.execute({ path: "scripts/ok.js" });
		const text = ok.content[0].text;
		assert.match(text, /退出码 0/);
		assert.match(text, /脚本输出 true/); // cwd 必须是工作区根
		const py = await byName.run_project_script.execute({ path: "scripts/hello.py" });
		assert.match(py.content[0].text, /py 脚本输出 3/); // python 解释器链路真实可用
		const mjs = await byName.run_project_script.execute({ path: "scripts/mod.mjs" });
		assert.match(mjs.content[0].text, /mjs 输出 true/); // ESM 模块链路真实可用
		// workspace 白名单：xtemp/tools 与 .opencode/skills 下 scripts 可跑，其余位置拒绝
		await mkdir(join(ws, "xtemp", "tools"), { recursive: true });
		await writeFile(join(ws, "xtemp", "tools", "local.js"), "console.log('工作区脚本', process.cwd() === process.env.WORKSPACE_ROOT);");
		await mkdir(join(ws, ".opencode", "skills", "fam", "scripts"), { recursive: true });
		await writeFile(join(ws, ".opencode", "skills", "fam", "scripts", "check.js"), "console.log('技能库脚本');");
		await writeFile(join(ws, ".opencode", "skills", "fam", "outside.js"), "console.log('x');");
		await mkdir(join(ws, "xtemp", "outside"), { recursive: true });
		await writeFile(join(ws, "xtemp", "outside", "x.js"), "console.log('x');");
		await assert.rejects(
			() => byName.run_project_script.execute({ path: "xtemp/outside/x.js", scope: "workspace" }),
			/xtemp\/tools/,
		);
		await assert.rejects(
			() => byName.run_project_script.execute({ path: ".opencode/skills/fam/outside.js", scope: "workspace" }),
			/scripts 目录/,
		);
		const local = await byName.run_project_script.execute({ path: "xtemp/tools/local.js", scope: "workspace" });
		assert.match(local.content[0].text, /工作区脚本 true/);
		const skillScript = await byName.run_project_script.execute({ path: ".opencode/skills/fam/scripts/check.js", scope: "workspace" });
		assert.match(skillScript.content[0].text, /技能库脚本/);
	} finally {
		await rm(ws, { recursive: true, force: true });
	}
});

test("工具抛错时写入失败日志且保持抛错语义", async () => {
	const ws = await mkdtemp(join(tmpdir(), "pskill-fail-"));
	process.env.WORKSPACE_ROOT = ws;
	process.env.DATA_DIR = join(ws, "data");
	try {
		const { ProjectSkills } = await import("../lib/project-skills.mjs");
		const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));
		await assert.rejects(
			() => byName.write_workspace_file.execute({ path: "src/hacked.txt", content: "x" }),
			/xtemp/,
		);
		// 失败日志是异步追写，轮询等落盘
		const logPath = join(ws, "data", "tool-failures.jsonl");
		let log = "";
		for (let i = 0; i < 50 && !log; i += 1) {
			await new Promise((done) => setTimeout(done, 20));
			try { log = readFileSync(logPath, "utf8"); } catch { /* 尚未落盘 */ }
		}
		const entry = JSON.parse(log.trim().split("\n").pop());
		assert.equal(entry.tool, "write_workspace_file");
		assert.match(entry.error, /xtemp/);
		assert.ok(entry.at);
		assert.match(entry.input, /hacked/);
	} finally {
		await rm(ws, { recursive: true, force: true });
	}
});
