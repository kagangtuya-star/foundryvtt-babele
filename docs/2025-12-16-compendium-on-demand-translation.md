# Babele：Compendium 按需翻译（轻量索引 + 二次按量加载）技术方案与变更说明

日期：2025-12-16  
适用版本：Foundry VTT v13（模块 `babele` 当前工作区版本）

## 1. 背景与问题

现状（修改前/传统模式）：
- 世界 `ready` 后，Babele 会扫描翻译目录并对**每个 Compendium 包**的翻译文件执行 `fetch(...).json()` 全量加载（包含大量 `entries`）。
- 对于翻译条目数巨大的系统（例如 PF2e），这会显著延长世界进入时间，并造成网络与内存峰值。

需求：
- 世界载入时不要全量加载每个 Compendium 的完整翻译内容。
- 仍然要在 Compendium 列表与索引中看到“包名/文件夹名/标题”的翻译（等价于原先表现），以满足侧边栏/搜索类模块的使用体验。
- 真正读取某个 Compendium 的文档内容时，再按量拉取其完整翻译并完成二次汉化（字段映射/描述等）。
- 增加设置开关：`全量（传统）` 与 `按量（快速启动）`，可随时切换。

## 2. 总体方案（两阶段翻译）

### 2.1 启动期：轻量索引翻译（不加载 entries）
启动期只加载两类轻量文件：
- `labels.json`：用于翻译 Compendium 包名（`metadata.label`）。
- `titles.json`：用于翻译 Compendium 索引条目的标题（通常是 index 里的 `name`），以及 Compendium 内的文件夹名称（pack folders）。

启动期做的翻译范围（尽量保持“未修改前一样”）：
- Compendium 包名（Sidebar 中展示的包 label）
- Compendium 包内文件夹名（pack folders）
- Compendium 索引标题（index item name），供“只索引/搜索”类功能使用

### 2.2 使用期：完整翻译按需加载（读取文档时）
当 Foundry 真正读取某个 pack 的具体文档（非 index）时：
- 先加载该 pack 的完整翻译文件（可能多个来源文件合并）
- 再让 Foundry 读取文档数据
- 最后将翻译映射应用到文档对象（等价于传统模式）

关键点：
- “index 读取”不触发大翻译加载，只使用 `titles.json` 进行标题翻译。
- “document 读取”才触发 `ensurePackTranslationsLoaded(pack)`，加载完整翻译并二次汉化。

## 3. 轻量索引文件格式

### 3.1 labels.json
放置位置：与各 pack 翻译文件同目录（例如 `.../zh-cn/`）。

格式：
```json
{
  "pf2e.monsters-srd": "怪物（SRD）",
  "pf2e.feats-srd": "专长（SRD）"
}
```

语义：
- key：Compendium collection（例如 `module.pack` 或 `world.pack`）
- value：显示用译名（用于 `metadata.label`）

### 3.2 titles.json
放置位置：与各 pack 翻译文件同目录。

格式：
```json
{
  "pf2e.monsters-srd": {
    "titles": {
      "Brimstone Rat": "硫磺鼠 Brimstone Rat",
      "Bugbear Marauder": "熊地精掠夺者 Bugbear Marauder"
    },
    "folders": {
      "Animals": "动物",
      "Humanoids": "类人"
    }
  }
}
```

语义：
- `titles`：用于翻译 Compendium index 的条目标题（index 的 `name`）
  - 默认抽取规则为：`entries` 顶层的键（原始标题）映射到该对象的 `name`
  - 可选 `--deep` 模式会额外递归抽取嵌套 `name`（可能显著增大文件，且易误匹配）
- `folders`：用于翻译 pack 内文件夹名（pack folders）

## 4. 转换脚本（从完整翻译文件生成轻量索引）

脚本路径：
- `tools/generate-light-index.mjs`

用法：
```bash
node tools/generate-light-index.mjs --input <翻译目录>
```

输出（默认写到输入目录）：
- `<翻译目录>/labels.json`
- `<翻译目录>/titles.json`

可选参数：
- `--deep`：递归扫描 `entries` 内嵌对象的 `name`（不建议默认开启）
- `--include-folders`：包含 `_packs-folders.json` 的处理
- `--compact`：输出压缩 JSON
- `--no-recursive`：不递归扫描子目录

脚本输出日志现在包含：
- 包数量（`titles.json` 中包含多少 collection）
- 标题总条数（所有 pack 的 `titles` 之和）
- 文件夹总条数（所有 pack 的 `folders` 之和）

## 5. Foundry 运行时拦截点与翻译链路

### 5.1 拦截点：`CONFIG.DatabaseBackend._getDocuments`（libWrapper）
位置：
- `module/script/wrapper.js:12`

逻辑分支（按量模式）：
- 如果是 index 读取（`index ?? options.index` 为真）：
  - 若 pack 已有完整翻译：走 `translateIndex(result, pack)`（传统逻辑）
  - 否则走 `translateIndexTitles(result, pack)`：只用 `titles.json` 翻译 index 标题
- 如果是文档读取（非 index）：
  - 先 `ensurePackTranslationsLoaded(pack)` 加载该 pack 完整翻译
  - 然后翻译并返回 Document 实例数组（传统逻辑）

### 5.2 启动期（ready）行为
位置：
- `module/script/babele.js:23`

新增设置项决定路径：
- `full`（传统）：
  - 与修改前一致：初始化后对每个 pack 翻译 index，并初始化树/文件夹名
- `ondemand`（按量）：
  - GM 共享 `labels/titleIndex` 给玩家（用于无 `FILES_BROWSE`）
  - 应用 `labels` 翻译包名
  - 应用 `titles` 翻译 index 标题
  - 翻译 pack folders（来自 `titles.json[collection].folders` 或特殊 pack folders 翻译）

注意：
- `pack.initializeTree()` 可能会重建索引结构，因此当前实现采用“先 initializeTree，再翻译 index/folders”的顺序来避免翻译被覆盖。

## 6. 初始化与缓存策略

### 6.1 初始化拆分
核心入口：
- `module/script/babele.js:207` 的 `Babel.init()`

新增：
- `isFullMode()`：读取设置 `babele.loadingMode` 判定
- `initFull()`：保留旧逻辑（全量加载 + 构建 `TranslatedCompendium`）

按量模式 init 做的事情：
- 扫描翻译目录下所有翻译文件（仍需 FilePicker browse）
- 建立 `collection -> urls[]` 的映射（但不 fetch json）
- 预加载“pack folders 专用翻译文件”（`*_packs-folders.json`）以翻译文件夹名
- 加载 `labels.json` 与 `titles.json` 并缓存到内存
- 预加载全局 mapping（`mapping.json`）以保证后续二次汉化一致性

### 6.2 按需加载（in-flight Promise 防抖）
`ensurePackTranslationsLoaded(collection)`：
- 如果该 pack 已经 `translated`：直接返回
- 如果正在加载：复用同一个 Promise（避免并发重复拉取）
- 加载完成后：
  - 构建 `TranslatedCompendium` 并注册到 `this.packs`
  - 将 translation 放入 `this.translations`（供 converters 使用）
  - 处理 `reference`（递归 ensure）
  - 处理 Adventure 的 `collection-items` 兼容逻辑

## 7. 数据合并与覆盖规则

### 7.1 多来源目录合并
存在多个翻译来源目录时（多个模块/自定义目录/系统目录）：
- `labels.json`：后加载的目录覆盖前者相同 key
- `titles.json`：按 `collection` 深合并：
  - `titles`：Object.assign 合并（后者覆盖同 key）
  - `folders`：Object.assign 合并（后者覆盖同 key）

### 7.2 完整翻译合并
同一个 pack 可能存在多个翻译文件（多个目录同名 pack json）：
- label：后者覆盖/补充
- entries：
  - 旧格式数组：拼接
  - 新格式对象：浅合并 key
- mapping：浅合并 key
- folders/types/reference：按类型做合并/去重

## 8. 设置项与可回滚性

新增设置项：
- `babele.loadingMode`（world scope，config 可见）
  - `full`：全量（传统）
  - `ondemand`：按量（快速启动）
  - 切换后自动刷新页面

新增内部 settings（world scope，config=false）：
- `babele.labels`：GM 共享给玩家的 labels 数据
- `babele.titleIndex`：GM 共享给玩家的 titles 数据

## 9. 已实现的代码变动清单（关键文件）

### 9.1 核心逻辑
- `module/script/babele.js`
  - 拆分 `init`：新增 `initFull()` 与按量初始化路径
  - 新增 `labels/titles` 的加载、应用、GM 下发与缓存
  - 新增 `translateIndexTitles`：只用 titles 索引翻译 index 标题
  - 修改 `translatePackFolders`：按量模式下从 `titles.json` 提供 folders 翻译

- `module/script/wrapper.js`
  - 按量模式下：index 读取不加载完整翻译，只翻译标题；document 读取才触发 `ensurePackTranslationsLoaded`

### 9.2 设置与 UI
- `module/script/settings.js`
  - 新增 `loadingMode` 开关
  - 新增 `labels/titleIndex` 的内部存储

- `module/lang/*.json`
  - 增加 `LoadingMode` 文案键（各语言各自翻译）

### 9.3 工具链
- `tools/generate-light-index.mjs`
  - 从完整翻译文件生成 `labels.json` 与 `titles.json`
  - 增加 `--deep`（可选递归抽取）

## 10. 约束、风险与后续建议

### 10.1 约束
- `titles.json` 的标题翻译依赖于翻译文件 `entries` 的结构是否包含顶层 `name`。
- 如果某些包仅靠动态 mapping 翻译，而 `entries` 顶层不含 `name`，则启动期“标题翻译”无法从轻量索引获得，只能等内容读取后再翻译（或需要专门生成标题索引）。

### 10.2 风险
- `CONFIG.DatabaseBackend._getDocuments` 属于内部 API 名称，Foundry 小版本可能变动；如出现兼容问题，可考虑改为 wrapper `CONFIG.DatabaseBackend.get`（需再验证参数结构）。

### 10.3 性能建议（如果仍需更快启动）
目前为了满足“搜索模块”需求，按量模式仍在 `ready` 遍历 `game.packs` 并执行 `initializeTree()`，这可能仍然有一定代价（但不再下载大翻译文件）。
若要进一步提速，需要研究目标“搜索模块”到底依赖哪些数据：
- 如果只需要 `pack.index`：可尝试仅 `getIndex()` 而不初始化完整 tree
- 如果只需要 UI 展示：可延迟到用户展开 compendium 面板时再初始化

