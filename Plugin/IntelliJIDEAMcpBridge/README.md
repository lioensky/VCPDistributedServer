# IntelliJIDEAMcpBridge — IDEA MCP 桥接器

把 **IntelliJ IDEA 内置 MCP Server** 桥接成 VCP 同步插件。接通后，VCP 里的 Agent 可以直接让 IDEA 干活：读文件、打补丁、全局搜索、符号查找、重构、跑运行配置、调试、查数据库，以及管理 changelist 与单文件 hunk 分块提交。

- 零外部依赖，只用 Node.js 18+ 内置 `fetch`
- 自动按 IDEA 工具 `inputSchema` 做参数类型纠偏
- 自动注入 `projectPath`（多项目场景必备）
- 实测环境：IntelliJ IDEA 2026.3，协议 `2025-06-18`

---

## 1. 前置条件

### 1.1 IDEA 侧

1. IntelliJ IDEA **2026.3** 或更高（内置 `com.intellij.mcpServer`）。
2. 打开 **Settings → Tools → MCP Server**，启用服务，记下端点地址（默认 `http://127.0.0.1:64342/stream`，端口可变）。
3. 启用部分提交能力：**Settings → Version Control → Changelists → 勾选 "Allow putting changes within one file into different changelists"**。
   > 这是运行时开关，插件无法代开。不勾选时，两个 hunk 工具只会返回 `No partial-change tracker...`。

### 1.2 hunk 工具：需要额外安装自研插件

`list_file_hunks` 与 `move_hunks_to_changelist` **不是 IDEA 自带的**，来自自研插件 `idea-hunk-changelist-plugin`。

> 不装插件时，`idea_list_tools` 只能看到 92 个工具；装了才是 94 个，多出的正是这两个。

**安装方式**

自研插件已开源，源码与插件包见 GitHub：

```
https://github.com/kentel-CCC/idea-hunk-changelist-plugin
```

打开仓库的 **Releases** 页面下载插件包；若暂无 Release，可按仓库说明自行编译打包。

IDEA → **Settings → Plugins → 齿轮 → Install Plugin from Disk…** → 选中下载的 zip → 重启 IDEA。

**插件的依赖与实现要点**

| 项 | 说明 |
|---|---|
| 宿主版本 | IDEA 2026.3（`since-build=263` / `until-build=263.*`，死绑版本，升级 IDE 需重编） |
| 依赖扩展 | `com.intellij.mcpServer`（注册 MCP 工具）、`com.intellij.platform.vcs`（changelist 能力） |
| 数据来源 | `PartialChangesUtil.getPartialTracker` 取到 `PartialLocalLineStatusTracker`，由其持有 hunk 级 changelist 归属 |
| 移动实现 | 对命中的每个 hunk 逐个调用 `tracker.moveToChangelist(range, changeList)`（`HunkChangeListToolset.kt:98`），一次一个 `Range` |
| 反射调用 | 部分 API 为 Kotlin `internal`，`getRanges()` 与「当前 project」的获取通过反射绕过可见性限制（`HunkChangeListToolset.kt:130-150`） |
| 注册方式 | 实现 `com.intellij.mcpserver.McpToolset`，经 `com.intellij.mcpServer` 扩展点挂入，工具以 `@McpTool` 注解声明 |

**运行前置条件（缺一不可）**

1. 上面第 3 步的「Allow putting changes within one file into different changelists」已勾选
2. 目标文件已被 VCS 跟踪
3. 目标文件存在未提交改动

任一条件不满足，两个工具都会返回 `No partial-change tracker...`——注意这是**普通文本**返回，不带 `isError` 标志。插件已按错误串首行识别并转为 `status: error`，详见第 5 章。

**⚠️ 版本绑定与自行适配**

插件用 `idea-version since-build="263" until-build="263.*"` 死绑 IDEA 2026.3：

- 升级到 IDEA 2026.4 及以后，插件会被 IDE 禁用，需要在 IDEA 里重新编译打包
- 如需适配新版本，源码托管在 [kentel-CCC/idea-hunk-changelist-plugin](https://github.com/kentel-CCC/idea-hunk-changelist-plugin)，核心类为 `com.kentel.mcp.changelist.HunkChangeListToolset`（含 `$Companion`、`$RequestedHunk`），改完 `plugin.xml` 的 `since-build` / `until-build` 后重新打包即可

移植细节见文档 `idea-mcp-changelist分块工具-接口契约与移植说明.md` 第 3、6、8 节。

### 1.3 VCP 侧

插件目录：`VCPToolBox/Plugin/IntelliJIDEAMcpBridge/`

```
IntelliJIDEAMcpBridge/
├── IntelliJIDEAMcpBridge.js   # 主程序
├── plugin-manifest.json       # 插件清单
├── config.env.example         # 配置样例
├── README.md                  # 本文件
└── tool-cheatsheet.md         # 工具速查表（自动生成，可删）
```

`tool-cheatsheet.md` 由 `idea_cheatsheet` 命令自动生成，用于快速查阅 IDEA 全部工具的必填参数。首次调用时若不存在会自动拉取 `tools/list` 创建；也可随时删除，下次调用自动重建。

把 `config.env.example` 复制为 `config.env` 填写，或在 VCP 管理面板的插件配置里直接填。

### 1.4 可选：优化工具分类与摘要

VCPToolBox 的动态工具清单默认按插件名与描述自动分类。由于本插件名称含 `Bridge`，自动分类可能被归入「浏览器」大类；同时轻量清单的简述预算很小（约 6 token），自动截取的描述可能不完整。

若希望模型更准确地把 IDEA 工具与代码任务关联，可手动覆盖：

1. 打开管理面板 → **动态工具清单**
2. 在下方工具表中找到本插件，点该行的 **编辑说明**
3. 按需填写：

| 字段 | 建议值 |
|---|---|
| 人工简述 `brief` | `IDEA代码操作` |
| 人工分类 `categories` | `file_code/code_analysis` |
| 人工关键词 `keywords` | `IDEA,IntelliJ,重构,修改代码,移动方法,hunk,变更列表,补丁` |
| 人工完整说明 `fullDescription` | 留空（沿用插件自带说明） |

4. 保存后热生效，无需重启

> 此项为本地运行时配置，不影响插件功能本身；不配置也能正常使用。

---

## 2. 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `IDEA_MCP_URL` | `http://127.0.0.1:64342/stream` | IDEA MCP 端点，末尾必须 `/stream` |

| `IDEA_MCP_TIMEOUT_MS` | `60000` | 单次请求超时，重活可调大 |
| `IDEA_MCP_INIT_TIMEOUT_MS` | `15000` | 握手超时 |
| `IDEA_MCP_AUTO_COERCE` | `true` | 按 schema 纠偏参数类型，填 `false` 关闭 |

### 关于 `projectPath`（每次调用必须显式指定）

**标准用法是每次调用都显式传 `projectPath`。** 不做隐式默认——IDEA 常常同时开着好几个项目，猜错项目比报错更麻烦。

IDEA 同时打开多个项目、而调用没带 `projectPath` 时，会直接返回：

```
Unable to determine the target project for the current MCP tool call.
Currently open projects: {"projects":[{"path":"D:/AI/VCPChat"},...]}
```

正确写法（每个命令都要带）：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_changelists「末」,
includeFiles:「始」true「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

路径用正斜杠，末尾不带斜杠。

> **本插件不提供全局默认项目路径的配置项。** 目标项目必须由调用方传入，取值通常是当前工作区的根路径，或会话中提到的项目路径。这样即使 IDEA 同时开着多个工程，也不会因为「忘记传参」而静默操作到错误的项目。

---

## 3. 命令一览

| 命令 | 对应 IDEA 工具 | 用途 |
|---|---|---|
| `idea_list_tools` | `tools/list` | 列出全部 IDEA 工具，可用 `filter` 过滤 |
| `idea_cheatsheet` | `tools/list` | 工具速查表，按功能分组+必填参数，本地缓存；可用 `groups` 顺带指定分类 |
| `idea_set_tool_category` | 本地映射文件 | 指定工具的分类归属，持久生效 |
| `idea_call` | 任意 | 通用调用入口，按 `tool` 指名 |
| `idea_changelists` | `get_changelists` | 查变更列表 |
| `idea_file_hunks` | `list_file_hunks` ⚠️ | 查单文件 hunk 分块 |
| `idea_normalize_hunk` | `list_file_hunks` ⚠️ | 预览命中哪些 hunk，输出规范化移动参数（只读） |
| `idea_move_hunks` | `move_hunks_to_changelist` ⚠️ | 按 hunk 移入变更列表 |

⚠️ = 需自研插件 `idea-hunk-changelist-plugin`，见 §1.2。其余命令只用 IDEA 内置能力。

省略 `command` 但提供 `tool` 参数时，自动走通用调用。

### 关于 `idea_cheatsheet` 速查表

IDEA 暴露 94 个工具，全部写进 manifest 会让系统提示膨胀到 145 KB（这些描述会被 `{{VCPAllTools}}` 拼进上下文）。所以插件采用**按需生成**方案：

| 场景 | 行为 |
|---|---|
| 首次调用、文件不存在 | 实时 `tools/list` → 生成 `tool-cheatsheet.md` → 返回内容 |
| 文件已存在 | 直接读文件返回，省掉一次 IDEA 往返 |
| 传 `refresh:true` | 强制重新拉取并覆盖 |
| 手动删除文件 | 下次调用自动重建 |

**什么时候需要刷新**：IDEA 升级、安装/卸载插件（如 hunk 插件）、工具数量变化时。

### 工具分类的三种来源

速查表要按功能分组才能快速定位，但**插件本身是 Node 脚本，没有 LLM，无法真正「理解」每个工具属于哪一类**。所以分类采用三层策略：

| 优先级 | 来源 | 说明 |
|---|---|---|
| ① 最高 | `tool-category-map.json` | Agent 主动指定的映射，权威且持久 |
| ② 中间 | 内置词根启发式 | 只匹配词根（`xdebug_`→调试、`_sql`→数据库），不列举具体工具名，新增工具自动归位 |
| ③ 兜底 | 「其他」 | 前两层都没命中的工具 |

**为什么不用硬编码规则表？** 早期版本把 60+ 个具体工具名写死在代码里，IDEA 一升级、工具一改名，就全掉进「其他」。改成「Agent 指定 + 词根兜底」后，规则不会过时。

### 指定分类的方法

**方法一：单个工具**

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_set_tool_category「末」,
tool:「始」read_file「末」,
group:「始」📁 核心文件操作「末」,
regenerate:「始」true「末」
<<<[END_TOOL_REQUEST]>>>
```

**方法二：批量（推荐，一次搞定一组）**

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_set_tool_category「末」,
groups:「始」{"import_data":"数据库","inspect_import_file":"数据库","list_data_extractors":"数据库"}「末」,
regenerate:「始」true「末」
<<<[END_TOOL_REQUEST]>>>
```

**方法三：生成速查表时顺带指定**

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_cheatsheet「末」,
groups:「始」{"read_file":"📁 核心文件操作","apply_patch":"📁 核心文件操作"}「末」,
refresh:「始」true「末」
<<<[END_TOOL_REQUEST]>>>
```

映射写入 `tool-category-map.json`，形如：

```json
{
  "groups": {
    "read_file": "📁 核心文件操作",
    "xdebug_run_to_line": "调试"
  },
  "order": ["📁 核心文件操作"]
}
```

`order` 决定分组的显示顺序，Agent 指定过的分类排前面。

**发现未分类的工具时**：速查表顶部会提示

```
> ⚠️ 未分类：8 个（air_set_session_title、execute_tool、...）
> 可用 idea_set_tool_category 指定归属，或一次性传 groups 参数覆盖。
```

这时让 Agent 调一次 `idea_set_tool_category` 批量归类即可，之后不用再管。

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_cheatsheet「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

### 已知限制：单字母参数需用 `arguments`

VCP 层在处理平铺字段时，**单字母参数名（如 `q`）会丢失**，无法到达插件。这是 VCP 工具调用层的行为，与插件无关。

受影响最典型的是 `search_text`，它的主参数就叫 `q`。改用 `arguments` 传 JSON 即可：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_call「末」,
tool:「始」search_text「末」,
arguments:「始」{"q":"要搜索的内容","limit":20}「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

> 通用建议：参数名长度 ≤ 1 个字符时，一律用 `arguments`；其余情况平铺写法没问题。

---

## 4. 调用示例

### 4.1 看看 IDEA 提供了什么

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_list_tools「末」,
filter:「始」hunk「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

实测全量工具共 94 个（IDEA 2026.3），包含：
`read_file`、`create_new_file`、`apply_patch`、`search_text`、`search_regex`、`search_symbol`、`get_symbol_info`、`rename_refactoring`、`reformat_file`、`optimize_imports`、`build_project`、`get_file_problems`、`execute_run_configuration`、`execute_terminal_command`、`run_ide_script`、`git_status`、`get_changelists`、`list_file_hunks`、`move_hunks_to_changelist`，以及 Database / XDebug / JVM Debug / Coverage 等整组工具。

### 4.2 让 IDEA 读文件

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_call「末」,
tool:「始」read_file「末」,
arguments:「始」{"file_path":"src/main/kotlin/Main.kt","limit":80}「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

等价的平铺写法（不需要手写 JSON）：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_call「末」,
tool:「始」search_text「末」,
q:「始」PartialLocalLineStatusTracker「末」,
paths:「始」["**/*.kt"]「末」,
limit:「始」20「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

注意 `paths` 传的是字符串 `["**/*.kt"]`，插件会按 schema 自动转成数组；`limit` 的 `"20"` 会自动转成整数 `20`。

### 4.3 查变更列表

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_changelists「末」,
includeFiles:「始」true「末」,
maxFilesPerChangelist:「始」30「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

返回形如：

```json
{"changeLists":[{"name":"Default Changelist","id":"...","isActive":true,"changesCount":3,"files":["src/..."]}]}
```

### 4.4 查单文件 hunk

> ⚠️ 需先安装自研插件 `idea-hunk-changelist-plugin`，见 §1.2。

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_file_hunks「末」,
file:「始」src/main/kotlin/Foo.kt「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

返回：

```
Hunks in src/main/kotlin/Foo.kt:
#1: lines 12-30 (0-based [11, 30)) -> Default Changelist
#2: lines 58-66 (0-based [57, 66)) -> <none>
```

行号规则：
- `lines a-b` 是 **1-based 闭区间**
- `(0-based [x, y))` 是 `LocalRange` 原始值，左闭右开
- 插入点 hunk（`line1 == line2`）会显示成 `lines 5-4` 这种怪形态，属已知显示怪癖

### 4.5 预览 hunk 命中（避开插入点坑）

> ⚠️ 需先安装自研插件 `idea-hunk-changelist-plugin`，见 §1.2。本命令只读，不产生副作用。

IDEA 对**插入点 hunk**（在某行之后插入内容，`LocalRange` 的 `line1 == line2`）会显示成倒挂形态：

```
Hunks in src/Demo.java:
#1: lines 52-51 (0-based [51, 51)) -> Changes    ← 插入点，start > end
```

如果照抄 `52-51` 去调 `idea_move_hunks`，按文档 §6.5 的相交判定：

```
line1 == line2  →  start <= line1 && line1 < end   →   52 <= 51 && 51 < 51   →   false
```

**永远命中不到**。正确的移动区间必须是 `52-52`。

`idea_normalize_hunk` 就是干这个的：读 hunk 列表 → 解析 0-based 区间 → 按相交算法匹配你的行区间 → 输出可直接使用的 `hunks` 数组。

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_normalize_hunk「末」,
file:「始」src/main/kotlin/Foo.kt「末」,
hunks:「始」1200-1300「末」,
changelist:「始」Feature A「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

返回示例：

```
文件：src/main/kotlin/Foo.kt
请求区间：1200-1300（按 1-based 闭区间解释请求范围。）
IDEA 当前 2 个 hunk，命中 2 个。

命中的 hunk：
- #1　1-based [1230, 1230]　0-based [1229, 1230)　→ Changes
- #2　1-based [1235, 1236]　0-based [1234, 1236)　→ Changes

可直接用于 idea_move_hunks 的 hunks 参数：
["1230-1230", "1235-1236"]

若要真正执行移动：
command=idea_move_hunks, file=..., hunks=["1230-1230", "1235-1236"], changelist=Feature A
```

参数说明：

| 参数 | 必需 | 说明 |
|---|---|---|
| `file` | 是 | 项目相对路径 |
| `hunks` | 是 | 请求区间，支持 `"10-25"`、`"10-25,40-50"`、`["10-25"]`、`[{"start":3,"end":9}]`，单行写 `"42"` |
| `base` | 否 | `1-based`（默认）/ `0-based` / `auto`。`auto` 会在 1-based 零命中时自动改用 0-based 重试 |
| `changelist` | 否 | 填了会额外输出一条可直接复制的 `idea_move_hunks` 调用 |

### 4.6 按 hunk 移入变更列表

> ⚠️ 需先安装自研插件 `idea-hunk-changelist-plugin`，见 §1.2。此操作会真实改动 IDEA 的 changelist 归属。
>
> 建议先用 §4.5 的 `idea_normalize_hunk` 确认命中范围，尤其是涉及插入点 hunk 时。

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_move_hunks「末」,
file:「始」src/main/kotlin/Foo.kt「末」,
hunks:「始」["12-30","58-66"]「末」,
changelist:「始」Feature A「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

语义：**凡与请求区间相交的 hunk，整块移动**，不做块内切分。
`hunks` 支持三种写法：`"10-25"` / `"10-25,40-50"` / `["10-25","40-50"]`。

---

## 5. 实现要点

### 5.1 会话流程

每次插件调用都是一个独立进程，因此每次都会走一遍完整握手：

```
POST initialize          → 响应头 mcp-session-id
POST notifications/initialized
POST tools/list          （AUTO_COERCE 时）
POST tools/call
DELETE                   （尽力关闭会话）
```

后续请求必须带 `mcp-session-id` 与 `mcp-protocol-version` 头。

### 5.2 响应解析

IDEA 的服务端可能返回 `application/json`，也可能返回 `text/event-stream`。插件内置了一个最小 SSE 解析器：按 `\r?\n\r?\n` 切分事件，取 `data:` 行拼成 JSON，再按 `id` 匹配目标响应。

### 5.3 参数纠偏

VCP 的所有字段都是字符串。`AUTO_COERCE` 开启时，插件先 `tools/list` 拿到目标工具的 `inputSchema`，再按 `properties[key].type` 做转换：

| schema 类型 | 转换规则 |
|---|---|
| `boolean` | `"true"/"1"/"yes"/"y"/"on"` → `true`，`"false"/"0"/"no"/"n"/"off"` → `false` |
| `integer` | `"20"` → `20`，非整数原样保留 |
| `number` | 可解析数字则转换 |
| `array` | JSON 数组字符串 → 数组；逗号分隔/单值 → 单元素数组；元素按 `items` 递归转换 |
| `object` | JSON 对象字符串 → 对象 |
| `string` | 对象/数字 → 字符串 |

同时支持 `anyOf` / `oneOf` 里取第一个非 `null` 分支。

---

## 6. 常见错误

| 现象 | 原因与处理 |
|---|---|
| `无法连接 IDEA MCP 服务 http://...` | IDEA 没开、MCP Server 没启用、端口不对。去 Settings → Tools → MCP Server 核对 |
| `Unable to determine the target project` | 多项目未指定 `projectPath`。调用时传入当前工作区根路径，或会话中提到的项目路径 |
| `No partial-change tracker...` | 三种可能：① 没安装自研插件 `idea-hunk-changelist-plugin`（见 §1.2）② 没勾选 "Allow putting changes within one file into different changelists" ③ 文件未被 VCS 跟踪或无未提交改动 |
| `IDEA MCP 未提供工具 "list_file_hunks"` | 自研插件没装。装好后工具总数应从 92 变成 94 |
| `No pending changes in {file}` | 该文件当前没有未提交改动 |
| `Changelist not found: {name}` | 目标变更列表不存在。先用 `idea_changelists` 查，或用 `idea_call` 调 `create_changelist` 建 |
| `No hunk matched the requested lines` | 请求区间与任何 hunk 都不相交，先 `idea_file_hunks` 看实际范围 |
| `IDEA MCP 未提供工具 "xxx"` | 工具名拼错，或该工具所在插件未安装。用 `idea_list_tools` 确认 |
| `请求超时` | 重活（build / 全量搜索 / 检查）耗时超过 `IDEA_MCP_TIMEOUT_MS`，调大配置 |

---

## 7. 数据库工具（21 个）

IDEA 通过 MCP 暴露了一整套 Database 工具，全部走 `idea_call` 调用，本插件不另设便捷命令。

### 7.1 工具分组

| 分组 | 工具 | 验证状态 |
|---|---|---|
| 连接 | `list_database_connections`、`test_database_connection`、`create_database_connection`、`edit_database_connection` | 前两个已验证，后两个未验证 |
| 元数据 | `list_database_schemas`、`introspect_schema`、`list_schema_object_kinds`、`list_schema_objects`、`get_database_object_description` | 全部已验证 |
| 查询 | `execute_sql_query`、`preview_table_data`、`fetch_query_result`、`list_recent_sql_queries`、`cancel_sql_query` | 前四个已验证，`cancel` 未验证 |
| 跨库 | `execute_cross_db_query` | 已验证（有副作用，见 7.5） |
| 导入导出 | `export_query_result`、`import_data`、`inspect_import_file`、`inspect_import_query`、`list_data_extractors` | 仅 `list_data_extractors` 验证，其余**未验证**（会写数据或写文件） |

> 上表的「未验证」是真实状态：这些工具会改动数据或磁盘，没有主人授权时不做试探性调用。

### 7.2 参数名不一致（高频踩坑）

`test_database_connection` 接的是 **`id`**，其余连接类工具一律是 **`connectionId`**。写错会报 `required parameter 'id' missing`。

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_call「末」,
tool:「始」test_database_connection「末」,
arguments:「始」{"id":"30d38364-be2b-4329-84c7-be808e032307"}「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

### 7.3 schema 必须先 introspect

流程是 **列 schema → 看 `isIntrospected` → 必要时 introspect → 才能查对象/执行 SQL**。

`list_database_schemas` 返回：

```json
{"schemas":[{"databaseName":"","schemaName":"mysql","isIntrospected":true}]}
```

- `isIntrospected: true` → 可以直接 `list_schema_objects` / `execute_sql_query`
- `isIntrospected: false` → 先 `introspect_schema`，否则后续工具报 `Schema xxx is not found`

### 7.4 MySQL 的 `databaseName` 是空串

MySQL 只有 schema 层，没有 database 层，因此 `list_database_schemas` 报告的 `databaseName` 是 `""`。

**这个空串要原样传给后续工具**，不能自作主张填成 `"mysql"`：

```json
{"connectionId":"...","databaseName":"","schemaName":"mysql"}
```

传 `"mysql"` 通常也能跑通（IDEA 内部会归一化），但依赖这个巧合没有意义，按报告值传才是文档规定的行为。

### 7.5 `execute_cross_db_query` 会准备 DuckDB

跨库查询由本地 **DuckDB** 引擎实现。首次调用时 IDEA 会安装/准备该引擎，可能弹出下载提示——**这是 IDEA 的行为，不是插件在下载东西**。

普通单库查询请优先用 `execute_sql_query`，避免无谓触发引擎准备。

### 7.6 返回值结构与分页

`execute_sql_query` 返回 `{resultSetId, text}`，其中 `text` 是 CSV 文本。

结果较大时不要硬塞上下文，用 `resultSetId` 配合 `fetch_query_result` 分页取：

```json
{"connectionId":"...","resultSetId":"qr_ffa83f99","maxRowCount":100}
```

### 7.7 权限弹窗

IDEA 可能弹出数据访问授权确认框。主人点了拒绝时，工具返回：

```
User does not allow to read SCHEMA:mysql schema in mysql
```

这属于人为拒绝，不是插件或工具链故障。遇到时先看 IDEA 窗口有没有待确认的弹窗。

### 7.8 一个完整的读取示例

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」IntelliJIDEAMcpBridge「末」,
command:「始」idea_call「末」,
tool:「始」preview_table_data「末」,
arguments:「始」{"connectionId":"YOUR-CONNECTION-ID","databaseName":"","schemaName":"mysql","tableName":"s_area","maxRowCount":3}「末」,
projectPath:「始」D:/AI/VCPToolBox「末」
<<<[END_TOOL_REQUEST]>>>
```

---

## 8. 移植/扩展说明

文档 `idea-mcp-changelist分块工具-接口契约与移植说明.md` 里记录的算法与错误串，由 IDEA 侧插件实现，VCP 这边只做透传。因此：

- 保持错误串原样，便于上层 Agent 用文本匹配判断
- 需要新增便捷命令时，在 `handleRequest` 的 `switch` 里加分支，内部仍是 `invokeTool(...)`
- 需要结构化返回时，注意 IDEA 只返回一个文本块，没有 `structuredContent`，得自己解析文本

---

## 9. 快速自检

```powershell
# 1. 端点是否在听
Get-NetTCPConnection -State Listen -LocalPort 64342

# 2. 直接握手试一下
$body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}'
Invoke-WebRequest -Uri 'http://127.0.0.1:64342/stream' -Method Post -Body $body `
  -Headers @{ 'Accept' = 'application/json, text/event-stream' } `
  -ContentType 'application/json' -UseBasicParsing
```

响应头里出现 `mcp-session-id` 就说明通了。

---

作者：KENTEL-CCC&小鲸鱼 ｜ 版本：1.0.0