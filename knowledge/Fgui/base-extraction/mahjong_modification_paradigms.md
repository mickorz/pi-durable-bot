# 领域知识库：麻将 UI 通用工程改动范式 (mahjong_modification_paradigms)

> **知识库定位**：供大模型（LLM）在审读基座 JSON 底册（`base_manifest.json`）与产出下游交付说明时，统一业务分类口径、统一改动动作口径。  
> **使用方式**：按需读取对应小节切片，严禁无差别全量灌入；分类判定只依据本文件的六大类定义，范式落地只依据本文件的四大范式规范。
> **阶段边界**：本文件的四大改动范式是下游工程施工依据。复制、改名、删除旧节点、保留节点与控制器改名可以作为 delivery-generator 的施工指导输出；资源文件实现与客户端程序实现不在 delivery-generator 当前阶段决定。

---

## 一、麻将 6 大核心业务分类标准

所有 View、Component、节点物料在清单中必须且只能归入以下 6 类之一，写入独立字段 `业务分类`。

| 分类 ID | 中文名 | 覆盖范围 | 典型组件 / 节点 |
|---|---|---|---|
| `desk` | 牌桌环境类 | 桌面、桌沿、地区名、场次底分 | 主桌面底图、桌沿装饰、地区/场次文字、底分标签 |
| `player` | 玩家座次头像类 | 四家面板、头像框、昵称、分数、庄/听/离线/托管角标 | `PlayerPanel`、`UserHead`、庄家标识、托管控件、离线角标 |
| `tiles` | 麻将子与副组类 | 手牌立牌、倒牌、吃碰杠副组、牌墙余牌、出牌特写 | `comboSefl`、`mahHandSelf`、`GangGrps`、`FanPai`、余牌计数器 |
| `action` | 行牌决策交互类 | 吃碰杠胡过操作栏、多杠选择、查听/自动胡 | `ActBtn`、`HuActionBtn`、`ChaTingBtn`、`AutoHuBtn`、`CompTing` |
| `settlement` | 对局结算类 | 结算主列表、单行结算条目、番型明细、得分流水 | `ResultItem`、`ShowResultScore`、`KW_Flow`、`KW_Score`、番型标签 |
| `ani` | 动效与特效类 | 开局骰子发牌、吃碰杠字效、番型大字、全屏特效 | `StartAni`、`ScmjTipAniComponent`、`Paixing_wz01`、Spine 组件 |

### 1.1 分类判定规则

1. **按业务职能判定，不按所在 View 判定**：同一 View 内的组件可属不同分类（如主桌面内的 `ResultItem` 仍属 `settlement`）。
2. **单一归属**：一个组件只允许一个分类；复合组件按其承载的核心业务判定（如 `ResultItem` 内含头像，仍归 `settlement`）。
3. **优先级**：`settlement` > `action` > `tiles` > `player` > `ani` > `desk`。当组件同时具备多类特征时，取优先级最高者。
4. **纯装饰底板**若仅服务于某一业务，跟随该业务分类；跨业务通用的全屏遮罩/底图归 `desk`。

---

## 二、四大通用工程改动范式标准规范

任何美术/策划改动需求，必须先映射到以下 4 个范式之一（或组合），再输出改动步骤。禁止输出无范式归属的自由发挥式改法。

### 范式一：加文字（GTextField / fnt）

**适用**：新增静态标签、动态数值、番型/状态文字、艺术位图字。

#### 1. 规范属性

| 属性 | 规范 | 说明 |
|---|---|---|
| `font` | `ui://<pkgId>/<fnt名>` 或系统字体名 | 艺术字必须使用包内 `.fnt`，禁止直接指定不存在的字体 |
| `fontSize` | 与既有同类文字保持一致 | 位图字以 `.fnt` 内 `size` 为准，节点 `fontSize` 与之匹配 |
| `align` | `left` / `center` / `right` | 与所在版位的视觉基线一致 |
| `vAlign` | `top` / `middle` / `bottom` | 单行标签统一 `middle` |
| `bold` | 仅系统字体生效 | 位图字加粗需改字效资源，不可用 `bold` 假装加粗 |
| `singleLine` | 固定文案必须 `true` | 防止换行破坏版式 |
| `autoClearText` | 运行态赋值的动态文本必须 `true` | 标记设计态文字仅为占位，运行时由程序清空/覆盖 |

#### 2. 节点与资源登记

- 节点名规范：`KW_Text_<业务名>`（跟庄：`KW_Text_GenZhuang`）。
- 新增 `.fnt` 必须同时在 `package.xml` 登记 `<font id="..." name="fnt_xxx" path="fnt/fnt_xxx.fnt"/>` 及其贴图 `fnt/fnt_xxx.png`。
- 节点插入位置：写在目标父节点内、被遮挡元素之后（XML 顺序即层叠顺序）。

#### 3. 程序接口规范

- 文本节点变量名与节点 `name` 一致，程序侧只允许改 `text` 与所属控制器页。
- 赋值模板（以跟庄为例）：

```lua
-- 0 次：不显示；1 次：跟庄；2 次及以上：跟庄×N
item.C_GenZhuang = times > 0 and 1 or 0
item.getChild("KW_Text_GenZhuang").text = times <= 1 and "跟庄" or ("跟庄×" .. times)
```

#### 4. 字符集覆盖

- `.fnt` 必须覆盖实际会出现的全部字符：中文业务词、`0~9`、乘号 `×`，并兼容大写 `X` / 小写 `x`（输入法差异）。
- 缺任一行运行时即缺字（显示空白），必须逐字符核对；`N` 位数为 1 位、2 位、10 位及以上三种宽度都要做不裁切校验。
- 字符宽度以 `.fnt` 的 `xadvance` 累计；文本节点 `size` 宽度必须 ≥ 最宽文本实际宽度。

---

### 范式二：加固定图片（GImage）

**适用**：新增固定贴图、角标、底板、装饰条、图标。

#### 1. 资源与路径规范

- 贴图物理路径规范：`<包>/atlas/<业务语义名>.png`，语义名使用业务词（如 `bg_genzhuang.png`），禁止 `img1.png`、`btn_1.png` 之类抽象命名。
- 必须登记到 `package.xml`：

```xml
<image id="<新id>" name="bg_genzhuang" path="atlas/bg_genzhuang.png"/>
```

- 跨包复用时只允许引用已登记资源 ID（`ui://<pkgId><resId>`），禁止复制副本到多个包。

#### 2. 九宫格（scale9grid）

- 需要随尺寸拉伸的底板/边框必须设置 `scale9grid="x,y,w,h"`（相对原图内边距），设置后节点 `size` 才可安全改变。
- 禁止对含渐变、描边拐角、异形纹理的整图随意拉伸；应改为九宫格或切分拼合。
- 图标、角标、头像框等固定尺寸图元不设 `scale9grid`，按原生尺寸摆放。

#### 3. 层级层叠要求

- XML 中节点顺序 = 渲染层叠顺序，后写者在上。
- 新增图片不得遮挡可点击区域与其他功能图元；若必须覆盖，需在清单中标注遮挡对象与避让方案。
- 同一版位新增多张图时，按“底板 → 装饰 → 内容 → 角标”顺序写入。

#### 4. 落地校验

- 原生尺寸与摆放 `size` 一致（或已设 `scale9grid`）。
- 图片实际像素密度与所在包一致，避免拉伸模糊。
- 资源已登记且路径大小写与磁盘一致。

---

### 范式三：加多状态 / 显隐（Controller + Gears）

**适用**：新增可按条件显示/隐藏、切换贴图、切换位置的状态元素。

#### 1. 控制器定义规范

- 控制器名规范：`C_<业务名>`（跟庄：`C_GenZhuang`），禁止 `controller1`、`c1`。
- 页面定义必须带中文释义，布尔语义固定为 0-隐藏 / 1-显示：

```xml
<controller name="C_GenZhuang" pages="0,隐藏,1,显示" selected="0"/>
```

- 默认页必须是“不改变现有视觉”的安全页（新增元素默认隐藏，取 `0`）。
- 多状态控制器（如 0/1/2 三种形态）每页都要有独立释义，禁止无释义页码。

#### 2. Gear 绑定规范

- 显隐：`<gearDisplay controller="C_GenZhuang" pages="1"/>`
- 换图：`<gearIcon controller="C_xxx" pages="1" values="ui://..."/>`
- 换位：`<gearXY controller="C_xxx" pages="1" values="1207,18" default="1207,39"/>`
- 换色：`<gearColor controller="C_xxx" pages="1" values="#FFFFFF"/>`
- `pages` 只列触发页；`values` 与 `pages` 一一对应、数量相等，禁止缺项。

#### 3. ★ 核心避让规范（空间共用必做）

**若新增元素与现有元素共用同一空间（同位置互斥显示、或新元素挤占原元素位置），必须为所有受影响的现有节点补 `gearXY` 位移联动。**

- 以跟庄标签为例：`KW_Text_GenZhuang` 固定占 `1194,65`，与承包标记同位互斥；自摸标签 `KW_Loader_Hu_Type` 必须新增：

```xml
<gearXY controller="C_GenZhuang" pages="1" values="1207,18" default="1207,39"/>
```

- 该节点原有的其他控制器 `gearXY` 必须保留，不得删除或合并改写。
- 多个控制器同时命中时，位移目标必须收敛到同一坐标（如 `C_GenZhuang=1`、`C_Contract=1/2` 都上移到 `1207,18`），否则会互相覆盖产生抖动/错位。
- 避让后必须回归全部状态组合：单开、双开、全关三种情况的位置与显示均正确。

#### 4. 程序接口规范

- 程序只操作控制器页码与数据字段，禁止直接改节点 `visible` / `xy`。
- 接口模板：`item.C_GenZhuang = 0 / 1`（0 隐藏，1 显示）。
- 默认态必须与既有版本一致：未接需求前（不赋值）视觉零变化。

---

### 范式四：加动效（Spine / Transition）

**适用**：新增吃碰杠字效、番型大字、全屏特效、界面切换动画。

#### 1. Spine 物理约束（硬约束）

**1 图片 = 1 动作 = 1 皮肤**：

- 一套 Spine 资产（`.json` + `.atlas` + `.png`）对应一张（图集）贴图；
- 每个皮肤（`skins`）对应一种业务形态，切换形态靠 `skin`，不是靠隐藏骨骼；
- 新增一种形态 = 在骨骼 JSON 内新增皮肤并补齐该皮肤全部插槽贴图；贴图图集容纳不下时必须新建一套资产，禁止“复用旧图 + 只加动作名”。
- 动画（`animations`）只描述时间线，不携带形态差异；同一皮肤多个动作必须共用该皮肤贴图。

#### 2. 资产登记与引用

```xml
<spine id="<新id>" name="GenZhuang" path="effect/GenZhuang.json"/>
```

- 节点使用 `loader3D`（或该包既有动效承载节点）引用 `url="ui://<pkgId><spineId>"`。
- 严禁仅凭资产名臆测内容：必须穿透 `.json` 的 `skins` / `animations` / `attachments` 三项确认业务形态与图元语义。

#### 3. Transition 关键帧规范

```xml
<transition name="t0" autoPlay="false" autoPlayTimes="1" autoPlayDelay="0">
  <item time="0" type="alpha" value="0" target="n12"/>
  <item time="0.2" type="alpha" value="1" target="n12"/>
</transition>
```

- `name` 规范 `t0`、`t1`…；`time` 单位为秒，必须严格递增排列。
- `type` 只允许：`alpha`、`xy`、`scale`、`rotation`、`color`、`visible`、`sound`、`skew`。
- 每个 `item` 必须指定 `target`（节点名或 `name`），禁止无目标关键帧。
- `autoPlay="true"` 仅用于纯装饰动效；涉及业务状态切换的必须 `false`，由程序 `PlayTransition` 触发。
- 动效时长需与业务节奏对齐（如结算标签出现 ≤ 0.3s），并在清单中标注起止状态。

#### 4. 落地校验

- 资产三件套（`.json` / `.atlas` / `.png`）齐全且已登记。
- 皮肤与动作枚举在清单中逐项列出，不写“若干”“多种”。
- 动效节点层级位于内容之上、全屏遮罩之下，避免遮挡交互。

---

## 三、范式选择与组合决策

1. **只加文字** → 范式一。
2. **只加贴图/角标** → 范式二。
3. **加元素且需按条件出现/切换** → 范式三（承载节点再叠加范式一或范式二）。
4. **加元素且挤占现有版位** → 范式三 + 强制避让（`gearXY`）。
5. **加播放型表现** → 范式四；若需显隐控制，再叠加范式三。
6. 一个改动涉及多个范式时，清单中必须按“资源 → 节点 → 控制器/Gear → 避让 → 程序接口 → 校验”顺序输出。

---

## 四、统一验收清单

- [ ] 业务分类为 6 类之一且唯一。
- [ ] 控制器命名 `C_xxx`、页码含中文释义、默认页安全。
- [ ] 文字节点含 `font` / `fontSize` / `align` / `autoClearText`，`.fnt` 字符集覆盖数字与乘号。
- [ ] 图片已登记 `package.xml`，需拉伸者有 `scale9grid`，层级不遮挡交互。
- [ ] 共用空间的现有节点已补 `gearXY`，多控制器同开时坐标收敛一致。
- [ ] Spine 遵守“1 图片 = 1 动作 = 1 皮肤”，皮肤/动作枚举完整。
- [ ] Transition 关键帧时间递增、目标明确、业务动效不自动播放。
- [ ] 程序接口仅操作控制器页与数据字段，默认态视觉零变化。
