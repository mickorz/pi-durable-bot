// 语法门禁（I0 后扩展）：server/lib/packages/public 全部 .mjs/.js 逐个 node --check。
// 跨 shell 安全（npm 在 Windows 用 cmd 执行脚本，不能用 bash 循环），故用 Node 自身遍历。
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const targets = ["server.mjs", "public"];
const roots = ["lib", "packages"];

function walkMjs(dir, out = []) {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) {
			if (name === "node_modules") continue;
			walkMjs(p, out);
		} else if (p.endsWith(".mjs")) {
			out.push(p);
		}
	}
	return out;
}

const files = [];
for (const t of targets) {
	const st = statSync(t);
	if (st.isFile()) files.push(t);
	else if (st.isDirectory()) for (const f of readdirSync(t)) if (f.endsWith(".js") || f.endsWith(".mjs")) files.push(join(t, f));
}
for (const r of roots) {
	// lib 下仅 .mjs（public 的 .js 已在上面单独收集）
	walkMjs(r).forEach((f) => files.push(f));
}

let failed = 0;
for (const f of files) {
	const res = spawnSync(process.execPath, ["--check", f], { encoding: "utf8" });
	if (res.status !== 0) {
		failed += 1;
		console.error("[check] 语法失败:", f);
		console.error(res.stderr?.split("\n").slice(0, 6).join("\n"));
	}
}
console.log(`[check] ${files.length} 个文件语法检查${failed === 0 ? "通过" : "，失败 " + failed + " 个"}`);
process.exit(failed === 0 ? 0 : 1);
