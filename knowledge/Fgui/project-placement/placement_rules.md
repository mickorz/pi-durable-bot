# 知识库：FGUI XML 工程落位实战与语法速查 (placement_rules.md)

> 本文档配合 `01~05` 知识库使用，聚焦于目标 FGUI 客户端工程（CocosCreator/FGUI 体系）的 XML 文件编辑与资源登记物理规范。
> 供 Agent 在执行落位修改时查阅，确保产出符合 FairyGUI 编辑器解析标准与客户端运行时要求。

---

## 一、包配置（`package.xml`）资源登记规范

FGUI 每个包根目录下有一份 `package.xml`，所有图片、位图字体、Spine 动画及子组件必须在 `<resources>` 中登记。

### 1. 资源 ID 规范
- **包 ID 必须正好 8 位**字母数字（`<packageDescription id="…">`）——`ui://` 按前 8 位切分包 ID（见知识库 01「新建包的包 id 必须正好 8 位」）。
- **资源 ID 长度不固定**（现查各 `package.xml`，实测常见 5~6 位、也有 11 位），同一包内全局唯一。
- 引用格式：`ui://<8位包ID><资源ID>`，**无斜杠**（既有引用写法以现工程 XML 现查为准，应无一例外）。
- 组件 XML 里 `<image>` / `<component>` 的 `src` **直写资源 ID**（跨包另加 `pkg="<8位包ID>"`）；`<loader>` 的 `url`、`<list>` 的 `defaultItem`、`<text>` 的 `font` 用完整 `ui://` 地址。

### 2. 各类型资源登记示例
```xml
<packageDescription id="k9x0p2m1">
  <resources>
    <!-- 1. 普通图片（exported="true" 允许被其他包跨包引用） -->
    <image id="r001abcd" name="icon_tag.png" path="/atlas/" exported="true"/>

    <!-- 2. 九宫格图片（scale9grid="左,上,右,下" 边距） -->
    <image id="r002efgh" name="bg_panel.png" path="/atlas/" scale9grid="20,20,20,20"/>

    <!-- 3. 位图字体（texture＝贴图资源 id 直写，不带 ui://；照工程既有 font 登记现查抄写。
         成套分字符字形时可不写 texture，字形 png 逐个单独登记） -->
    <font id="r003ijkl" name="fnt_num.fnt" path="/fnt/" texture="r004mnop"/>
    <image id="r004mnop" name="fnt_num.png" path="/fnt/"/>

    <!-- 4. Spine 动效（require＝逗号分隔的资源 id 直写，不带 ui://；照工程既有 spine 登记现查抄写） -->
    <spine id="r005qrst" name="eff_act.json" path="/effect/" width="100" height="100" require="r006uvwx,r007yz01" atlasNames="eff_act" anchor="50,50" pma="false"/>
    <misc id="r006uvwx" name="eff_act.atlas" path="/effect/"/>
    <image id="r007yz01" name="eff_act.png" path="/effect/"/>

    <!-- 5. 组件登记 -->
    <component id="c001comp" name="CustomButton.xml" path="/component/" exported="true"/>
  </resources>
</packageDescription>
```

---

## 二、组件 XML 结构与控制器规范

组件 XML 文件位于 `assets/<包名>/component/<组件名>.xml`，核心结构包含 `<controller>` 与 `<displayList>`。

### 1. 控制器配置
```xml
<component size="1334,750">
  <!-- 业务控制器：仅新建控制器配中文语义页名，格式为 逗号分隔列表 -->
  <controller name="C_State" pages="0,默认,1,高亮,2,置灰" selected="0"/>

  <!-- 既有控制器导出：只允许修改 exported="true"，绝对禁止修改 pages -->
  <controller name="C_GameEnd" pages="0,none,1,win,2,lose" selected="0" exported="true"/>
  ...
```
- **格式转换**：上游工单中若表示为 `"0:默认,1:高亮"`，写进 XML 时必须转换为 `pages="0,默认,1,高亮"`。
- **默认页**：由 `selected="<默认页号>"` 决定。

---

## 三、显示列表（`displayList`）节点规范

所有视觉元素置于 `<displayList>` 节点下，由上到下决定渲染层级（后面的节点覆盖前面的节点）。

### 1. 坐标与尺寸纯整数契约
- 必须写为：`xy="<整数X>,<整数Y>" size="<整数W>,<整数H>"`；
- 严禁出现小数点（如 `100.5` 必须取整为 `100` 或 `101`）；
- 节点命名遵循知识库 05 的 `KW_{类型}_{名称}`。

### 2. 节点类型语法
```xml
<displayList>
  <!-- 1. 普通图片节点 -->
  <image id="n1_abcd" name="KW_IMG_Bg" xy="0,0" size="1334,750" src="r001abcd" fileName="atlas/icon_tag.png"/>

  <!-- 2. 普通文本节点 -->
  <text id="n2_efgh" name="KW_TXT_Title" xy="500,50" size="334,40" fontSize="26" color="#ffffff" align="center" vAlign="middle" text="标题文本"/>

  <!-- 3. 位图字体文本节点（font 指向 font 资源） -->
  <text id="n3_ijkl" name="KW_TXT_Score" xy="500,100" size="200,50" font="ui://k9x0p2m1r003ijkl" fontSize="32" text="123"/>

  <!-- 4. Spine 动效节点（必须使用 loader3D，url 指向 spine 资源） -->
  <loader3D id="n4_mnop" name="KW_ANI_Hu" xy="600,300" size="200,200" url="ui://k9x0p2m1r005qrst" align="center" vAlign="middle"/>

  <!-- 5. 可交互按钮（使用 component 且 extention="Button"） -->
  <component id="n5_qrst" name="KW_BTN_Confirm" extention="Button" xy="600,600" size="180,60">
    <Button downEffect="scale" downEffectValue="0.95"/>
  </component>

  <!-- 6. 列表组件（多麻将子/多项条目一律 GList） -->
  <list id="n6_uvwx" name="KW_LIST_Cards" xy="200,500" size="934,100" layout="row" colGap="4" defaultItem="ui://k9x0p2m1c002tile"/>
</displayList>
```

---

## 四、控制器联动属性（Gear）语法速查

### 1. 显隐联动（`gearDisplay`）
当且仅当控制器处于指定页时该节点显示：
```xml
<!-- 仅在 C_State 为 1 或 2 时显示 -->
<image id="n10_tag" name="KW_IMG_Tag" xy="100,100" size="50,50" src="r001abcd" fileName="atlas/icon_tag.png">
  <gearDisplay controller="C_State" pages="1,2"/>
</image>
```

### 2. 坐标联动（`gearXY`）
不同页码下节点处于不同坐标位置：
```xml
<!-- C_State 为 0 时坐标在 100,100；为 1 时在 100,120；为 2 时在 100,140 -->
<text id="n11_txt" name="KW_TXT_Desc" xy="100,100" size="120,30" text="说明">
  <gearXY controller="C_State" pages="0,1,2" values="100,100|100,120|100,140"/>
</text>
```

### 3. 颜色/外观联动（`gearColor`）
```xml
<text id="n12_num" name="KW_TXT_Num" xy="0,0" size="50,20" color="#ffffff">
  <gearColor controller="C_State" pages="0,1" values="#ffffff|#ff0000"/>
</text>
```

---

## 五、常见踩坑与排查清单

1. **跨包引用缺少 exported**：
   - 现象：跨包引用资源后，FairyGUI 编辑器中呈现空白或丢图。
   - 解决：核实被引用的目标包 `package.xml` 中该资源是否带有 `exported="true"`。
2. **浮点数导致编辑器异常**：
   - 现象：编辑器打开时出现坐标警告或自动对齐失效。
   - 解决：检查所有新增节点的 `xy` 和 `size`，必须严格通过 `int()` 取整。
3. **Spine 未使用 loader3D**：
   - 现象：Spine 资源配置在普通 `<loader>` 下无法播放。
   - 解决：Spine 节点类型必须为 `<loader3D>`。
4. **既有控制器 pages 被覆盖**：
   - 现象：客户端代码切页枚举报错或业务表现错乱。
   - 解决：比对备份，既有控制器一律禁止改动 pages，仅允许配置 `exported="true"`。
5. **ui:// 写成带斜杠 / 包 id 不是 8 位**：
   - 现象：引用静默失效（不报错、不显示），或编辑器双击组件无反应、预览空白。
   - 解决：`ui://` 后直接跟 **8 位包 id＋资源 id（无斜杠）**；包 id 必须正好 8 位（详见知识库 01）。
