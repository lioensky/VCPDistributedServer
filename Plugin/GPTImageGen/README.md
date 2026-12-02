# GPTImageGen — GPT Image 2.5 / 2.6 图像生成插件

> **Author:** 小飒 (Xiaosa) & infinite-vector & Kerr & 叶  
> **Version:** 1.2.1  
> **License:** MIT  
> **Runtime:** Node.js ≥ 18（零外部依赖）

VCPToolBox 同步插件，通过 OpenAI 兼容 API（含本地 NewAPI 等）调用 `gpt-image-2.6-sunburst` 等 GPT Image 2.5/2.6 系列模型，支持 **文生图** 和 **图生图（垫图/风格转换/多图参考）** 两种模式，内置多通道 400 参数自动降级防御与文件头魔数格式识别。

---

## ✨ 功能亮点

| 功能 | 说明 |
| --- | --- |
| **文生图** (`GPTGenerateImage`) | 支持 2.6/2.5 系列与任意自定义模型透传，支持 `auto`/自定义分辨率（256~3840px）、`xhigh`/`max` 质量、`transparent` 透明底、批量 1-10 张及扩展参数 |
| **图生图** (`GPTEditImage`) | 以已有图片为参考进行编辑/转风格/透明底修改，支持 URL、base64、本地路径输入，最多 16 张参考图 |
| **根目录凭证自动继承** | `OPENAI_API_KEY` / `OPENAI_BASE_URL` 留空时自动继承 VCPToolBox 根目录 `config.env` 的 `API_Key` 与 `API_URL` |
| **多通道兼容防御** | 当上游逆向/web transport 渠道拒绝扩展参数（HTTP 400）时自动安全降级重试；请求 `svg`/`gif` 被拒时明确报错而不静默返回静态 PNG |
| **魔数探测落盘** | 根据返回字节头魔数（PNG / JPEG / WebP `RIFF....WEBP` / GIF / SVG）与 `output_format` 自动推断真实扩展名与 MIME |
| **原生 FC 双协议兼容** | 同时支持原生 Function Calling（`vcptools` 直接传 JSON，自动过滤 `null` 与别名归一化）和 VCP 文本协议 |
| **零依赖** | 仅使用 Node.js 原生模块，无需 `npm install` |

---

## 🤖 推荐模型与单次切换

| 模型名 | 简写别名 | 定位 |
| --- | --- | --- |
| `gpt-image-2.6-sunburst` | `2.6-sunburst` / `sunburst` | **默认模型**，2.6 旗舰高细节生成与高一致性修图 |
| `gpt-image-2.6-flare` | `2.6-flare` / `flare` | 2.6 极速小模型，适合快速草图与高频出图 |
| `gpt-image-2.5-sunburst` | `2.5-sunburst` | 2.5 底座备选模型 |
| 任意其他模型名 | — | **不设白名单拦截，一律原样透传** |

单次调用时传入 `model` 参数即可临时切换模型，无需修改配置。

---

## 📦 安装

1. 将 `GPTImageGen` 文件夹放入 VCPToolBox 的 `Plugin/` 目录
2. 复制 `config.env.example` 为 `config.env`（若直接使用 VCPToolBox 根目录 `config.env` 的 `API_Key`/`API_URL`，可留空密钥和地址）
3. 重启 VCPToolBox 或等待插件热重载

---

## ⚙️ 配置项

| 变量 | 必需 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `OPENAI_API_KEY` | ❌ | — | 插件专用 API 密钥；**留空自动继承根目录 `API_Key`** |
| `OPENAI_BASE_URL` | ❌ | `https://api.openai.com` | API 基础地址（兼容带或不带 `/v1` 后缀）；**留空自动继承根目录 `API_URL`** |
| `GPT_IMAGE_MODEL` | ❌ | `gpt-image-2.6-sunburst` | 默认模型名称，支持任意自定义模型透传 |
| `DEFAULT_SIZE` | ❌ | `1024x1024` | 默认尺寸：`auto` 或 `WIDTHxHEIGHT`（支持纯数字简写如 `1024`） |
| `DEFAULT_QUALITY` | ❌ | `auto` | 默认质量：`low` / `medium` / `high` / `xhigh` / `max` / `auto` |
| `DEFAULT_RESPONSE_FORMAT` | ❌ | `b64_json` | 返回格式：`b64_json`（默认，无过期）/ `url` |
| `DEFAULT_BACKGROUND` | ❌ | `auto` | 默认背景：`transparent`（透明底）/ `opaque` / `auto` |
| `DEFAULT_COMPLEXITY` | ❌ | — | 默认复杂度（留空不注入，支持 `low`/`medium`/`high`） |
| `DEFAULT_OUTPUT_FORMAT` | ❌ | — | 默认输出格式（留空不注入，支持 `png`/`jpeg`/`webp`/`svg`/`gif`） |
| `DEFAULT_OUTPUT_COMPRESSION` | ❌ | — | 默认压缩率 `0-100`（仅随 `jpeg`/`webp` 发送） |
| `MAX_RETRIES` | ❌ | `2` | 429/503 最大重试次数 |
| `RETRY_BASE_DELAY_MS` | ❌ | `2000` | 指数退避重试基础延迟（毫秒） |
| `USE_CHAT_COMPLETIONS_MODE` | ❌ | `false` | 是否强制走 `/v1/chat/completions` 兼容模式 |
| `DebugMode` | ❌ | `false` | 调试模式，开启后在 stderr 输出详细日志 |

---

## 🎨 使用方式

### 文生图 (`GPTGenerateImage`)

```
<<<[TOOL_REQUEST]>>>
tool_name:「始」GPTImageGen「末」,
command:「始」GPTGenerateImage「末」,
prompt:「始」A cute cat wearing a tiny astronaut helmet, floating in space with stars and nebula in the background, digital art style「末」,
model:「始」gpt-image-2.6-sunburst「末」,
size:「始」1024x1024「末」,
quality:「始」high「末」
<<<[END_TOOL_REQUEST]>>>
```

### 图生图 (`GPTEditImage`)

```
<<<[TOOL_REQUEST]>>>
tool_name:「始」GPTImageGen「末」,
command:「始」GPTEditImage「末」,
prompt:「始」Transform this photo into a Studio Ghibli anime style illustration with soft watercolor textures「末」,
image:「始」http://example.com/photo.png「末」,
model:「始」gpt-image-2.6-sunburst「末」,
size:「始」1536x1024「末」,
quality:「始」high「末」,
background:「始」transparent「末」
<<<[END_TOOL_REQUEST]>>>
```

### 参数说明

**通用参数（`GPTGenerateImage` / `GPTEditImage` 均支持）：**

- `prompt`（必需）：图像描述或编辑指令，建议英文以获得最佳表现
- `model`（可选）：模型名称或简写，默认读取 `GPT_IMAGE_MODEL`（`gpt-image-2.6-sunburst`），任意自定义模型原样透传
- `size`（可选）：`auto` 或 `WIDTHxHEIGHT`（最短边 ≥ 256，最长边 ≤ 3840；支持纯数字如 `1024`）
- `quality`（可选）：`low` / `medium` / `high` / `xhigh` / `max` / `auto`
- `background`（可选）：`transparent`（2.5/2.6 均支持透明底生成与编辑）/ `opaque` / `auto`
- `n`（可选）：生成张数 `1-10`，默认 `1`
- `complexity`（可选）：细节复杂度 `low` / `medium` / `high`（仅在明确传入时发送）
- `output_format`（可选）：输出文件格式 `png` / `jpeg` / `webp` / `svg` / `gif`（仅在明确传入时发送）
- `output_compression`（可选）：压缩质量 `0-100`，仅随 `jpeg`/`webp` 发送
- `frame_count` / `frame_duration_ms`（可选）：GIF 帧数（`2-16`）与帧间隔（`>=20` ms），仅随 `gif` 发送

**图生图额外必需参数：**

- `image`（必需）：原始图片来源（单张 ≤ 4MB，最多 16 张），支持 HTTP/HTTPS URL、`data:image/...` base64、本地相对/绝对路径及 JSON 数组

---

## 🔧 技术细节

- **文生图** 使用 `/v1/images/generations`（JSON 请求），支持 `/v1/images` 与 `/v1/chat/completions` 回退
- **图生图** 使用 `/v1/images/edits`（`multipart/form-data` 请求，按需附带 `background`/`n`/`complexity`/`output_format` 等字段）
- **多通道 400 防御**：捕获 `unsupported_backend_parameter` / `unknown_parameter` 时有序剥离不兼容扩展参数或回退 `auto`/`xhigh`/`max` 后重试；明确拒绝将 `svg`/`gif` 静默降级为静态 PNG
- **魔数识别**：对 `b64_json`、`data_uri` 与下载图像优先依据文件头魔数与 `output_format` 识别真实类型并保存至 `image/gptimagegen/`

---

## 📝 更新日志

### v1.2.1 (2026-11-27) — by 叶

- **🔌 原生 Function Calling (`vcptools`) 双协议兼容**：新增入参全量归一化，支持嵌套 `arguments`/`args`/`params`/`parameters` 解包、自动过滤 FC 模型常传的 `null` 可选参数（同时保留数字 `0` 压缩率），兼容 `showBase64`/`show_base64`、`images`/`image_urls`/`image_1` 等别名，省略 `command` 且携带参考图时自动切换图生图
- **🚀 Node 24 Windows 管道大包优雅退出**：重构输出退出机制，通过 `process.exitCode` 与回调内清理 `http`/`https` 空闲 keep-alive socket 配合 unref 兜底，避免开启 `showbase64=true` 输出大包时触发 `UV_HANDLE_CLOSING (0xC0000409)` 崩溃
- **🖼️ SVG 视觉防 400 与本机图床直读**：开启 `showbase64=true` 时对 SVG 自动跳过 `image_url` base64 块防止上游视觉接口 400；`file:///` 路径改用 `fileURLToPath` 兼容中文/空格，并优先磁盘直读本机 VCP 图床（带 `..` 路径穿越防护）
- **📌 单跳终态提示**：在返回结果与 Manifest 中补充即用 `<img>` 标签与单跳终态说明，减少原生 FC 模式下的冗余二次调用

> **兼容边界说明**：本插件在 VCPToolBox 中可直接通过原生 Function Calling (`vcptools`) 或标准 VCP 文本协议完整使用全部功能；若需通过 JEV 自然语言语义路由扩展更多口语化参数，可在主仓 JEV 路由模块中按需配置映射。

### v1.2.0 (2026-11-16) — by Kerr

- **🔗 凭证继承与 URL 规范化**：插件留空时自动回退根目录 `API_Key` / `API_URL`，兼容带 `/v1` 尾缀的 Base URL，修复 `DEFAULT_RESPONSE_FORMAT` 兜底默认改为 `b64_json`
- **🤖 GPT Image 2.5/2.6 模型族适配**：默认切换至 `gpt-image-2.6-sunburst`，支持 `model` 单次切换（`gpt-image-2.6-flare` / `gpt-image-2.5-sunburst` 等）及任意自定义模型原样透传；修复 `buildResponse` 与请求函数硬编码全局模型名的问题
- **🎛️ 新参数与 Edit 对齐**：放开 `quality`（`xhigh`/`max`）、`size`（`auto`）、`n`（`1-10`）、`complexity`、`output_format`（`png`/`jpeg`/`webp`/`svg`/`gif`）、`output_compression` 与 GIF 帧参数；补全 `callEditAPI` 表单字段传参
- **🛡️ 多通道 400 自动降级防御**：应对 NewAPI 多负载均衡渠道参数差异自动降级重试，并严禁静默降级 `svg`/`gif`
- **🔍 二进制魔数落盘**：基于文件头魔数与 `output_format` 推断真实扩展名与 MIME，不再对 `b64_json` 硬编码 PNG

### v1.0.2 (2026-04-29) — by infinite-vector

- 修复源码默认值问题，新增 429/503 指数退避重试、4MB 输入校验与 Content-Type 扩展名推断

### v1.0.1 (2025-04-25) — by 小飒

- 修复 `callEditAPI()` 请求格式为 `multipart/form-data`，新增 `buildMultipartBody()`

### v1.0.0

- 初始版本

---

## 📄 许可

MIT License
