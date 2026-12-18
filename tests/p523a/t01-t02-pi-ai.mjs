// P5.2.3-A 专项 T01/T02：纯 pi-ai 层 + faux
// T01: faux 纯文本响应完整；T02: faux ToolCall 的 id/name/arguments 完整。
// 逐层探针：fauxToolCall 原始值 -> fauxAssistantMessage 构造结果 -> Provider 事件流 -> Models.complete 消费后的 AssistantMessage。
// 运行命令：node tests/p523a/t01-t02-pi-ai.mjs
import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const log = (...a) => console.log("[T0102]", ...a);

const models = createModels();
const faux = fauxProvider();
models.setProvider(faux.provider);
const model = faux.getModel("faux-1");
assert.ok(model, "faux-1 模型应存在");

// ---------- T01: 纯文本 ----------
faux.setResponses([fauxAssistantMessage("你好，纯文本响应。")]);
{
	const ctx = { systemPrompt: "测试", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
	const msg = await models.complete(model, ctx);
	log("T01 complete 结果: stopReason =", msg.stopReason, "| content =", JSON.stringify(msg.content));
	assert.equal(msg.stopReason, "stop");
	assert.equal(msg.content.length, 1);
	assert.equal(msg.content[0].type, "text");
	assert.equal(msg.content[0].text, "你好，纯文本响应。");
	log("T01 通过：纯文本内容完整");
}

// ---------- T02: ToolCall ----------
// 第 1 层探针：fauxToolCall 原始返回值
const rawToolCall = fauxToolCall("write_probe_file", { path: "xtemp/probe.md", content: "durable-ok" });
log("T02 L1 fauxToolCall 原始值:", JSON.stringify(rawToolCall));

// 第 2 层探针：fauxAssistantMessage 构造结果
const scripted = fauxAssistantMessage([rawToolCall], { stopReason: "toolUse" });
log("T02 L2 fauxAssistantMessage 构造结果:", JSON.stringify(scripted));

faux.setResponses([scripted]);
{
	// 第 3 层探针：Provider 事件流（streamSimple 收集全部事件）
	const ctx = { systemPrompt: "测试", messages: [{ role: "user", content: [{ type: "text", text: "写探针文件" }] }] };
	const events = [];
	const stream = models.streamSimple(model, ctx);
	for await (const ev of stream) events.push(ev);
	log("T02 L3 事件流序列:", events.map((e) => e.type).join(" -> "));
	for (const ev of events) {
		if (ev.type === "toolcall_start") log("  toolcall_start partial.content =", JSON.stringify(ev.partial.content));
		if (ev.type === "toolcall_end") log("  toolcall_end toolCall =", JSON.stringify(ev.toolCall));
		if (ev.type === "done") log("  done reason =", ev.reason, "| message.content =", JSON.stringify(ev.message.content));
	}

	// 第 4 层探针：事件流 end 消息（与 done.message 同源）
	const endMsg = stream.result ?? events[events.length - 1];
	log("T02 L4 流最终消息 stopReason =", endMsg?.stopReason ?? "?");

	// 硬断言：事件流各层 toolCall 完整
	const startEv = events.find((e) => e.type === "toolcall_start");
	const endEv = events.find((e) => e.type === "toolcall_end");
	const doneEv = events.find((e) => e.type === "done");
	assert.ok(startEv, "应有 toolcall_start 事件");
	assert.ok(endEv, "应有 toolcall_end 事件");
	assert.ok(doneEv, "应有 done 事件");
	assert.equal(doneEv.reason, "toolUse", "done reason 应为 toolUse");
	assert.equal(endEv.toolCall.name, "write_probe_file");
	assert.deepEqual(endEv.toolCall.arguments, { path: "xtemp/probe.md", content: "durable-ok" });
	assert.ok(endEv.toolCall.id, "toolCall id 应非空");
	assert.equal(doneEv.message.content.length, 1, "done 消息 content 应有 1 个块");
	assert.equal(doneEv.message.content[0].type, "toolCall");

	// 第 5 层探针：Models.complete（Generation 消费路径）后的 AssistantMessage
	faux.setResponses([fauxAssistantMessage([fauxToolCall("write_probe_file", { path: "xtemp/probe.md", content: "durable-ok" })], { stopReason: "toolUse" })]);
	const msg = await models.complete(model, ctx);
	log("T02 L5 complete 结果: stopReason =", msg.stopReason, "| content =", JSON.stringify(msg.content));
	assert.equal(msg.stopReason, "toolUse");
	assert.equal(msg.content.length, 1);
	assert.equal(msg.content[0].type, "toolCall");
	assert.equal(msg.content[0].name, "write_probe_file");
	assert.deepEqual(msg.content[0].arguments, { path: "xtemp/probe.md", content: "durable-ok" });
	assert.ok(msg.content[0].id, "complete 后 toolCall id 应非空");
	log("T02 通过：ToolCall id/name/arguments 在 pi-ai 各层完整");
}

log("T01+T02 全部通过：pi-ai 层无 content 丢失");
