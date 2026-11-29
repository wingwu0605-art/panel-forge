# NEXT.md · 交接单（给下一个会话的我）

> 现在这个仓库已经有几百个提交、功能很多。**新会话先读这个文件**，不要盲目全量读代码。
> 最近一轮：修好「这一格的分镜」段（它其实一直是空的）、角色卡可导出/导入、生图尺寸按模型枚举走、
> 加零依赖目视检查工具；接着把手机端「拖动/缩放卡」从根上修了（拖动不再重建整页，图片走 Blob）；
> 再接入 Klecks 做「绘制这一格」；最后**换掉许可**（软件不可商用 / 产出物可商用）并产出**画师版独立入口**。
> 第五节是这轮的结论与实测数字，别重复查。
> **再下一轮（2026-11）**：模板库从 138 套扩到 **4938 套**（日漫 / 韩漫条漫 / 国风 / 通用 各 1200 套扩展 + 原来的 138 套精选），
> 见「五之四」——**改模板库之前必读**，尤其是「包是数据、只能 --append」那条。

## 〇、三个网页 + 许可（先看这条，别搞混）

| | 入口 | 说明 |
| --- | --- | --- |
| AI 版 | `index.html` → `https://…/panel-forge/` | 原来的完整版（AI 导演 / 生图 / 候选图都在）|
| 画师版 | `painter.html` → `https://…/panel-forge/painter.html` | 同一份源码，AI 界面默认收起，只留分镜 + 绘制（面板管理里还能开回 AI）|
| 纯粹版 | `pure.html` → `https://…/panel-forge/pure.html` | 同一份源码，**没有 AI 作画、保留 AI 分镜**：作画的界面拿掉 + 生图接口锁死；AI 分镜默认开着，可一键关掉 |

- 本地预览：画师版 `?mode=artist`，纯粹版 `?mode=pure`（`painter.html` / `pure.html` 只是构建时预先注入
  `window.PF_PAINTER` / `window.PF_PURE` 的同一页）。`PURE` 隐含 `ARTIST`，画师版有的改动纯粹版自动有。
- 纯粹版 = **没有 AI 作画、保留 AI 分镜**（K 的原话：不要任何 AI 作画的功能；保留让 AI 分镜的能力）。改代码时别破坏：
  - 两个标记：`data-ai-only` = 任何 AI 功能（画师版 / 纯粹版的 AI 开关管它）；`data-no-pure` = **作画相关**
    （生图 / 提示词 / 候选 / 形状开头词 / 风格跟随 / 角色参考图 / 真正全自动 / 批量出图 / Key 面板里生图那几项 / 开发者链接），
    纯粹版里永远不出现。纯粹版专用的替代说明加 `data-pure-only`。CSS 认 `:root[data-pure]`（启动脚本最先写）和
    `body[data-mode="pure"]`；纯粹版关掉 AI 分镜时 `body[data-ai="off"]` 把剩下的 `data-ai-only` 也收掉。
    **新加作画界面必须带 `data-no-pure`**，新加 AI 分镜界面带 `data-ai-only`，否则会漏进 / 漏出纯粹版。
  - 代码：`app.js` 的 `withoutDrawing()` 把 `prompts / imageGenerate` 换成直接抛错（`纯粹版不含 AI 作画`），
    并给 `aiSplit` 带上 `textOnly: true`（`lib/llm-core.mjs` 的 `SYSTEM_SPLITTER_TEXT`：不让模型写生图提示词）；
    纯粹版不调 `bindRefs / loadChars`（角色参考图只给生图用）；`auto-mode.mjs` 只有 off / story，story 跳过「AI 优化提示词」；
    `panels.mjs` 纯粹版默认 AI 开、存在 `pure2` 下（第一版纯粹版存过 ai:false）；`keys.mjs` 不提生图；右键菜单没有「AI 生成这一格」。
  - 分镜表 / 导出 Markdown：纯粹版没有「建议出图」列和提示词，换成构图提示。
  - 视觉测试 `pure-mode`（⑨b）用一个带 CORS 的本地假模型实跑浏览器直连：AI 排戏 / AI 切原文 / 分镜自动都通、
    切原文请求里没有生图提示词、作画入口和字都看不到、生图接口拒绝、关掉 AI 分镜后一个「AI」都不剩且刷新后记得。
- `scripts/build-static.mjs` **一次产出三个入口**（`sheet.html?ed=pure|painter` 的返回链接也回对应版本），
  别手工改 HTML，改 `web/index.html` + 构建即可。
- **许可**：仓库根的 `LICENSE` 是「源码可见、非商业」自订条款 —— 软件本身不可商用，
  但**用它的产出物可以商用**。第三方组件（Klecks / perfect-freehand）仍是 MIT，
  单列在 `THIRD-PARTY-NOTICES.md`，那条不能被我们的许可限制。
- ⚠️ 历史包袱：本仓库早期是 MIT 且在 GitHub 公开过 —— **已经按 MIT 拿到的副本收不回来**，
  新许可只对之后的版本生效。要「干净」，得从新仓库 / 新版本号开始。

## 〇之二、仓库可见性的两次转折（2026-10）

**第一次：转私有（闭源）** —— 已作废，仅留记录。

- 曾把仓库设为 private，Pages 因此停用（Free 账号的 Pages 只支持公开仓库），
  `.github/workflows/pages.yml` 被删除。

**第二次：重新开源（当前状态）** —— 用户决定「临时开源」：

- 可见性：**public**；线上地址恢复：<https://wingwu0605-art.github.io/panel-forge/>
- `.github/workflows/pages.yml` 已恢复，且**发布前先跑三道闸**：
  `test-units` / `validate` / `check-contrast`，任一失败不发布。
- 许可：**PolyForm Noncommercial 1.0.0** —— 代码禁商用，**产出物可商用**。
  完整说明见 `LICENSE-OUTPUTS.md`（含"什么情况要商业授权"的边界清单）。
- 措辞纪律：这是 **source-available（源码可见）**，不要说成 "OSI 开源"
  —— OSI 许可证不允许禁止商用，两者不可兼得。
- 提醒仍然成立：开源只公开源码，**产物本来也是公开的**；不要把 API Key 写进仓库
  （我们的 Key 只存在浏览器 localStorage，构建产物里没有）。
- 若以后要再转私有：记得同时删/关 Pages 工作流，否则 push 会红。

## 一、跑起来（Windows，node 不在 PATH）

```powershell
$env:PATH = "D:\nodejs;$env:PATH"
cd "D:\harness workspace\新建文件夹\panel-forge"
node server.mjs                 # http://127.0.0.1:7311/
node scripts/build-static.mjs   # 生成 site/ 给 Pages（会自动给 css/js 打内容哈希版本号）
node scripts/validate.mjs       # 4938 套模板版面体检（精选 138 + 扩展 4800）
node scripts/test-units.mjs     # 25 项纯函数：生图尺寸映射（不启服务器）
node scripts/test-api.mjs       # 41 项（要先 node server.mjs）
node scripts/test-llm-mock.mjs  # 22 项（自己起 mock 在 7399，先确保 7399 没被占）
node scripts/visual-check.mjs   # 43 项目视检查：自己起 headless Chrome，截图到 out/shots/
node scripts/perf-bench.mjs     # 拖动性能赛跑：灌 N 张图 → 合成拖动 → 报帧率/重绘/存盘
```

页面上的两个自查开关：`?dbg=1` 底栏一行状态；`?perf=1` 左下角性能浮层（帧间隔 p95、render/patch 次数、存盘量）。

线上：https://wingwu0605-art.github.io/panel-forge/
仓库：https://github.com/wingwu0605-art/panel-forge （Pages 从 main 自动构建，CI 跑 validate + test-units + build）

推送：`git push origin main` 即可（GitHub 凭据已缓存在 Windows 凭据管理器）。

## 二、目录速查

| 路径 | 内容 |
| --- | --- |
| `lib/library-*.mjs` | 138 套**精选**模板（手做；jp 40 / cn 38 / kr 40 / core 20）|
| `lib/packs/{jp,kr,cn,core}.mjs` | 4800 套**扩展**模板（每类 1200，`gen-library.mjs` 的产物，**别手改**）· `decode.mjs` 把紧凑条目解回模板 |
| `lib/library.mjs` | 总装：精选载入即算几何，扩展是「懒模板」（`slots` 是 getter，第一次读才展开并缓存）· `meta()` / `slim()` / `COUNTS` |
| `scripts/gen-library.mjs` · `scripts/libgen/` | 扩展模板生成器：`beats`（戏路→节拍→格子轻重）· `grammar`（各家版面语法）· `quality`（体检 + 去重指纹）· `label`（景别 / 标签 / 戏路 / 名字 / 说明）· `rng`（固定种子）|
| `lib/align.mjs` | 节拍 ↔ 格子对齐（`matcher.mjs` 和生成器共用；放单独文件是为了生成器不必加载整个模板库）|
| `lib/board.mjs` | **规则分镜**：原文 → 镜头单元（去标题、按句切、判戏：环境交代 / 动作 / 突发 / 反应 / 对白 / 细节 / 内心 / 叙述）→ 动态规划按景别 / 格子大小 / 字数分进每格（最多留 1 格无字）；`desiredPanels` 给挑版式用 |
| `matcher.pickPageTemplate` · `chapterContext` · `notePagePick` | **逐页挑版式**：全自动和 `planStory` 用。画风 / 阅读方向 / 画幅第 1 页定、全章跟着走；用过的不再用；和上一页同骨架扣分 |
| `lib/sheet-page.mjs` | 全部模板一览页（`/api/sheet` 与静态版 `sheet.html` 同一个页面，浏览器里分批画）|
| `lib/matcher.mjs` | 规则引擎 + `buildPlan()`（**提示词就是这里拼的**）|
| `lib/shapes.mjs` | 10 类格子形状 → `prefixEn/prefixZh/suffixEn/suffixZh` |
| `lib/svg.mjs` | 整页 SVG 渲染器（服务端/浏览器共用）+ `imageAttrs()`（热路径补丁与渲染共用同一份计算）|
| `lib/llm-core.mjs` | 浏览器/Node 共用：prompt 常量、`chat()`、`aiDecide`、`optimizePrompts`、`generateImage`、`fitImageSize` |
| `lib/llm.mjs` | Node 入口：读 `LLM_*` 环境变量后转交 core |
| `web/app.js` | 编辑器主干：画布渲染 / 选格拖图 / 气泡 / 分镜表 / 生图（~3300 行，**原生 ES module，`state` 不挂在 window 上**）|
| `web/ctx.mjs` | 模块间共享能力的 `app` 对象（`app.renderStage()` 等，app.js 启动前填好）—— 功能模块别 `import` app.js |
| `web/theme.mjs` | 外观：明暗 × 风格 × 强调色 + 语言 + 减弱动效（`<html>` 上的 `data-scheme/style/accent`）|
| `web/motion.mjs` | 动效：Web Animations 预设 `fx`、`staggerIn`、`withTransition`（View Transition）、`setFold` |
| `web/dialogs.mjs` | 原生 `<dialog>`：`openModal` / `closeModal` / `sheet()`（动态弹窗都用它）· `ask()` / `askText()` 代替浏览器的 confirm / prompt |
| `web/i18n.mjs` · `i18n/strings.tsv` | 界面翻译：DOM 文本映射引擎（句式、分段、单复数、反查）· 词库一张表（中 / 英 / 印尼 / 日）。**加文案就在 TSV 加一行**，跑 `node scripts/i18n-build.mjs` 生成 `web/i18n/*.mjs`；作品内容（台词、气泡、角色名）标 `translate="no"` |
| `web/drafts.mjs` · `storage.mjs` | 草稿（IndexedDB，图片按页分开存 Blob）· localStorage 键名总表 `KEYS` |
| `web/keys.mjs` · `refs.mjs` · `inbox.mjs` · `auto-mode.mjs` · `paint-ui.mjs` | Key 管理 · 角色参考 · 拖放粘贴收件箱 · 全自动 · 绘画入口 |
| `web/paint.mjs` | 兜底轻量笔（笔刷/撤销/多边形裁剪）；外部引擎起不来时用它 |
| `web/paint-host.mjs` | 外部绘画引擎的适配层（iframe + 同源直调），换引擎只改这里 |
| `web/klecks/` | Klecks 的预构建产物 + 我们写的 `embed.html`；**升级步骤见该目录 README** |
| `web/vendor/perfect-freehand.mjs` | 唯一的第三方运行时依赖（MIT，压感笔画轮廓）|
| `web/api-static.js` | 静态版 API（规则引擎在浏览器里跑 + 直连模型）|
| `server.mjs` | 零依赖 HTTP 服务：页面 + `/api/*` |
| `scripts/visual-check.mjs` | 目视检查：headless Chrome + CDP，按场景点按钮、量几何、截图（也能 `import` 出来当驱动用）|
| `scripts/perf-bench.mjs` | 拖动赛跑：报告帧率、拖动中整页重绘次数、存盘字节（前后对比靠它）|
| `scripts/page-eval.mjs` | 在真浏览器里临时跑一段 JS 查一件事（比 `?dbg=1` 灵活），**表达式请用 `--file=`** |

## 三、提示词是怎么生成的（用户最常问）

`lib/matcher.mjs` 的 `buildPlan()`：

```
① shape.prefixEn（形状开头词）
② role.prompt（景别/机位）
③ beatEn()（叙事节拍）
④ subject: <AI 排戏给的 content>，没有则是占位符
⑤ style.prompt（画风包 jp/cn/kr）
⑥ shape.suffixEn
⑦ aspect ratio x:y
⑧ subject centered in the safe area, generous headroom and margin for cropping
⑨ single panel, no text, no speech bubble, no panel border
```

`negative = dedupeTerms(shape.negative, style.negative, COMMON_NEGATIVE)`
另外还有 `promptShort`（精简版）和 `promptZh`（中文版，以 `prefixZh` 开头）。

## 四、当前功能清单（都已上线）

- 4938 套模板浏览（一次 48 套、滚到底续上；「来源」可筛 精选 / 扩展）/ 镂空 / 拖图粘贴 / 按阅读顺序填充
- 剧情 → 规则匹配（26 戏路 / 1150 关键词）
- 每格：本格句子、中英形状词（各带复制）、「这里应该是」建议句
- 气泡：14 种、可拖/缩/转/调透明度、放进气泡
- 撤销重做（60 步）、完整快捷键、`?` 快捷键表
- **多页**：页签 + 加一页 + 导出全部页（存 IndexedDB，关浏览器不丢）
  - 草稿拆两块存：`drafts/pages`（模板/句子/气泡/变换，KB 级）+ `drafts/img:<页id>`（图片 Blob，换图才重写）
- **手机编辑页四个模块**：说什么 / 图片 / **分镜** / 气泡 —— 一次只显示一段，分镜那一栏带景别节拍画面台词构图 + 中英提示词
- **桌面右栏三段**：说什么（展开）/ 这一格的分镜（**默认收起**，标题行给小结，如「人物登场」）/ 图片（展开）
  —— 首次来看是收起的，手动点开后会记住（`pf.slotsec`）
- **图片**：插入即按长边 2000 降采样并转 Blob，DOM 里用 blob URL；
  拖动/缩放只改 SVG 属性（不重建整页），导出时才把 Blob 转回 data URL
- **角色参考图**：多角色卡、512px 压缩、跨页复用、生图时自动注入（提示词层 + 图片层）
  - **导出 / 导入**：一键存 `角色卡-YYYY-MM-DD.json`（参考图以 base64 内嵌），队友导入即用；
    按「名字＋第一张参考图」去重，重复导入不会堆一份，坏文件只提示不动数据
- **AI 导演**：二级菜单管理多家 Key（DeepSeek/OpenAI/硅基流动/Anthropic/Moonshot/自定义），可切换
- **AI 生图**：三服务商、尺寸按模型枚举自适应、候选图（重画/换一张）、每格独立
- 静态版直连模型（浏览器直连，失败回落本机服务端）

## 五、上一轮「尚未目视验证」的三条 —— 已验完，结论如下

1. **「分镜表」标签页删掉、信息并入小框的「这一格的分镜」段** → 当时其实是**坏的**：
   `renderSlotBoard()` 写了但**从来没被调用**，所以那一段永远是空的。
   已修：在 `renderSlotPanel()` 里统一调用它（换格子、重新匹配、AI 排戏后都会自动刷新）。
   顺手去重：画幅比 / 整页占比 / 导出像素 / 建议出图 留在「图片」段的 `#slotKv`，
   景别 / 节拍 / 画面 / 台词 / 构图 + 中英提示词归「这一格的分镜」，两处不再重复。
2. **气泡面板收起后整个消失** → 现在**复现不出来**：桌面 1440 收起后 51px 仍在（标题行可见、
   内容高度归零、宽度撑满右栏），再点能展开；手机编辑页切到「气泡」模块也正常，
   点标题行不会把内容收没。当年那条 `min-height:46px` 兜底是有效的；
   线索里怀疑的「`data-mod` 被改走」**不成立**（收起不碰 `data-mod`）。
   `visual-check.mjs` 的 ②③ 场景已锁住这个行为，以后改样式会立刻红。
3. **小框是分段折叠**（`section.slot-sec` + `.sec-head` + `animateFold()`），不是整块折叠。
   分段折叠本身没问题 —— 上一轮看着像坏了（收起后再展开高度还是 0），
   其实是**第 1 条的连带**：那一段没内容，展开也没高度。修好第 1 条后一次通过。

## 五之二、手机端「拖图/缩放卡」—— 根因、改法、实测数字

**根因不是手机性能，是每帧都在重建整页 DOM。** 原来 `pointermove` → `renderStage()` →
`renderTemplateSVG()` 把整页拼成字符串 → `innerHTML`，而每张图的 `href` 是整条 base64；
8 张 1600×2000 的照片就等于**每帧 3.3MB 的字符串**要重新解析、8 个 `<image>` 重新解码。
iPhone 上还叠了三个放大器：单标签内存天花板（解码结果被丢弃后又要重解）、
满屏 `backdrop-filter` 每帧重新合成、触摸采样 60/120Hz。

改法（都在日常路径上，没有 feature flag）：

| 改了什么 | 位置 |
| --- | --- |
| 拖动/缩放图片只改被拖那个 `<image>` 的 5 个属性，不重绘 | `patchSlotImage()` / `refreshSlotImage()` |
| 拖动气泡只给它的 `<g>` 加 `translate`，松手才烘进标记 | `patchBubble()` / `refreshBubble()` |
| 拖动/缩放期间不存盘，松手才 `queueSave()` 一次 | `endDrag()` |
| 图片进 DOM 用 **blob URL**（不再是 base64）；显示用长边 ≤2000 的 JPEG | `imageAsset()` `IMG_MAX_SIDE` |
| 导出时才把 blob 转回 data URL（SVG 当 `<img>` 加载读不到 `blob:`） | `exportImageMap()` |
| 草稿拆两块：`drafts/pages` 只放小字段，`drafts/img:<页id>` 放图片 Blob，换图才重写 | `saveDraft()` / `loadDraft()` |
| 老草稿（data URL 图）首次加载就转成 Blob 并降采样 | `upgradeImages()` |
| 拖动中给 `<body>` 加 `.pf-dragging`：关掉底栏/气泡 dock 的实时模糊和页面投影 | `styles.css` |

**实测（`node scripts/perf-bench.mjs --n=8 --w=430`，桌面 CPU + 手机宽度视口）：**

| 指标 | 改之前 | 改之后 |
| --- | --- | --- |
| 拖动帧率 | 36fps（平均 27.7ms） | **60fps**（p95 16.7ms，零丢帧） |
| 拖动中整页重绘 | 每帧 1 次 | **0 次**（57 次属性补丁，单次 0.2ms） |
| 整页 SVG 标记 | 3.30MB | **16KB** |
| 页面里的 base64 | 3.29MB | **0** |
| 非热路径整页重绘（点格子） | 33ms | **1.5~2.4ms** |
| 改一句话后的存盘 | 3.29MB / 50ms+ | **1~2KB / 1~2ms** |

> iPhone 上还没实测（这轮只在桌面 headless 里量的）。要复测：手机打开
> `https://…/panel-forge/?perf=1`，拖一个格子，看左下角浮层的 fps / render / patch / 存盘；
> 或者 Mac + Safari 开发菜单连真机抓时间线。

**取舍（要改就改这两个常量）**：
- `IMG_MAX_SIDE = 2000`：存下来的图最长边 2000，够 2× 屏和 2000px 导出；
  导出 4000px 时会比原图软一点。要完整保真就调大，代价是解码更贵、草稿更大。
- 草稿里的图片是 Blob，不再写进 `pages` 记录里。**`currentPageSnapshot()` 必须带 `id`**，
  否则每次存盘都会换新页 id、指纹对不上，图片被反复重写（这个 bug 犯过一次）。

## 五之三、画师分支 P0：接外部绘画引擎（Klecks）

选型结论（问过一圈开源项目后定的）：
- **不走"自己写引擎"**，直接接现成的：[Klecks](https://github.com/bitbof/klecks)（MIT，Kleki.com 的底座，
  压感笔刷/图层/撤销都是现成的）。miniPaint 强在修图（滤镜/选区/仿章）但笔刷不读压感，留作以后「修图模式」。
- **不按终端分引擎**（iPad 用 A、桌面用 B 会毁掉肌肉记忆），只按终端分**输入适配**与**布局**。
- 交付路线：先 **A（网页版，本轮已做）**给朋友试 → 再 **B（原生壳 + 更强引擎）** → **C（和画师现有软件文件双向同步）**。

实现（壳与引擎解耦，换引擎只改一个文件）：

| 环节 | 位置 |
| --- | --- |
| 入口「绘制这一格」按钮（**格子标题行，常驻**） | `web/index.html` → `#btnPaintTop` → `openPaint()` |
| 另一个绘制入口（「图片」段里，段收起时看不到） | `#btnPaint` |
| 双击格子 → 进画布（**只在画师版**；AI 版仍是弹文件选择） | `onCanvasDblClick()` |
| 快捷键 `P` → 画这一格 | keydown 处理里 |
| **AI 出稿 → 画师接手**：候选图左上角 `✎` 用这张并直接进画布 | `applyCandAndEdit()` |
| **导出这一格的图**（图片段里，PNG/JPG） | `exportSlotImage()` |
| **绘制页「导出」**（按格子形状裁好的 PNG） | `exportPaintImage()` |
| **面板管理**（顶栏「⋯」→ 面板管理）：左栏 5 块显示/隐藏 + ↑↓ 排序 + AI 总开关 | `applyLayout()` / `renderPanelSheet()` |
| 铺满动画（从这一格长到全屏） | `animatePaintIn()` |
| 引擎适配层（iframe + 同源直调） | `web/paint-host.mjs` → `web/klecks/embed.html` |
| 按格子多边形裁切 + 回填成这一格的图 | `clipToSlot()` / `finishPaint()` |
| 兜底轻量笔（引擎起不来时） | `web/paint.mjs` + `web/vendor/perfect-freehand.mjs` |

关键点：
- Klecks 的 embed 是**单实例、挂 document.body、没有销毁接口** → 每次绘制开一个 iframe，
  一份文档一个干净实例；同源所以父页面直接调 `__pfKlecksPng()`，不需要 postMessage 协议。
- 画布尺寸 = 格子包围盒 × 2048 长边 → 画布比例天然等于格子 bbox，回填时才能 1:1 对上。
- 导出时按多边形 `ctx.clip` 再裁一次 → **斜切格/三角格外的像素一定被裁掉**（有自动测试断言）。
- 描线场景：这一格已有的图作为「底稿」层传进引擎；画完的 PNG 已包含它，直接当新图。

自动测试（`visual-check` 场景⑧，12 条断言）覆盖：引擎挂载 → 画布比例 → **CDP 真输入画出笔迹** →
完成回填成 blob → 笔迹进了最终产物 → 斜切格角落被裁掉 → 底图经引擎走一趟还能回来。

> 注：合成 `PointerEvent` 进不了 Klecks 的笔刷管线（它有自己的指针栈），自动化里必须用 CDP
> `Input.dispatchMouseEvent` 派发**可信**事件。

## 五之四、模板库扩到 4938 套（2026-11）

K 的原话：「帮我扩张我们的漫画模板库，让每一种模板都能达到上千量级」，范围是 **日漫 / 韩漫条漫 / 国风 + 通用**。
取舍（已定，别再问）：韩漫只做**竖屏条漫**（kr 的印刷页漫不扩）；国风 = **国风条漫 + 国风页漫 + 长卷**；
手做的 138 套原样保留，叫「精选」。

| 类 | 精选 | 扩展 | 扩展里的版式家族 |
| --- | --- | --- | --- |
| 日漫 `jp` | 40 | 1200 | `jp-page`（分段 + 斜切 + 越界插格）/ `jp-spread`（跨页）/ `jp-splash`（扉页大图）/ `jp-4koma` |
| 韩漫条漫 `kr` | 40 | 1200 | `kr-strip`（无框、按节拍留白）/ `kr-fast`（细线快节奏连打）|
| 国风 `cn` | 38 | 1200 | `cn-strip` / `cn-page`（粗墨框、悬挂格、题字格）/ `cn-longscroll`（长卷）/ `cn-4koma` |
| 通用 `core` | 20 | 1200 | `core-grid`（对齐网格）/ `core-bsp`（自由切分）/ `core-page` / `core-wide` / `core-poster` / `core-splash` / `core-strip` |

**生成一套的流程**（`scripts/gen-library.mjs` 的 `realize()`）：按权重挑家族 → 挑戏路 → `beatScript()` 排出这页的节拍
（冲击 / 全景重，眼神 / 反应轻，格子大小跟着节拍走）→ 家族的版面语法出盒子树 → `buildSlots` 算几何、放插入格、定阅读顺序
（插入格紧跟在它压着的那格后面读）→ 体检（重叠 / 出界 / 过小 / 覆盖率 / 比例 / 斜边太短）→ 配景别、标签、戏路、名字、说明 →
和已有的每一套（含精选、含别的类）比指纹，逐格顶点**平均位移 < 2.8% 且最大 < 9%** 算重复、丢掉。

**必须守的规矩**

- **包是数据，不是缓存**：id（`jpg-0001` / `krg-` / `cng-` / `cog-`）会被别人存进草稿和链接。种子固定（`panel-forge/<类>/v1`），
  不带参数重跑 = 逐字节复现现在的包（单独 `--culture cn` 也一样，已验证）。**改了生成器就只能 `--append`**
  （`node scripts/gen-library.mjs --append --target 1500`：已有的全留、新编号往后接、照样和全库去重）。
  真要整库重来，等于让所有旧 id 指向别的版式——先问 K。
- 名字 = `体系·结构·特征·#编号`，说明 = 固定子句用「；」连起来。**子句全在 `i18n/strings.tsv` 里**（batch-21），
  翻译引擎按 `·` / `；` / `、` 切开逐段翻，`{#n}` 匹配编号。生成器加了新子句 → `--phrases` 列出全部短语 → 补进 TSV →
  `node scripts/i18n-build.mjs`；`test-units` 会查 4800 套在 en / id 里一个汉字都不剩。
- 包的写法是 `export default JSON.parse('…')`（单引号字符串、一条一行）：比同样内容的对象字面量**解析快约 6 倍**，
  四个包 gzip 后约 300 KB。别改回对象字面量。
- **懒几何**：列表 / 筛选 / 搜索 / 匹配预筛只读元数据（`meta()`），画缩略图、打开模板、节拍对齐时才读 `t.slots`。
  新写的代码要遍历全库时**别顺手读 `slots`**，否则一下展开 4800 套（Node 里约 0.2 秒，手机上一秒上下）。要格数用 `t.panels`。
- **匹配**：`matcher.mjs` 拆成 `scoreCore`（只看元数据，同时给出分数上界）+ `scoreFinish`（节拍对齐，要几何）；
  `rankTemplates()` 按上界从高到低补算，上界低于当前第 k 名就停——结果和逐套全算完全一样，但只展开几十套。
  前几名每个「类|家族|格数」最多 2 套，免得一排全是同一种骨架；精选在分数接近时 +1.5。
- **界面**：模板库一次渲染 48 张卡（`GRID_PAGE`），`IntersectionObserver` + 「再显示 N 套」按钮续上；
  卡片右下角「精选」；筛选多了「来源」一行。`sheet.html` / `/api/sheet` 是客户端分批渲染（一批 60），`?culture=jp` 直达。
- 实测：生成整库约 11 秒；匹配 30–70ms（首次）；4× CPU 节流下首屏 1.7–1.9s（扩库前 1.5–1.8s）；
  每类不同骨架 788–949 种，2–12 格，每种戏路都有 200+ 套。

## 六、已知待办

- [ ] **iPhone 真机复测**上面那张表（`?perf=1` 浮层已经就位），确认 60fps 能兑现
- [ ] **真离线**：加 service worker 预缓存（`index.html / app.js / styles.css / lib / vendor / klecks`）。
      现在只是"不需要后端"，断网打不开。做软件（B）之后这条就不重要了，但网页版要给朋友试，建议先补
- [ ] 绘画 P1：① 打开绘制时把 Klecks 自带的「提交」按钮藏掉（现在和我们的「完成」重复）
      ② 画布外区域给个形状提示（现在能画到 bbox 角落，回填时才被裁掉，会让人困惑）
      ③ 分层草稿：`getPSD()` 已可用但**还没接** —— 现在存的是成图，重进只能接着画、撤不掉上一版笔画；
         接上 PSD 才能"非破坏性再编辑"。注意 PSD 体积大（一格几 MB），要先想好存哪、怎么清
      ④ 每格绘制结果目前固定 2048 长边，导出 4000px 会略软
- [ ] 「AI 出稿 → 画师接手」的候选图 `✎` 按钮还没有自动测试（候选图只有真调模型才产生）
- [ ] 画师模式：AI 全部收进「AI 工具箱」（`body[data-mode="artist"]` + 几处 `data-ai` 标记）
      → **已做 v1**：见下面「面板管理」，AI 由总开关控制，面板可增删；「AI 工具箱」（把 AI 功能集中到一个抽屉里）还没做
- [ ] 左右栏可删可加：现有 `[data-collapse]` 分块已经可以当注册表，加"记忆布局 + 拖拽排序 + 面板管理"
      → **已做 v1（左栏）**：显示/隐藏 + ↑↓ 排序 + AI 总开关 + 两套布局按模式分开记（`pf.layout.v2`）。
      还差：右栏（格子/导出）没纳入；拖拽排序没做（用 ↑↓ 代替）；「添加面板」只能从固定 5 块里挑
- [ ] 工程文件导出/导入（换设备、清缓存不丢作品）——离线可交付的另一半
- [ ] 每格「重画」加「同种子重绘」：**先把限制说清** —— `dall-e-3` / `gpt-image-1` 都不收 `seed`，
      能用的只有硅基流动一部分模型和 Stability。要做就按服务商分叉，别给不支持的模型硬塞参数
- [ ] 气泡 inspector 的滑杆（大小/旋转/透明度）还是走整页重绘 —— 现在一次只要 2ms，不急；
      真机上如果还涩，再按「只重画这一个气泡的 `<g>`」做
- [ ] 角色卡的导入目前只认本工具导出的格式（宽松兼容数组），没做「从别的工具迁移」
- [ ] 生图失败时的提示还可以更细（内容审核 / 尺寸 / 模型名 现在分开了，但比例类错误还没分）

## 七、踩过的坑（别再踩）

- **`init()` 必须在 `web/app.js` 最末尾调用**：模块里的 `const/let` 是「声明提升、初始化不提升」，
  如果在文件中间调 `init()`，它同步跑到的 `bindUI()` 会读到还没初始化的常量（TDZ）。
  以前这些读取都包在 `try/catch` 里，异常被吞了 → 表现成「折叠状态记不住」这种软故障，
  直到加了 `SLOT_SEC_OPEN` 才炸出来。改启动逻辑前先看文件最后的注释
- **dev server 的静态回退曾只对 js/css/html 生效**：`web/` 下的 png/woff2 本地全 404（线上正常，
  因为静态构建是把 `web/*` 拷到站点根）。现已改成任意扩展名都回落 `/web`，别再按扩展名开口子
- **`build-static.mjs` 是白名单拷贝**：新增文件/目录必须显式加进去，否则本地好好的、线上 404。
  `vendor/` 和 `klecks/` 已改成整目录拷贝
- **自动化测试要带 `?fresh=1`**：不带的话上一个用例存的草稿会在下次加载时恢复，把模板换掉，
  于是「某个 slot id 不存在」这种莫名其妙的超时就来了
- **PowerShell 调 node 传含双引号的 JS 参数会被吃掉引号**（`"#slotPanel"` 到了页面变成私有字段语法错误）。
  写 `node scripts/page-eval.mjs --file=out/dbg-xxx.js`，表达式放文件里；用完删掉（`out/dbg*.js` 已 gitignore）
- **改了函数不等于接通了**：`renderSlotBoard` 定义了却没调用，靠读代码看不出来，靠截图一眼就看出来。
  以后新写一个 `renderXxx()`，先搜一遍调用点
- **热路径写属性必须和整页渲染共用同一份计算**：`imageAttrs()` 在 `lib/svg.mjs` 里，
  两边都调它，否则拖动中算出来的几何和松手后重绘的差一两个像素，会看到图片「跳一下」
- **`data-slot` / `data-bubble` / `data-x,y` 是给热路径用的锚点**：整页重绘会换掉这些节点，
  自动化脚本里千万别提前抓节点（pointerdown 就可能触发一次重绘），每次用 `querySelector` 重查
- **`blob:` URL 不能进导出的 SVG**：SVG 当 `<img>` 加载时不解析 blob 子资源，导出必须换 data URL
- **`renderStage()` 的入场动画回调会重写底栏 `#footMsg`**（setTimeout 900ms 之后），
  任何想长期留在底栏的信息都会被它冲掉。`?dbg=1` 因此在 renderStage 里也走 `showDbgLine()`
- **`web/app.js` 是 ES module**：`state` / 函数都不在 `window` 上，自动化只能走 DOM（点按钮、派发事件）；
  `?perf=1` 时会挂一个只读的 `window.__pfPerf`（`reset()` / `snapshot()`）给脚本用
- **改 .bat 必须纯 ASCII**：cmd 按 OEM 码页解析，中文字节会把结构搞崩
- **改 HTML 不要用文本锚点 replace 猜层级**：上次把 caret 插进了标题的 `<div>` 里，导致换行错位
- 用 `Get-Content` 看 UTF-8 中文会乱码，用 node 读
- 折叠用 grid `0fr ↔ 1fr`：内容必须包在**唯一一层**子元素里（`.card-body-inner` / `.sec-inner`，JS 会自动包），
  否则多个子元素各占一行，收不到 0
- **外观只认 `<html>` 上的属性**：`data-scheme`（实际明暗）/ `data-style` / `data-accent`。`data-theme` 只记录「手动选了什么」，
  CSS 不看它；测试里要切暗色请设 `data-scheme`
- **颜色只写在令牌块里**（`styles.css` 开头的 `:root[...]`），组件里写 `var(--…)`；风格之间形态上的差异只写在「6 风格处理」一节。
  新加强调色或风格后跑 `npm run check:contrast`
- **侧栏收起 / 展开别用 View Transition**：整页截图交叉淡变，布局一变就是「整个界面闪一下」。
  现在的做法（`rails.mjs`）：WAAPI 插 `.layout` 的 `gridTemplateColumns`，栏里每块宽度钉在展开态、整块平移，
  收起期间挂 `.rail-closing` 保持展开态外观，放完才换图标条。列宽只改 `--rail-w-left/right` 变量，
  别在媒体查询里直接写整条 `grid-template-columns`（会把「收起」顶掉）
- **触屏双击 = 进编辑页，鼠标双击 = 选图**：手机浏览器双击后会补发 `dblclick`，`onCanvasDblClick` 只认鼠标
- **选中 / 悬停不走整页重绘**：`patchHighlight()` 只改高亮层；所以「改了内容」必须自己调 `queueSave()`，别指望下一次重绘顺手存
- **每一页的分镜表存在页快照里**（`segment` 这一页的原文、`plan` 这一页的分镜表、`name`）。换页 / 恢复草稿走
  `selectTemplate(id, { plan, segment })` 装回来；别在换页时按剧情框重算（以前就是这么把全自动的几页弄成同一份的）。
  `refreshScript` 发出去的规则重算带序号（`planSeq`），回来时这一页已经装了别的分镜表就作废——新加改分镜表的地方都走 `installPlan`
- **格子 id 必须唯一**：图片 / 台词 / 分镜都按 id 存。插入格以前因为 `makeSlot` 少传编号全叫 p1（644 套中招），`validate.mjs` 现在会拦
- **「要几格」只认指令式写法**（`explicitPanelCount`）：小说正文里「一格一格」「退了一格」是量词。
  新增说法时先在 `test-units` 的「长篇原文」一节里加正例和反例，别回到「出现『N格』就算」
- **分页用 `splitTextIntoPages`（按累计字数切）**：全自动和 `planStory` 共用，保证不丢字、每页有内容；别再各写一套
- **精选模板之间本来就有 26 对「同骨架」**（如 `jp-talk-4` / `jp-climax-eyes`：格子一样、戏路和景别不同），是手工有意为之；
  去重测试只查扩展的那 4800 套，别把精选也塞进去然后去「修」它们
- **单元测试里的版面体检要用和 `validate.mjs` 同一把尺子**（`minCoverage` 页漫 0.72 / 条漫 0.55）：
  `inspectSlots` 默认 0.82，条漫留白多，用默认值会误报上千套
- GitHub Pages 对 `.css/.js` 有 10 分钟缓存：`build-static.mjs` 已按内容哈希自动换 `?v=`，别再手改
- Render/公网部署**不要**配 `LLM_API_KEY`（无鉴权会被白嫖）；`/api/proxy` 要求 `x-pf-client` 头 + 内网黑名单

