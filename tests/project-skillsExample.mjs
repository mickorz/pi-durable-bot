// 手动演示：构造临时技能库和工作区，走一遍 列举 → 读取 → 写产物 → 越界拦截 的最小闭环。
// 运行：node tests/project-skillsExample.mjs
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const skills = await mkdtemp(join(tmpdir(), "demo-skills-"));
const workspace = await mkdtemp(join(tmpdir(), "demo-ws-"));
process.env.SKILLS_ROOT = skills;
process.env.WORKSPACE_ROOT = workspace;
process.env.DATA_DIR = join(workspace, "data"); // 失败日志隔离到临时目录

const { ProjectSkills } = await import("../lib/project-skills.mjs");
const byName = Object.fromEntries(ProjectSkills.tools.map((tool) => [tool.name, tool]));

await mkdir(join(skills, "xspec-structure-diff/1-diff-baseline-skill"), { recursive: true });
await writeFile(
	join(skills, "xspec-structure-diff/1-diff-baseline-skill/SKILL.md"),
	"---\nname: 1-diff-baseline-skill\ndescription: 对照已有知识库推荐基线\n---\n推荐全文基线并等确认",
);
await mkdir(join(workspace, "xtemp"), { recursive: true });
await writeFile(join(workspace, "xtemp/.keep"), "");

console.log("1 列举技能：");
console.log((await byName.list_project_skills.execute({})).content[0].text);

console.log("\n2 读技能正文：");
console.log((await byName.read_project_skill.execute({ path: "xspec-structure-diff/1-diff-baseline-skill/SKILL.md" })).content[0].text);

console.log("\n2b 列举工作区（应含 xtemp/.keep）：");
console.log((await byName.list_workspace_files.execute({})).content[0].text);

console.log("\n2c 读工作区文件（分段读演示：从第 2 行起）：");
console.log((await byName.read_workspace_file.execute({ path: "xtemp/.keep", line: 2 })).content[0].text.slice(0, 60));

console.log("\n2d 跑脚本（应被拦截：不在 scripts 目录）：");
try {
	await byName.run_project_script.execute({ path: "xspec-structure-diff/1-diff-baseline-skill/SKILL.md" });
	console.log("未拦截，测试失败");
} catch (error) {
	console.log("已拦截：", error.message);
}

console.log("\n2e 跑脚本（真实执行：scripts 目录下的 node 脚本）：");
await mkdir(join(skills, "demo/scripts"), { recursive: true });
await writeFile(join(skills, "demo/scripts/hello.js"), "console.log('来自脚本，cwd 是', process.cwd().split(/[\\\\/]/).pop());");
console.log((await byName.run_project_script.execute({ path: "demo/scripts/hello.js" })).content[0].text);

console.log("\n2f 跑脚本（真实执行：python 脚本）：");
await writeFile(join(skills, "demo/scripts/hello.py"), "import os\nprint('来自 python，cwd 是', os.path.basename(os.getcwd()))");
console.log((await byName.run_project_script.execute({ path: "demo/scripts/hello.py" })).content[0].text);

console.log("\n3 写产物（应成功）：");
console.log((await byName.write_workspace_file.execute({ path: "xtemp/新玩法/diff/baseline.md", content: "状态: 待确认" })).content[0].text);

console.log("\n4 写越界（应拦截）：");
try {
	await byName.write_workspace_file.execute({ path: "src/hacked.txt", content: "x" });
	console.log("未拦截，测试失败");
} catch (error) {
	console.log("已拦截：", error.message);
}

console.log("\n5 路径穿越（应拦截）：");
try {
	await byName.write_workspace_file.execute({ path: "xtemp/../src/hacked.txt", content: "x" });
	console.log("未拦截，测试失败");
} catch (error) {
	console.log("已拦截：", error.message);
}

console.log("\n6 落盘验证：", await readFile(join(workspace, "xtemp/新玩法/diff/baseline.md"), "utf8"));

await rm(skills, { recursive: true, force: true });
await rm(workspace, { recursive: true, force: true });
