import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { guardCodingTools } from "../lib/coding-guard.mjs";

test("CodingTools 护栏：写入限 xtemp/knowledge、bash 限白名单脚本、cwd 驱动执行环境", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-coding-guard-"));
  const workspace = join(dir, "task");
  await mkdir(join(workspace, "xtemp"), { recursive: true });
  await mkdir(join(workspace, "knowledge", "测试玩法"), { recursive: true });
  const env = new NodeExecutionEnv({ cwd: workspace });
  let collected = "";
  const api = {
    env,
    output(chunk) { collected += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"); },
    diagnostic() {},
    retainedOutput: () => ({ text: collected, truncated: false }),
  };
  const resetOutput = () => { collected = ""; };
  const tools = guardCodingTools(CodingTools).tools;
  const write = tools.find((tool) => tool.name === "write");
  const bash = tools.find((tool) => tool.name === "bash");

  // 允许写 xtemp/ 与 knowledge/<玩法名>/
  await write.execute({ path: "xtemp/a.md", content: "xtemp-ok" }, api, ctx);
  assert.equal(await readFile(join(workspace, "xtemp", "a.md"), "utf8"), "xtemp-ok");
  await write.execute({ path: "knowledge/测试玩法/b.md", content: "kb-ok" }, api, ctx);
  assert.equal(await readFile(join(workspace, "knowledge", "测试玩法", "b.md"), "utf8"), "kb-ok");

  // 拒绝越界 / 基线保护 / 源文件写入
  await assert.rejects(() => write.execute({ path: "../outside.md", content: "x" }, api, ctx), /只允许写入/);
  await assert.rejects(() => write.execute({ path: "knowledge/通用基座/c.md", content: "x" }, api, ctx), /只允许写入/);
  await assert.rejects(() => write.execute({ path: "source/requirement.md", content: "x" }, api, ctx), /只允许写入/);

  // bash 白名单：允许 .opencode/skills 下脚本与只读检索命令（含 cd 到工作区后用 && 串联），拒绝越界/写操作/非白名单
  await mkdir(join(workspace, ".opencode", "skills", "demo", "scripts"), { recursive: true });
  await (await import("node:fs/promises")).writeFile(join(workspace, ".opencode", "skills", "demo", "scripts", "hi.mjs"), "console.log('hi-ok');\n");
  const ok = await bash.execute({ command: "node .opencode/skills/demo/scripts/hi.mjs" }, api, ctx);
  assert.match(JSON.stringify(ok), /"exitCode":0/);
  // 只读检索 + cd 到工作区后 && 串联（之前 53 次被拒的主要形态）
  resetOutput();
  await bash.execute({ command: `cd "${workspace}" && grep -n "xtemp-ok" xtemp/a.md` }, api, ctx);
  assert.match(collected, /xtemp-ok/);
  resetOutput();
  await bash.execute({ command: "ls xtemp" }, api, ctx);
  assert.match(collected, /a\.md/);
  resetOutput();
  await bash.execute({ command: "cat xtemp/a.md" }, api, ctx);
  assert.match(collected, /xtemp-ok/);
  // 只读管道与 ; 串联（模型实际使用形态：grep -o ... | sort | uniq -c、grep -c x; grep -c y）
  resetOutput();
  await bash.execute({ command: "grep -o xtemp xtemp/a.md | sort | uniq -c" }, api, ctx);
  assert.match(collected, /1 xtemp/);
  resetOutput();
  await bash.execute({ command: "grep -c xtemp xtemp/a.md; ls xtemp" }, api, ctx);
  assert.match(collected, /a\.md/);
  // 管道/串联里的写操作与越界仍然拒绝
  await assert.rejects(() => bash.execute({ command: "grep x xtemp/a.md | tee out.txt" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "grep x xtemp/a.md | xargs rm" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "find . -exec rm {} && ls xtemp" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "sort -o out.txt xtemp/a.md" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "ls xtemp; cd .." }, api, ctx), /Permission denied/);
  // 引号内的 < 、| 、; 是模式文本，不当作元字符/分隔符（模型 grep XML/JSON 会用到）
  await assert.doesNotReject(() => bash.execute({ command: 'grep -n "<controller" xtemp/a.md' }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: 'grep -n "a|b;c" xtemp/a.md' }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: 'grep -n "\\|未完成\\|reuse_declarations" xtemp/a.md' }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: 'grep -n "a b" xtemp/a.md' }, api, ctx));
  // sed 仅允许 -n 只读模式
  await assert.doesNotReject(() => bash.execute({ command: "sed -n 1p xtemp/a.md" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "sed -i s/xtemp/hack/ xtemp/a.md" }, api, ctx), /Permission denied/);
  // 无害重定向 /dev/null 与 2>&1 放行；写其它文件仍拒绝
  await assert.doesNotReject(() => bash.execute({ command: "grep -n xtemp xtemp/a.md 2>/dev/null; echo done" }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: "ls xtemp 2>&1 | cat" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "echo hi > out.txt" }, api, ctx), /Permission denied/);
  // 只读校验/日期类命令放行；date -s 修改系统时间拒绝
  await assert.doesNotReject(() => bash.execute({ command: "sha256sum xtemp/a.md" }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: "date" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "date -s 2020-01-01" }, api, ctx), /Permission denied/);
  // sed/grep 的模式/脚本参数（含 / 或 $）不是路径；awk 拒绝并提示 sed -n
  await assert.doesNotReject(() => bash.execute({ command: "sed -n '/\"keep_nodes\"/,$p' xtemp/a.md" }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: 'grep -e "a/b" xtemp/a.md' }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "awk 'NR>=1' xtemp/a.md" }, api, ctx), /awk 不在白名单/);
  // cp 受约束放行：工作区内 -> xtemp 可写前缀；越界/写非可写区拒绝
  await assert.doesNotReject(() => bash.execute({ command: "cp -r xtemp/a.md xtemp/b.md" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "cp -r xtemp/a.md source/c.md" }, api, ctx), /只允许写入|Permission denied/);
  await assert.rejects(() => bash.execute({ command: "cp -r ../outside.md xtemp/c.md" }, api, ctx), /Permission denied/);
  // cd 进子目录后，工作区内相对路径（../）允许；越出工作区根仍拒绝
  await assert.doesNotReject(() => bash.execute({ command: "cd xtemp && cat a.md && cat ../knowledge/测试玩法/b.md" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "cd xtemp && cd ../.. && ls" }, api, ctx), /Permission denied/);
  // 版本探测放行
  await assert.doesNotReject(() => bash.execute({ command: "python --version" }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: "node --version" }, api, ctx));
  // cp 在子目录用 ../ 到工作区另一目录允许；rm -f 仅允许可写前缀内文件（禁通配/递归）
  await assert.doesNotReject(() => bash.execute({ command: "cd xtemp && cp -r a.md ../knowledge/测试玩法/b.md" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "rm -rf xtemp" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "rm -f source/requirement.md" }, api, ctx), /只允许删除|Permission denied/);
  await assert.rejects(() => bash.execute({ command: "rm -f xtemp/*.md" }, api, ctx), /Permission denied/);
  // rev/tac/base64 等只读命令放行
  await assert.doesNotReject(() => bash.execute({ command: "rev xtemp/a.md" }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: "base64 xtemp/a.md" }, api, ctx));
  // /dev/null 作为参数不算越界路径
  await assert.doesNotReject(() => bash.execute({ command: "grep -c xtemp /dev/null" }, api, ctx));
  // 未加引号的换行等同命令分隔，后面跟任意命令仍拒绝
  await assert.rejects(() => bash.execute({ command: "ls xtemp\nrm -rf /" }, api, ctx), /Permission denied/);
  // 拒绝：任意写/执行命令、重定向/管道等元字符、越出工作区的只读路径、敏感文件、非白名单脚本
  await assert.rejects(() => bash.execute({ command: "rm -rf /" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "ls xtemp > out.txt" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "cat ../outside.md" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "cd .." }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "python -c 'print(1)'" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "cat .env" }, api, ctx), /敏感路径|Permission denied/);

  // FGUI 子 Agent 实际形态：mkdir -p / env 与前置赋值 / export / 变量路径 / skill 目录内相对脚本
  await bash.execute({ command: "mkdir -p xtemp/out/gen/scratch" }, api, ctx);
  await assert.doesNotReject(() => bash.execute({ command: "mkdir -p xtemp/out/gen/scratch/sub" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "mkdir -p source/newdir" }, api, ctx), /只允许创建|Permission denied/);
  await assert.rejects(() => bash.execute({ command: "mkdir -p ../outside-dir" }, api, ctx), /Permission denied/);
  await assert.doesNotReject(() => bash.execute({ command: "env TEMP=xtemp/out/gen/scratch node .opencode/skills/demo/scripts/hi.mjs" }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: `export TEMP="${workspace}\\xtemp\\out\\gen\\scratch" TMP=xtemp/out/gen/scratch` }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "env TEMP=../outside node --version" }, api, ctx), /Permission denied/);
  await assert.doesNotReject(() => bash.execute({ command: 'R="xtemp/out/gen"; ls "$R"' }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: 'F=xtemp/a.md; head -1 "$F"' }, api, ctx));
  await assert.rejects(() => bash.execute({ command: 'R="../outside"; ls "$R"' }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: 'ls "$UNKNOWN_DIR/x"' }, api, ctx), /未知变量|Permission denied/);
  await assert.doesNotReject(() => bash.execute({ command: 'DG=.opencode/skills/demo && node "$DG/scripts/hi.mjs"' }, api, ctx));
  await assert.doesNotReject(() => bash.execute({ command: 'cd .opencode/skills/demo && node scripts/hi.mjs' }, api, ctx));
  await assert.rejects(() => bash.execute({ command: 'python -c "print(1)"' }, api, ctx), /不支持内联代码/);
  const msysWorkspace = "/" + workspace[0].toLowerCase() + workspace.slice(2).replace(/\\/g, "/");
  await assert.doesNotReject(() => bash.execute({ command: `cd "${msysWorkspace}" && ls xtemp` }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "cd /z/outside-not-allowed" }, api, ctx), /Permission denied/);
  await assert.doesNotReject(() => bash.execute({ command: "for i in 1 2; do node .opencode/skills/demo/scripts/hi.mjs; done" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "for i in 1; do ls $UNKNOWN_VAR; done" }, api, ctx), /未知变量|Permission denied/);
  await assert.doesNotReject(() => bash.execute({ command: "python -X utf8 -B -m json.tool xtemp/a.md" }, api, ctx));
  await assert.rejects(() => bash.execute({ command: "python -m json.tool xtemp/a.md xtemp/out.json" }, api, ctx), /只允许校验一个输入文件|Permission denied/);
  await assert.rejects(() => bash.execute({ command: "python -m json.tool ../outside.json" }, api, ctx), /Permission denied/);

  await rm(dir, { recursive: true, force: true });
});
