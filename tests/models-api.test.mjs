import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { parseModelsEnv, resolveModelRefs } from "../lib/models.mjs";

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function post(origin, path, data = {}) {
  const response = await fetch(origin + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  const raw = await response.text();
  if (!raw) throw new Error("接口返回空响应：" + path + " HTTP " + response.status);
  const body = JSON.parse(raw);
  assert.equal(response.status < 400, true, JSON.stringify(body));
  return body;
}

async function launch(dataDir, port, overrides = {}) {
  let logs = "";
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: { ...process.env, LLM_API: "faux", DATA_DIR: dataDir, PORT: String(port), NODE_ENV: "test", DEMO_PASSWORD: "", NOTIFY_MODE: "off", ...overrides },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const origin = "http://127.0.0.1:" + port;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error("服务启动失败：" + logs);
    try { const r = await fetch(origin + "/api/info"); if (r.ok || r.status === 401) return { child, origin, getLogs: () => logs }; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill("SIGKILL");
  throw new Error("服务启动超时：" + logs);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
    setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 2000).unref();
  });
}

test("LLM_MODELS 解析：逗号分隔 / JSON 数组 / 单模型兼容 / 非法格式报错", () => {
  assert.deepEqual(parseModelsEnv("demo/a,demo/b"), [
    { provider: "demo", modelId: "a" },
    { provider: "demo", modelId: "b" },
  ]);
  assert.deepEqual(parseModelsEnv('["demo/a","other/b"]'), [
    { provider: "demo", modelId: "a" },
    { provider: "other", modelId: "b" },
  ]);
  // 无斜杠归默认 provider，重复项去重保序
  assert.deepEqual(parseModelsEnv(" solo , demo/solo"), [
    { provider: "demo", modelId: "solo" },
  ]);
  // LLM_MODEL 恒为列表首项
  assert.deepEqual(resolveModelRefs({ models: "demo/a,demo/b", model: "demo/b" }), [
    { provider: "demo", modelId: "b" },
    { provider: "demo", modelId: "a" },
  ]);
  // 只配 LLM_MODEL 保持旧行为
  assert.deepEqual(resolveModelRefs({ models: "", model: "only" }), [
    { provider: "demo", modelId: "only" },
  ]);
  assert.throws(() => parseModelsEnv("[not json"), /格式非法/);
  assert.throws(() => parseModelsEnv('["demo/a", 1]'), /格式非法/);
  assert.deepEqual(parseModelsEnv(""), []);
  assert.throws(() => parseModelsEnv('[""]'), /不能为空/);
  assert.throws(() => parseModelsEnv("demo/"), /格式非法/);
  assert.throws(() => parseModelsEnv("demo/a b"), /格式非法/);
});

test("多模型注册与会话级模型：/api/models + POST /api/conversations + view 快照", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-models-"));
  let app;
  try {
    app = await launch(dir, await freePort(), { LLM_MODELS: "faux/faux-1,faux/faux-2" });

    const models = await (await fetch(app.origin + "/api/models")).json();
    assert.deepEqual(models.map((m) => m.id), ["faux/faux-1", "faux/faux-2"]);
    assert.equal(models[0].name, "faux-1");
    assert.equal(models[0].provider, "faux");
    assert.equal(models[0].modelId, "faux-1");

    // agent.model（ModelRef 形状）
    const created = await post(app.origin, "/api/conversations", { agent: { model: { provider: "faux", modelId: "faux-2" } } });
    assert.equal(created.model, "faux/faux-2");
    const list = await (await fetch(app.origin + "/api/conversations")).json();
    assert.equal(list.find((item) => item.id === created.id).model, "faux/faux-2");

    // 不传模型取默认（列表首项）；model 字符串形式也接受
    const defaulted = await post(app.origin, "/api/conversations");
    assert.equal(defaulted.model, "faux/faux-1");
    const strModel = await post(app.origin, "/api/conversations", { model: "faux/faux-2" });
    assert.equal(strModel.model, "faux/faux-2");

    // 未注册模型拒绝
    const bad = await fetch(app.origin + "/api/conversations", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "faux/nope" }),
    });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /未注册的模型/);

    // 只读快照 view：与 SSE view 同结构
    const view = await (await fetch(app.origin + "/api/conversations/" + created.id + "/view")).json();
    assert.equal(view.conversationId, created.id);
    assert.deepEqual(view.entries, []);
    assert.equal(view.busy, false);
    assert.ok(Array.isArray(view.tasks));
    assert.ok(Array.isArray(view.subagents));
    assert.ok(Array.isArray(view.reminders));
    assert.ok(view.notes && Array.isArray(view.notes.todos));
    assert.equal(view.parentId, null);
  } finally {
    if (app) await stop(app.child);
    await rm(dir, { recursive: true, force: true });
  }
});
