// ⑧ 用 mini 服务：前两次 500，之后 201（验证 SDK start 网络级重试）。用法：node retry-server.mjs <port>
import { createServer } from "node:http";

const port = Number(process.argv[2] || 39001);
let n = 0;
createServer((req, res) => {
	n++;
	const body = JSON.stringify(req.body ?? {});
	if (n <= 2) {
		res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "模拟服务抖动" }));
		return;
	}
	// 收完请求体再应答，避免 client 端异常
	req.on("data", () => { });
	req.on("end", () => {
		res.writeHead(201, { "content-type": "application/json" });
		res.end(JSON.stringify({ runId: "run-retry-ok", status: "running", duplicate: false }));
	});
}).listen(port, "127.0.0.1", () => console.log("retry-server ready", port));
