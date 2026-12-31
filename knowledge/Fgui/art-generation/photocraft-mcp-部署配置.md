# PhotoCraft 环境部署配置（通用）

> 目标：新机器上只要有 ①PhotoCraft 软件 ②本文档，就能把配置跑起来。
> 文中所有 `<尖括号>` 都是占位符，部署时替换成新机器实际值；**没有本机写死路径**。

---

## 一、架构一句话

PhotoCraft 桌面端是唯一要跑的软件（`photocraft.exe`，同包附带 `photocraft-cli.exe`）。
它对外开一个**控制端口**（默认 7878，JSON 行协议 + token 认证），两种方式接入、共用同一进程：

| 接入方式 | 谁用 | 怎么连 |
|---|---|---|
| **A. Python 直连**（必配） | 流水线脚本（`tools/photocraft.py`） | socket 连 `127.0.0.1:<端口>` |
| **B. opencode MCP**（可选） | agent 会话里的 photocraft 工具 | `lazy-mcp.js` 桥 → `photocraft-cli.exe mcp` → 同端口 |

桌面端没人先起也不要紧：两种方式都带 `ensure()`，首次调用会自动拉起。

## 二、部署前决策：定 5 个值

| 值 | 规则 | 示例形态 |
|---|---|---|
| `<exe目录>` | PhotoCraft 安装位置 | 任意盘任意目录 |
| `<端口>` | 默认 7878，被占才换 | 7878 |
| `<token文件>` | 认证凭据落点，**app 首次启动自动生成，别手建**；目录须预先存在 | `<工作区>/.opencode/photocraft/control.token` |
| `<读根>` | automation 允许**打开**的文件必须都在它下面（含工作区/素材库/一切输入输出目录） | 取它们的最小公共父目录，或直接给盘根 |
| `<写根>` | 允许**保存**的边界，同上 | 同 `<读根>` 或更小 |

两条硬约束：
1. `<读根>`/`<写根>` 必须覆盖流水线要碰的**所有**目录，越界一律被拒。
2. A、B 两种接入的**端口 / token 文件 / 读写根必须一致**，否则互相认证失败。

## 三、接入 A：Python 直连（流水线必配）

### 3.1 写配置文件（推荐）

位置：`<工作区>/.opencode/photocraft.json`（工作区 = 含 `.opencode` 的那层）：

```json
{
  "default_profile": "shared",
  "profiles": {
    "shared": {
      "exe": "<photocraft.exe 绝对路径>",
      "token_file": ".opencode/photocraft/control.token",
      "read_root": ".",
      "write_root": "."
    }
  }
}
```

- 相对路径（`token_file`/`read_root`/`write_root`）一律相对**工作区根**解析：`.` 即整个工作区。
- `port` 省略 = 7878；要换就加 `"port": <端口>`。
- 想让读写根覆盖工作区以外的盘（如素材库在另一处），写绝对路径。

### 3.2 或只用环境变量（不落文件）

```powershell
$env:PHOTOCRAFT_EXE         = "<photocraft.exe 绝对路径>"
$env:PHOTOCRAFT_CONTROL_PORT       = "<端口>"          # 可省，默认 7878
$env:PHOTOCRAFT_CONTROL_TOKEN_FILE = "<token文件>"
$env:PHOTOCRAFT_READ_ROOT  = "<读根>"
$env:PHOTOCRAFT_WRITE_ROOT = "<写根>"
```

优先级：显式参数 > 环境变量 > 配置文件 profile > 配置文件扁平键 > 内建默认。

### 3.3 验证（一条命令，自动完成拉起 + 认证 + 根覆盖探针）

```powershell
python tools/photocraft.py --check
```

通过即接入 A 就绪。体检多 profile 用 `--doctor [--fix]`（`--fix` 会重启配置错配的实例）。

## 四、接入 B：opencode MCP（仅 agent 会话要用才配）

三件套（lazy-mcp.js 是免修改的通用桥，抄走即用）：

**1. `lazy-mcp.js`** —— 放到新机固定位置（建议 `%USERPROFILE%\.config\opencode\`）。

**2. 同目录 `lazy-mcp.json`**：

```json
{
  "targets": {
    "photocraft": {
      "port": <端口>,
      "appExe":  "<photocraft.exe 绝对路径>",
      "appCwd":  "<exe 所在目录>",
      "cliExe":  "<photocraft-cli.exe 绝对路径>",
      "readRoot":  "<读根>",
      "writeRoot": "<写根>",
      "controlTokenFile": "<token文件>",
      "bridgeMode": "bridge",
      "headlessCatalog": false,
      "headless": true,
      "headlessFlag": false
    }
  }
}
```

后 4 个布尔值照抄不要改（photocraft 的 MCP 桥固定走 bridge + 无头）。配置搜索顺序：`LAZY_MCP_CONFIG` 环境变量 → 脚本同目录 → 当前目录 → `%USERPROFILE%\.config\opencode\`。

**3. opencode 配置**（`%USERPROFILE%\.config\opencode\opencode.json` 合入）：

```json
{
  "mcp": {
    "servers": {
      "photocraft-live": {
        "type": "local",
        "command": ["<node.exe 绝对路径>", "<lazy-mcp.js 绝对路径>", "photocraft"],
        "enabled": true
      }
    }
  }
}
```

第三个参数 `photocraft` 是 lazy-mcp.json 里 target 的键名，不要改。

自检：`node <lazy-mcp.js> --check`（校验配置与文件存在性）。

## 五、依赖与部署 checklist

依赖：PhotoCraft（exe+cli 同包）、Python 3（+Pillow，流水线用）、Node.js（仅接入 B）、流水线用到的字体装进系统。

```
□ 1. 安装 PhotoCraft，记下 exe / cli 两个路径
□ 2. 建 token 目录（token 文件本身别建，app 会生成）
□ 3. 接入 A：写 .opencode/photocraft.json（或环境变量）          ← 流水线最小集，到这就能用
□ 4. 验证：python tools/photocraft.py --check 通过
□ 5.（可选）接入 B：拷 lazy-mcp.js、写 lazy-mcp.json、合入 opencode.json
□ 6.（可选）验证：node lazy-mcp.js --check；opencode 会话里 photocraft 工具可用
```

## 六、故障排查（按症状）

| 症状 | 原因 / 处理 |
|---|---|
| `automation path rejected` | 操作的文件不在读/写根内 → 核对第二节根的取值 |
| auth / token 认证失败 | 运行中的实例是用别的 token 起的 → 结束 photocraft.exe 进程重来，或 `--doctor --fix` |
| control token 文件不存在 | app 从未带 token 参数启动过 → 跑一次 `--check`（ensure 会拉起） |
| 端口起不来 / 端口被占 | 换 `<端口>`，A/B 两边同步改 |
| Python 层报找不到 photocraft.exe | 配置里 `exe` 写错，或设 `PHOTOCRAFT_EXE` |
| 连上但一调工具就失败 | 读写根错配 → `--doctor` 看根覆盖探针结果 |
| 文字图字形不对 | 系统缺字体 → 装 PSD 用到的字体 |
| A 能用 B 不能用（或反过） | 两边端口 / token / 根不一致 → 对齐第二节 |
