// 快速验证 root.id 跨 harness 重开是否一致（每次用新的 storage 连接）
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const dir = await mkdtemp(join(tmpdir(), "root-id-"));
const models = createModels();
const registry = createRegistry();

// 第一次启动
const storage1 = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const h1 = await Harness.open(storage1, { models, registry }, ctx);
const r1 = await h1.root(ctx);
const id1 = r1.id;
console.log("root1.id =", id1);
await h1.close(ctx);

// 第二次启动（新的 storage 连接，同一文件）
const storage2 = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const h2 = await Harness.open(storage2, { models, registry }, ctx);
const r2 = await h2.root(ctx);
const id2 = r2.id;
console.log("root2.id =", id2);
console.log("一致:", id1 === id2);

await h2.close(ctx);
await rm(dir, { recursive: true, force: true });
