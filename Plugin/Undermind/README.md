# Undermind：在 VCP 中检索和阅读学术文献

Undermind 是一个 VCP 社区插件。它让 Agent 通过 [Undermind 官方 MCP 服务](https://www.undermind.ai/mcp/reference)访问**你授权的研究工作区**。例如，你可以让 Agent「查找城市绿化缓解热岛效应的实地研究，再从有全文的论文中核对测温方法」。检索、全文阅读和综述由 Undermind 执行；插件负责授权、传递工具请求，并把结果返回给 VCP。

它不是本地论文数据库，也不提供共享账号、订阅或付费论文访问权。**安装者需要自己的 Undermind 账号和 OAuth Client ID。**

## 能做什么

| 研究任务 | 使用方式 |
|---|---|
| 快速找论文、作者或引用 | `search_papers` 根据研究问题的摘要做语义检索；也可按作者查找或按 DOI、题名核对文献。 |
| 核对全文证据 | `read_pdfs` 可针对多篇可访问的 PDF 提问，例如「各研究的对照组如何设置？」。只有摘要时，不应把摘要说成全文证据。 |
| 做深度文献综述 | `launch_deep_search` 提交研究目标后立即返回，任务在云端继续。稍后查看进度、排序后的论文和综述，不需要保持对话连接。 |
| 接着上次的研究做 | 在同一工作区查历史检索、查看新增论文，或应用户要求保存笔记、整理论文。写入和删除会影响真实工作区，不是本地草稿。 |

具体工具及参数以账号当前返回的 `list_tools` 为准。

## 安装与首次授权

需要 Node.js 20 或以上版本。以下命令均从 **VCPToolBox 根目录**运行。

1. **安装插件。** 从商店安装，或将插件放在 `Plugin/Undermind/`。如果商店已安装依赖，可跳过下面的命令：

   ```sh
   npm install --prefix Plugin/Undermind
   ```

2. **准备自己的 Client ID。** 有预注册 ID 的安装者可以直接使用；也可向 `support@undermind.ai` 提供应用名和回调地址申请。另一种方式是在自己控制的公开 HTTPS 地址托管客户端元数据（CIMD）：返回 `application/json`，将下面的 `client_id` 替换为该文件的实际 URL。只公开应用名片，**不要上传本地配置或令牌**。

   ```json
   {
     "client_id": "https://your-domain.example/undermind-client.json",
     "client_name": "VCP Undermind Plugin",
     "redirect_uris": ["http://127.0.0.1:8787/callback"],
     "grant_types": ["authorization_code", "refresh_token"],
     "response_types": ["code"],
     "token_endpoint_auth_method": "none"
   }
   ```

3. **填写配置。** 首次安装时，将 [`config.env.example`](./config.env.example) 复制为同目录的 `config.env`，不要覆盖已有配置。填写 `UNDERMIND_CLIENT_ID`（预注册 ID 或上一步的 HTTPS URL）。`UNDERMIND_REDIRECT_URI` 默认为 `http://127.0.0.1:8787/callback`，必须与注册值完全一致。无需 API Key、账号密码或 Client Secret。

4. **授权并验证。** 用运行插件的系统账号执行：

   ```sh
   node Plugin/Undermind/auth.js login
   node Plugin/Undermind/auth.js status
   node Plugin/Undermind/auth.js tools
   ```

   第一条命令会打开浏览器并等待回环回调，密码只在 Undermind 登录页输入。以终端提示令牌保存成功为准。`status` 只检查本地状态；`tools` 能列出工具，才说明远端连接也成功。对于远程或容器部署，浏览器必须能访问 CLI 所监听的回环端口；`--no-browser` 只是不自动打开浏览器，不会改变回调地址。

5. **让 Agent 使用插件。** 在所需 Agent 的提示词中加入 `{{VCPUndermind}}`。若面板尚未识别插件，重载插件列表。首次验证可以说：「列出我的 Undermind 工作区，不要创建或修改内容。」

## 调用示例：从工作区到一篇论文

VCP 入口有三个命令：`auth_status`（仅查本地授权及过期状态）、`list_tools`（发现远端工具及 `inputSchema`）、`call_tool`（调用远端工具）。`tool_name` 始终填 `Undermind`；远端工具名填 `mcp_tool`。

先列出已有工作区，让用户确认目标；不要为了测试创建新工作区：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」Undermind「末」,
command:「始」call_tool「末」,
mcp_tool:「始」list_workspaces「末」,
arguments:「始」{}「末」
<<<[END_TOOL_REQUEST]>>>
```

把下例中的 `<工作区ID>` 替换为上一步的真实返回值。语义检索用 `sample_abstract` 描述希望找到怎样的论文，而不是传 `query`：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」Undermind「末」,
command:「始」call_tool「末」,
mcp_tool:「始」search_papers「末」,
arguments:「始」{"workspace_id":"<工作区ID>","sample_abstract":"实地比较城市街道有无树冠遮阴时的近地面气温，报告测量高度、季节和对照条件。","limit":5}「末」
<<<[END_TOOL_REQUEST]>>>
```

**如果需要深度综述而不是快速检索：** 先用 `inspect_deep_searches` 检查是否已有相近任务，再以 `workspace_id` 和 `goal` 调用 `launch_deep_search`。记下返回的任务信息。稍后用 `inspect_deep_searches` 查询同一工作区（`status_only: true` 仅查进度）。如果发起请求后连接中断，先查历史，不要立即重发、重复消耗配额。

**可复制到 Agent 的使用提示：**

> 快速查文献优先用 `search_papers`。不确定参数时先查 `list_tools`，不确定工作区时先询问用户。深度检索只发起一次；区分「已提交」和「已完成」。回答时区分摘要与全文，保留文献题名、年份、DOI 或来源链接。未经用户确认，不删除、移动文件或写入研究笔记。

## 数据、权限与退出登录

- **云端**：搜索请求发送到 Undermind；深度检索记录及保存的笔记留在所选工作区。插件不按搜索次数在本地创建结果文件。返回给 Agent 的内容仍可能出现在 VCP 会话、日志或所配置模型服务中。
- **本机**：OAuth 令牌默认保存在 `Plugin/Undermind/state/oauth-token.json`。只允许服务账号读取（Windows 用文件 ACL）；不要分享、提交或打包 `state/` 或 `config.env`。临近过期时插件按需刷新，不是常驻后台定时任务。
- **共享实例**：这是单账号绑定，不按 VCP 调用者隔离。能调用此插件的用户或 Agent 可能读写同一工作区；请限制调用权限，不要在不受信任的共享实例上授权个人账号。
- **退出**：运行 `node Plugin/Undermind/auth.js logout` 会尝试远端吊销并移除本地令牌。若返回 `remoteRevoked: false`，请到 Undermind 账号设置撤销 MCP 访问。退出不会删除云端研究记录。

## 常见问题

| 现象 | 怎么处理 |
|---|---|
| `Invalid client_id` | 检查配置是否仍是示例 URL；若用 CIMD，确认公网可访问、响应类型为 `application/json`、文档内 `client_id` 与 URL 一致。 |
| 浏览器已同意，但本地没收到回调 | 核对回调的协议、主机、端口和路径；确认 8787 端口未被占用，且浏览器能到达运行 CLI 的机器。超时后重新运行 `login`，使用新链接。 |
| 已有本地授权，但 `tools` 仍失败 | `status` 不联网，不验证服务端是否已撤销权限。检查网络和账号权限；若刷新令牌已失效，重新运行 `login`。不要把令牌粘到聊天或日志里。 |
| 深度检索要十几分钟，是否要改超时？ | 一般不需要：本地默认等待一次 MCP 操作 3 分钟，VCP 子进程上限 5 分钟；云端深度任务不受这两个等待时间限制。稍后查询结果即可。 |

## 维护与测试

```sh
npm test --prefix Plugin/Undermind
```

测试使用临时目录和模拟响应，覆盖授权、令牌轮换、并发刷新、状态隐私、工具发现与调用，不要求登录真实账号。发布时应从白名单源码的干净副本生成商店 ZIP，不要从已经登录的插件目录直接打包。
