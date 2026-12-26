# MIDITranslator - VCP 生态系统的音乐语言翻译官

## 简介

MIDITranslator 是一个高性能的 MIDI 文件解析与生成插件，核心引擎由 Rust 编写，通过 N-API 桥接 Node.js。它将 MIDI 二进制数据转换为结构化的 DSL（Domain Specific Language）格式，使 AI Agent 能够在文本空间内理解、讨论和创作音乐。

### 设计哲学

插件核心函数命名为 `quantize`（量化）而非 `parse`（解析），体现了其设计意图：不是简单的格式转换，而是**认知压缩**——在保持音乐可辨识性的前提下，将连续的音乐体验映射为 LLM 能处理的离散文本表示。

### 主要特性

- **MIDI → DSL 双向转换**：无损量化，支持 roundtrip 验证
- **Rust 高性能引擎 & 双平台开箱即用**：内置 Windows x64（`midi_quantizer.win32-x64-msvc.node`）与 Linux x64（`midi_quantizer.node`）预编译 N-API 二进制，运行时按 `process.platform` 自动加载
- **人声/旋律分离**：歌词轨道与音符轨道独立编排，为 TTS 对接预留架构
- **为 LLM 优化的 DSL**：使用人类音名（`c4`）与拍位表示
- **完整 7 项命令**：`parse_midi`、`generate_midi`、`list_midi_files`、`list_output_files`、`validate_dsl`、`validate_dsl_with_details`、`extract_events`
- **零外部依赖**（Rust 端）：仅 `napi` + `midly` + `regex`

### 作者

- 原始开发：ATRI（竹林夕弦）
- 跨平台与全命令路由补全：infinite-vector

## 系统要求

- Node.js v18.0.0 或更高版本
- Rust 工具链与 `@napi-rs/cli`（仅在其他架构如 macOS ARM64 需自行从源码编译时）

## 安装与部署

### 方式一：直接使用内置双平台预编译二进制（推荐）

Windows x64 与 Linux x64 无需编译 Rust，安装 Node 依赖即可运行：

```bash
cd Plugin/MIDITranslator
npm install
```

### 方式二：其他平台从源码编译

```bash
cd Plugin/MIDITranslator
npm install -g @napi-rs/cli
npm install
napi build --platform --release
# 将生成的 .node 文件命名为 midi_quantizer.node 即可由加载器自动识别
```

## 配置（`config.env`）

```env
# 输出模式: 'server' | 'custom' | 'default'
OUTPUT_MODE=default

# 模式一：服务器目录（OUTPUT_MODE=server 时生效）
# SERVER_ROOT=/var/www/html/midi-output

# 模式二：自定义路径（OUTPUT_MODE=custom 时生效）
# CUSTOM_PATH=./custom-midi-output
```

## DSL 语法速查

- **时间线（Timeline）**：`Timeline: [起始tick-结束tick]BPM|拍号|TPB每拍tick数`（如 `Timeline: [0-3840]120|4/4|TPB480`）
- **音符事件**：`[c4,0.0,100,ch0] [~c4,1.0,ch0]`（音名范围 `c0` ~ `g#9`）
- **控制器事件**：`[cc,控制器号,拍位,值,ch通道]`
- **弯音（Pitch Bend）**：`[pb,拍位,弯音值,ch通道]`（`-8192` ~ `8191`）
- **歌词事件**：`[lyric,拍位,"歌词文本"]`（歌词事件与音符事件分置不同 `Track`）

### 完整示例

```text
Timeline: [0-7680]140|4/4|TPB480
Track0: [c4,0.0,100,ch0] [~c4,0.5,ch0] [d4,0.5,90,ch0] [~d4,1.0,ch0] [e4,1.0,100,ch0] [~e4,2.0,ch0]
Track1: [lyric,0.0,"do"] [lyric,0.5,"re"] [lyric,1.0,"mi"]
```
