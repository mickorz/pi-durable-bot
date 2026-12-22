// P2 子 Agent 受限工具扩展工厂：按 AgentExecutionPolicy 生成该 Agent 专属的工具集。
// 每个扩展实例闭包持有 policy；configure 的 extensions 需要扩展对象数组（P1 实测结论）。
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { readFile, stat, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { assertWritable, assertScriptAllowed, artifactDirFor } from "./permissions.mjs";

const asRelativeInside = (workspaceRoot, relativePath) => {
	const raw = String(relativePath ?? "").trim();
	if (!raw || isAbsolute(raw)) throw new Error("只接受相对路径");
	const full = resolve(workspaceRoot, raw);
	if (!full.startsWith(resolve(workspaceRoot) + sepFor(workspaceRoot)) && full !== resolve(workspaceRoot)) {
		throw new Error("路径越界");
	}
	return { full, rel: raw.split("\\").join("/").replace(/^\.\//, "") };
};

function sepFor(root) {
	return root.includes("\\") ? "\\" : "/";
}

const text = (value) => ({ content: [{ type: "text", text: value }] });

/**
 * 构造绑定策略的子 Agent 工具扩展。
 * @param {import("./types.mjs").AgentExecutionPolicy} policy
 * @param {string} workspaceRoot
 */
export function createPolicyToolsExtension(policy, workspaceRoot) {
	const readTool = defineTool({
		name: "read_workspace_file",
		description: "读取工作区文件（限本任务可读范围）",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		replay: "safe",
		execute: async ({ path }) => {
			const { full, rel } = asRelativeInside(workspaceRoot, path);
			await stat(full); // 不存在即抛错
			return text(`文件：${rel}\n\n${await readFile(full, "utf8")}`);
		},
	});

	const listTool = defineTool({
		name: "list_artifacts",
		description: "列出本任务产物目录的文件",
		parameters: { type: "object", properties: {}, required: [] },
		replay: "safe",
		execute: async () => {
			const dir = join(workspaceRoot, artifactDirFor(policy));
			const { readdir } = await import("node:fs/promises");
			const walk = async (d, base) => {
				const out = [];
				let entries;
				try { entries = await readdir(d, { withFileTypes: true }); } catch { return out; }
				for (const entry of entries) {
					const rel = base ? `${base}/${entry.name}` : entry.name;
					if (entry.isDirectory()) out.push(...await walk(join(d, entry.name), rel));
					else out.push(rel);
				}
				return out;
			};
			return text((await walk(dir, "")).join("\n") || "产物目录为空");
		},
	});

	const writeTool = defineTool({
		name: "write_artifact",
		description: "写入本任务的产物文件（只能写本任务的产物目录）",
		parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
		// 覆盖写幂等：崩溃重放结果一致
		replay: "safe",
		execute: async ({ path, content }) => {
			const { full, rel } = asRelativeInside(workspaceRoot, path);
			assertWritable(policy, rel); // 策略边界：只能写本 Agent 产物目录
			if (Buffer.byteLength(content, "utf8") > 256 * 1024) throw new Error("内容超过 256KB 上限");
			await mkdir(dirname(full), { recursive: true });
			await writeFile(full, content, "utf8");
			return text(`已写入 ${rel}（${Buffer.byteLength(content, "utf8")} 字节）`);
		},
	});

	const scriptTool = defineTool({
		name: "run_allowed_script",
		description: "运行白名单内的校验脚本（以工作区根为当前目录）",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, args: { type: "array", items: { type: "string" } } },
			required: ["path"],
		},
		execute: async ({ path, args }) => {
			const { full, rel } = asRelativeInside(workspaceRoot, path);
			assertScriptAllowed(policy, rel); // 策略边界：脚本白名单（与产物写互斥）
			const { spawn } = await import("node:child_process");
			const interpreter = rel.endsWith(".py") ? "python" : process.execPath;
			const child = spawn(interpreter, [full, ...(Array.isArray(args) ? args.map(String) : [])], {
				cwd: workspaceRoot, timeout: 120000, windowsHide: true,
			});
			let output = "";
			child.stdout.on("data", (chunk) => { output += chunk; });
			child.stderr.on("data", (chunk) => { output += chunk; });
			const exit = await new Promise((settle) => {
				child.on("error", (error) => settle({ code: null, error }));
				child.on("close", (code, signal) => settle({ code, signal }));
			});
			if (exit.error) throw new Error(`脚本启动失败：${exit.error.message}`);
			if (output.length > 4000) output = `[前部截断]\n…${output.slice(-4000)}`;
			return text(`脚本：${rel}\n结果：${exit.signal ? "超时终止" : `退出码 ${exit.code}`}\n\n${output || "（无输出）"}`);
		},
	});

	return defineExtension({
		name: `subagent-tools-${policy.runId}-${policy.stepId}-${policy.agentId}`,
		tools: [readTool, listTool, writeTool, scriptTool],
	});
}
