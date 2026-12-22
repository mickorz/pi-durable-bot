// 诊断：搜索 workspace 中所有 .md 文件
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = os.tmpdir();
const dirs = fs.readdirSync(base).filter((d) => d.startsWith("m2-")).map((x) => ({ x, m: fs.statSync(path.join(base, x)).mtimeMs })).sort((a, b) => b.m - a.m);
for (const { x } of dirs.slice(0, 1)) {
	const ws = path.join(base, x, "workspace");
	console.log("workspace:", ws);
	function walk(b, depth) {
		if (depth > 8) return;
		let es;
		try { es = fs.readdirSync(b, { withFileTypes: true }); } catch { return; }
		for (const e of es) {
			const p = path.join(b, e.name);
			if (e.isDirectory()) walk(p, depth + 1);
			else if (e.name.endsWith(".md")) console.log("  MD:", p.replace(ws, ""), fs.statSync(p).size + "b");
		}
	}
	walk(ws, 0);
}
