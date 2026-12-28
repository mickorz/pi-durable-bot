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
  const api = { env, output() {}, diagnostic() {}, retainedOutput: () => ({ text: "", truncated: false }) };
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

  // bash 白名单：允许 .opencode/skills 下脚本，拒绝任意命令
  await mkdir(join(workspace, ".opencode", "skills", "demo", "scripts"), { recursive: true });
  await (await import("node:fs/promises")).writeFile(join(workspace, ".opencode", "skills", "demo", "scripts", "hi.mjs"), "console.log('hi-ok');\n");
  const ok = await bash.execute({ command: "node .opencode/skills/demo/scripts/hi.mjs" }, api, ctx);
  const okText = JSON.stringify(ok);
  assert.match(okText, /"exitCode":0/);
  await assert.rejects(() => bash.execute({ command: "rm -rf /" }, api, ctx), /Permission denied/);
  await assert.rejects(() => bash.execute({ command: "ls -la" }, api, ctx), /Permission denied/);

  await rm(dir, { recursive: true, force: true });
});
