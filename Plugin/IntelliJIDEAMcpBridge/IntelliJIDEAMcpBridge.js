#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

/**
 * IntelliJIDEAMcpBridge —— 把 IntelliJ IDEA 内置 MCP Server（Streamable HTTP + JSON-RPC 2.0）
 * 桥接成 VCP 同步插件，让 VCP 的 Agent 能直接调用 IDEA 暴露的工具：
 * 读文件、改文件、搜索、运行配置、调试、Database，以及 changelist / hunk 分块移动等。
 *
 * 零外部依赖：只用 Node.js 18+ 内置的 fetch / TextDecoder。
 *
 * 设计要点：
 *  1. 插件进程是一次性 stdio 进程，每次调用都新建一个 MCP 会话
 *     （initialize → notifications/initialized → tools/call），结束后尽力 DELETE 关闭。
 *  2. IDEA 打开多个项目时会拒绝执行并要求 projectPath，因此支持自动注入默认 projectPath。
 *  3. VCP 传参全是字符串，而 IDEA 工具 schema 里有 boolean / integer / array，
 *     默认会先拉一次 tools/list，按目标工具的 inputSchema 做类型纠偏。
 *
 * 作者: KENTEL-CCC&小鲸鱼
 * 版本: 1.0.0
 */

const PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_ENDPOINT = 'http://127.0.0.1:64342/stream';
const CLIENT_INFO = Object.freeze({ name: 'VCPToolBox-IntelliJIDEAMcpBridge', version: '1.0.0' });

// VCP 框架字段 + 本插件控制字段，不参与「透传给 IDEA 工具」的 arguments
const CALL_IGNORED_KEYS = new Set([
    'tool_name', 'toolname', 'tool', 'targettool', 'target_tool', 'mcptool', 'mcp_tool',
    'maid', 'valet', 'command', 'arguments', 'args', 'ink', 'archery', 'river',
    'timely_contact', 'tool_password', 'projectpath', 'project_path',
    'content', 'timestamp', 'requestid', 'request_id', 'id'
]);

// ---------------------------------------------------------------- 基础工具

function log(message) {
    try {
        console.error(`[IntelliJIDEAMcpBridge] ${new Date().toISOString()} ${message}`);
    } catch { /* 忽略日志异常 */ }
}

function truncate(text, maxLength = 400) {
    const value = String(text ?? '');
    if (value.length <= maxLength) return value;
    return `${value.slice(0, maxLength)}…（截断，原长 ${value.length}）`;
}

function truthy(value) {
    if (value === true) return true;
    if (value === false || value === null || value === undefined) return false;
    return /^(true|1|yes|y|on)$/i.test(String(value).trim());
}

function clampInt(value, fallback, min, max) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

function normalizeProjectPath(value) {
    if (!value) return '';
    return String(value).trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function pickString(source, keys) {
    for (const key of keys) {
        const value = source[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return '';
}

function formatRpcError(error) {
    if (!error) return '未知错误';
    if (typeof error === 'string') return error;
    const code = error.code !== undefined ? `[${error.code}] ` : '';
    let message = `${code}${error.message || JSON.stringify(error)}`;
    if (error.data !== undefined && error.data !== null) {
        const data = typeof error.data === 'string' ? error.data : JSON.stringify(error.data);
        message += `\n${truncate(data, 1200)}`;
    }
    return message;
}

// ---------------------------------------------------------------- 配置

function readConfig(env = process.env) {
    return {
        url: String(env.IDEA_MCP_URL || DEFAULT_ENDPOINT).trim() || DEFAULT_ENDPOINT,
        // 不提供全局 projectPath 兜底：目标项目必须由调用方显式传入，
        // 通常取自当前工作区根路径或会话中提到的项目路径。
        timeoutMs: clampInt(env.IDEA_MCP_TIMEOUT_MS, 60000, 1000, 600000),
        initTimeoutMs: clampInt(env.IDEA_MCP_INIT_TIMEOUT_MS, 15000, 1000, 120000),
        autoCoerce: String(env.IDEA_MCP_AUTO_COERCE ?? 'true').trim().toLowerCase() !== 'false'
    };
}

// ---------------------------------------------------------------- SSE / JSON-RPC 响应解析

function sseEventToData(rawEvent) {
    const dataLines = [];
    for (const line of String(rawEvent).split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        const match = /^data:(.*)$/.exec(line);
        if (match) dataLines.push(match[1].replace(/^ /, ''));
    }
    return dataLines.join('\n');
}

/** 从缓冲区里切出完整 SSE 事件，返回 { events, rest } */
function takeSseEvents(buffer) {
    const events = [];
    const separator = /\r?\n\r?\n/;
    let rest = buffer;
    let match;
    while ((match = separator.exec(rest))) {
        events.push(rest.slice(0, match.index));
        rest = rest.slice(match.index + match[0].length);
    }
    return { events, rest };
}

function matchRpcPayload(parsed, expectedId) {
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
        if (item && item.id === expectedId && (Object.prototype.hasOwnProperty.call(item, 'result') || Object.prototype.hasOwnProperty.call(item, 'error'))) {
            return item;
        }
    }
    return null;
}

async function readRpcResponse(response, expectedId) {
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();

    if (!contentType.includes('text/event-stream')) {
        const text = await response.text();
        if (!text.trim()) return null;
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            throw new Error(`无法解析 IDEA MCP 响应（非 JSON）：${truncate(text, 300)}`);
        }
        return matchRpcPayload(parsed, expectedId) || (Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const { events, rest } = takeSseEvents(buffer);
            buffer = rest;
            for (const event of events) {
                const data = sseEventToData(event).trim();
                if (!data) continue;
                let parsed;
                try { parsed = JSON.parse(data); } catch { continue; }
                const hit = matchRpcPayload(parsed, expectedId);
                if (hit) return hit;
            }
        }
        const tail = sseEventToData(buffer).trim();
        if (tail) {
            try {
                const hit = matchRpcPayload(JSON.parse(tail), expectedId);
                if (hit) return hit;
            } catch { /* 忽略残缺尾部 */ }
        }
        return null;
    } finally {
        try { await reader.cancel(); } catch { /* 忽略 */ }
    }
}

// ---------------------------------------------------------------- MCP 客户端

class IdeaMcpClient {
    constructor(config) {
        this.config = config;
        this.sessionId = '';
        this.protocolVersion = PROTOCOL_VERSION;
        this.sequence = 0;
        this.serverInfo = null;
    }

    _headers() {
        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream'
        };
        if (this.sessionId) {
            headers['mcp-session-id'] = this.sessionId;
            headers['mcp-protocol-version'] = this.protocolVersion;
        }
        return headers;
    }

    async _post(payload, { timeoutMs, captureSession = false } = {}) {
        const effectiveTimeout = timeoutMs ?? this.config.timeoutMs;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), effectiveTimeout);

        try {
            const response = await fetch(this.config.url, {
                method: 'POST',
                headers: this._headers(),
                body: JSON.stringify(payload),
                signal: controller.signal
            });

            if (captureSession && !this.sessionId) {
                const sid = response.headers.get('mcp-session-id');
                if (sid) this.sessionId = sid;
            }

            if (!response.ok) {
                const body = await response.text().catch(() => '');
                const detail = body ? `：${truncate(body.replace(/\s+/g, ' ').trim(), 400)}` : '';
                throw new Error(`IDEA MCP HTTP ${response.status} ${response.statusText}${detail}`);
            }

            if (payload.id === undefined) {
                try { await response.text(); } catch { /* 通知无响应体 */ }
                return null;
            }

            return await readRpcResponse(response, payload.id);
        } catch (error) {
            if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
                throw new Error(`IDEA MCP 请求超时（${effectiveTimeout}ms）：${this.config.url}`);
            }
            if (error instanceof TypeError && /fetch failed/i.test(error.message || '')) {
                const cause = error.cause && error.cause.message ? `（${error.cause.message}）` : '';
                throw new Error(`无法连接 IDEA MCP 服务 ${this.config.url}${cause}。请确认 IDEA 已启动，并在 Settings → Tools → MCP Server 中启用服务、核对端口。`);
            }
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    async connect() {
        const payload = {
            jsonrpc: '2.0',
            id: ++this.sequence,
            method: 'initialize',
            params: {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: CLIENT_INFO
            }
        };
        const response = await this._post(payload, { timeoutMs: this.config.initTimeoutMs, captureSession: true });
        if (!response) throw new Error('IDEA MCP initialize 没有返回任何响应。');
        if (response.error) throw new Error(`IDEA MCP initialize 失败：${formatRpcError(response.error)}`);
        const result = response.result || {};
        this.serverInfo = result.serverInfo || null;
        if (result.protocolVersion) this.protocolVersion = result.protocolVersion;
        log(`已连接 ${this.serverInfo ? `${this.serverInfo.name} ${this.serverInfo.version}` : 'IDEA MCP'}，session=${this.sessionId || '(无)'}`);
        await this.notify('notifications/initialized');
        return this;
    }

    async notify(method, params) {
        const payload = { jsonrpc: '2.0', method };
        if (params !== undefined) payload.params = params;
        await this._post(payload, {});
    }

    async request(method, params) {
        const payload = {
            jsonrpc: '2.0',
            id: ++this.sequence,
            method,
            params: params ?? {}
        };
        const response = await this._post(payload, {});
        if (!response) throw new Error(`IDEA MCP ${method} 没有返回响应。`);
        if (response.error) throw new Error(`IDEA MCP ${method} 失败：${formatRpcError(response.error)}`);
        return response.result;
    }

    async listTools() {
        const tools = [];
        let cursor;
        for (let page = 0; page < 20; page += 1) {
            const result = await this.request('tools/list', cursor ? { cursor } : {});
            if (Array.isArray(result && result.tools)) tools.push(...result.tools);
            cursor = result && result.nextCursor;
            if (!cursor) break;
        }
        return tools;
    }

    async callTool(name, args) {
        const startedAt = Date.now();
        const result = await this.request('tools/call', { name, arguments: args || {} });
        return { result, elapsedMs: Date.now() - startedAt };
    }

    async close() {
        if (!this.sessionId) return;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
            await fetch(this.config.url, {
                method: 'DELETE',
                headers: this._headers(),
                signal: controller.signal
            });
        } catch { /* 服务不支持 DELETE 时忽略 */ } finally {
            clearTimeout(timer);
        }
    }
}

// ---------------------------------------------------------------- 参数纠偏

function pickEffectiveSchema(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    for (const key of ['anyOf', 'oneOf']) {
        const list = schema[key];
        if (Array.isArray(list) && list.length) {
            const found = list.find(item => item && typeof item === 'object' && item.type && item.type !== 'null');
            if (found) return found;
        }
    }
    return schema;
}

function coerceBoolean(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        if (['true', '1', 'yes', 'y', 'on'].includes(text)) return true;
        if (['false', '0', 'no', 'n', 'off'].includes(text)) return false;
    }
    return value;
}

function coerceInteger(value) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value.trim());
        if (Number.isInteger(parsed)) return parsed;
    }
    return value;
}

function coerceNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) return parsed;
    }
    return value;
}

function coerceString(value) {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return value;
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
}

function coerceObject(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        try {
            const parsed = JSON.parse(value);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch { /* 保持原值 */ }
    }
    return value;
}

function coerceArray(value, itemSchema) {
    let list;
    if (Array.isArray(value)) {
        list = value;
    } else if (typeof value === 'string') {
        const text = value.trim();
        let parsed;
        if (text.startsWith('[')) {
            try { parsed = JSON.parse(text); } catch { parsed = undefined; }
        }
        if (Array.isArray(parsed)) list = parsed;
        else if (text === '') list = [];
        else list = [text];
    } else if (value === null || value === undefined) {
        list = [];
    } else {
        list = [value];
    }
    return itemSchema ? list.map(item => coerceValue(item, itemSchema)) : list;
}

function coerceValue(value, schema) {
    const effective = pickEffectiveSchema(schema);
    if (!effective || typeof effective !== 'object') return value;
    const type = Array.isArray(effective.type)
        ? effective.type.find(item => item && item !== 'null')
        : effective.type;
    if (!type) return value;

    switch (type) {
        case 'boolean': return coerceBoolean(value);
        case 'integer': return coerceInteger(value);
        case 'number': return coerceNumber(value);
        case 'array': return coerceArray(value, effective.items);
        case 'object': return coerceObject(value);
        case 'string': return coerceString(value);
        default: return value;
    }
}

/**
 * 粗略的相似度评分，用于「工具名拼错」时给出候选建议。
 * 不追求精确：只要能把 read_file / readFile / ReadFile 这类变体捞出来即可。
 */
function similarityScore(input, candidate) {
    const a = String(input || '').toLowerCase().replace(/[_\-\s]/g, '');
    const b = String(candidate || '').toLowerCase().replace(/[_\-\s]/g, '');
    if (!a || !b) return 0;
    if (a === b) return 1;

    // 一方包含另一方，给较高分
    if (a.includes(b) || b.includes(a)) {
        return 0.6 + (Math.min(a.length, b.length) / Math.max(a.length, b.length)) * 0.3;
    }

    // 基于公共字符的简单相似度
    const setB = new Set(b);
    let common = 0;
    for (const ch of new Set(a)) {
        if (setB.has(ch)) common += 1;
    }
    const union = new Set([...a, ...b]).size;
    return union > 0 ? (common / union) * 0.5 : 0;
}

function coerceArguments(args, schema) {
    const properties = schema && typeof schema === 'object' ? schema.properties : null;
    if (!properties || typeof properties !== 'object') return args;
    const output = {};
    for (const [key, value] of Object.entries(args)) {
        const propertySchema = properties[key];
        output[key] = propertySchema ? coerceValue(value, propertySchema) : value;
    }
    return output;
}

// ---------------------------------------------------------------- 结果格式化

function extractToolText(result) {
    if (result === null || result === undefined) return '';
    if (typeof result !== 'object') return String(result);

    const parts = [];
    if (Array.isArray(result.content)) {
        for (const item of result.content) {
            if (!item || typeof item !== 'object') {
                parts.push(String(item));
                continue;
            }
            switch (item.type) {
                case 'text':
                    parts.push(String(item.text ?? ''));
                    break;
                case 'image':
                    parts.push(`[图片 ${item.mimeType || ''}，base64 ${String(item.data || '').length} 字符]`);
                    break;
                case 'audio':
                    parts.push(`[音频 ${item.mimeType || ''}]`);
                    break;
                case 'resource':
                    parts.push(`[资源 ${(item.resource && item.resource.uri) || ''}]`);
                    break;
                default:
                    parts.push(JSON.stringify(item));
            }
        }
    }

    if (!parts.length && result.structuredContent) {
        parts.push(JSON.stringify(result.structuredContent, null, 2));
    }
    if (!parts.length) {
        parts.push(JSON.stringify(result, null, 2));
    }
    return parts.join('\n').trim();
}

// IDEA 部分工具（hunk / changelist 系列）把业务错误当作普通文本返回，
// 不带 isError 标志。这些错误串来自 IDEA 侧实现，均出现在返回文本开头，
// 因此用 ^ 锚定以避免误伤正常代码内容里偶然包含的相同字样。
const BUSINESS_ERROR_PATTERNS = [
    /^\s*Unable to resolve the IDE project/i,
    /^\s*Unable to determine the target project/i,
    /^\s*File not found:/i,
    /^\s*No partial-change tracker/i,
    /^\s*No pending changes in /i,
    /^\s*Changelist not found:/i,
    /^\s*Invalid hunk format/i,
    /^\s*No hunk matched the requested lines/i,
    /^\s*Move failed:/i
];

function decorateToolError(text, tool) {
    let output = text || `${tool} 调用失败（无错误文本）`;
    if (/Unable to determine the target project/i.test(output)) {
        output += '\n\n[VCP 提示] IDEA 当前打开了多个项目，无法自动判定目标。请在调用时提供 projectPath 参数，取值为当前工作区根路径或会话中提到的项目路径（如 D:/AI/VCPToolBox）。本插件不提供全局默认项目，避免操作到错误的工程。';
    }
    if (/No partial-change tracker/i.test(output)) {
        output += '\n\n[VCP 提示] 需要在 IDEA 设置 Version Control → Changelists 中勾选 "Allow putting changes within one file into different changelists"，并确保该文件已被 VCS 跟踪且存在未提交改动。';
    }
    return output;
}

function normalizeHunks(value) {
    if (value === undefined || value === null) {
        throw new Error('缺少 hunks 参数，格式为 "10-25" 或 ["10-25","40-50"]（1-based 闭区间行号）');
    }
    let raw = value;
    if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) throw new Error('hunks 参数为空');
        if (text.startsWith('[')) {
            try {
                const parsed = JSON.parse(text);
                if (!Array.isArray(parsed)) throw new Error('不是数组');
                raw = parsed;
            } catch {
                throw new Error(`hunks JSON 数组解析失败：${truncate(text, 200)}`);
            }
        } else {
            raw = text.split(/[,;，；\s]+/).filter(Boolean);
        }
    }
    if (!Array.isArray(raw)) raw = [raw];
    const list = raw.map(item => String(item).trim()).filter(Boolean);
    if (!list.length) throw new Error('hunks 参数为空');
    return list;
}

// ---------------------------------------------------------------- 通用调用

async function invokeTool(client, config, tool, args, projectPath) {
    if (!tool) throw new Error('缺少 tool 参数');

    const finalArgs = { ...(args || {}) };
    if (projectPath && finalArgs.projectPath === undefined) {
        finalArgs.projectPath = projectPath;
    }

    let schema = null;
    if (config.autoCoerce) {
        try {
            const tools = await client.listTools();
            const found = tools.find(item => item && item.name === tool);
            if (!found) {
                const names = tools.map(item => item && item.name).filter(Boolean);
                // 错误信息要自带「下一步该做什么」的指引。
                // 否则 Agent 拿到 “未提供工具” 往往只会原样重试，浪费往返。
                const similar = names
                    .map(name => ({ name, score: similarityScore(tool, name) }))
                    .filter(item => item.score > 0.3)
                    .sort((a, b) => b.score - a.score)
                    .slice(0, 5)
                    .map(item => item.name);
                // 关键设计：把「答案」直接塞进错误里，而不是只给「去查」的指令。
                // Agent 拿到 error 时若看不到可用的替代方案，往往会原样重试；
                // 这里直接列出候选工具及其必填参数，让它一次就能改用正确的工具。
                // 阈值 0.35：低于此值的多半是噪音（如 read_files 带出 list_data_extractors）。
                // 宁可少给候选，也不要给出误导性的无关工具。
                const candidates = tools
                    .map(item => ({ item, score: similarityScore(tool, item.name) }))
                    .filter(entry => entry.score > 0.35)
                    .sort((a, b) => b.score - a.score)
                    .slice(0, 5);

                let candidateBlock = '';
                if (candidates.length) {
                    const rows = candidates.map(entry => {
                        const summary = summarizeToolParameters(entry.item.inputSchema);
                        const req = summary.required.length ? `必填: ${summary.required.join(', ')}` : '无必填参数';
                        const desc = String(entry.item.description || '').replace(/\s+/g, ' ').trim();
                        const shortDesc = desc ? `　${desc.length > 70 ? `${desc.slice(0, 70)}…` : desc}` : '';
                        return `- ${entry.item.name}（${req}）${shortDesc}`;
                    });
                    candidateBlock = `\n\n【可直接改用的候选工具】\n${rows.join('\n')}`;
                }

                const byKeyword = String(tool || '').toLowerCase().split(/[_\-\s]+/).filter(token => token.length >= 3);
                let keywordBlock = '';
                if (!candidates.length && byKeyword.length) {
                    const keywordHits = tools.filter(item => {
                        const hay = `${item.name} ${item.title || ''} ${item.description || ''}`.toLowerCase();
                        return byKeyword.some(token => hay.includes(token));
                    }).slice(0, 8);
                    if (keywordHits.length) {
                        keywordBlock = `\n\n【按关键词匹配到的工具】\n${keywordHits.map(item => `- ${item.name}`).join('\n')}`;
                    }
                }

                throw new Error(
                    `IDEA MCP 未提供工具 "${tool}"。${candidateBlock}${keywordBlock}\n\n` +
                    `【禁止】不要原样重试 "${tool}"，也不要凭猜测微调拼写。\n` +
                    `【下一步】从上面候选中选一个；若都不合适，调 idea_cheatsheet 查看按功能分组的完整清单（共 ${names.length} 个工具）。`
                );
            }
            if (found.inputSchema) schema = found.inputSchema;
        } catch (error) {
            if (/未提供工具/.test(String(error && error.message))) throw error;
            log(`获取工具 schema 失败，跳过类型纠偏：${error && error.message}`);
        }
    }

    const coerced = schema ? coerceArguments(finalArgs, schema) : finalArgs;
    const { result, elapsedMs } = await client.callTool(tool, coerced);
    const text = extractToolText(result);

    // IDEA 部分工具（如 list_file_hunks / move_hunks_to_changelist）的业务错误
    // 是以普通文本返回的，不带 isError 标记，必须靠错误串识别。
    const looksLikeBusinessError = text && BUSINESS_ERROR_PATTERNS.some(pattern => pattern.test(text));

    if ((result && result.isError === true) || looksLikeBusinessError) {
        return {
            status: 'error',
            error: decorateToolError(text, tool),
            result: text,
            tool,
            elapsedMs,
            arguments: coerced
        };
    }

    return {
        status: 'success',
        result: text || '(工具执行成功，无文本输出)',
        tool,
        elapsedMs,
        arguments: coerced
    };
}

async function runListTools(client, request) {
    const tools = await client.listTools();
    const filter = String(request.filter ?? '').trim();
    const withSchema = truthy(request.withSchema) || truthy(request.with_schema);

    let list = tools;
    if (filter) {
        const needle = filter.toLowerCase();
        list = tools.filter(item => `${item && item.name || ''} ${item && item.title || ''} ${item && item.description || ''}`.toLowerCase().includes(needle));
    }

    const lines = [];
    lines.push(`IDEA MCP 工具清单：共 ${tools.length} 个${filter ? `，匹配 "${filter}" 的 ${list.length} 个` : ''}`);
    if (client.serverInfo) {
        lines.push(`服务端：${client.serverInfo.name || '?'} ${client.serverInfo.version || ''}`.trim());
    }
    lines.push('');

    for (const item of list) {
        const title = item && item.title ? ` — ${item.title}` : '';
        lines.push(`- ${item && item.name}${title}`);
        const description = item && item.description ? String(item.description).replace(/\s+/g, ' ').trim() : '';
        if (description) lines.push(`  ${truncate(description, 200)}`);
        if (withSchema && item && item.inputSchema) {
            lines.push(`  schema: ${JSON.stringify(item.inputSchema)}`);
        }
    }

    return {
        status: 'success',
        result: lines.join('\n'),
        toolCount: tools.length,
        matched: list.length
    };
}

// ---------------------------------------------------------------- 工具速查表

const CHEATSHEET_PATH = path.join(__dirname, 'tool-cheatsheet.md');

// 分类映射持久化文件。结构：
//   { groups: { "工具名": "分类名", ... }, order: ["分类A", "分类B", ...] }
// 由 Agent 通过 idea_cheatsheet 的 groups 参数或 idea_set_tool_category 维护。
const CATEGORY_MAP_PATH = path.join(__dirname, 'tool-category-map.json');

// 启发式兜底：只保留「词根/前缀」模式，不列举具体工具名。
// 目的不是分类准确，而是保证 IDEA 升级新增工具时不会全掉进「其他」。
// 真正的分类权在 Agent 手里（映射文件优先级高于这里）。
const GROUP_HEURISTICS = [
    { group: '调试', pattern: /(^xdebug_|^jvm_debug_|_debugger|breakpoint)/ },
    { group: '数据库', pattern: /(_database|_sql|_query|_schema|_table|introspect)/ },
    { group: '覆盖率与代码检查', pattern: /(^coverage_|inspection|^generate_psi|^analyze_calls)/ },
    { group: 'Git 与变更列表', pattern: /(changelist|_hunks?$|^git_|repositories)/ },
    { group: '搜索与符号', pattern: /(^search_|_symbol)/ },
    { group: '重构与格式化', pattern: /(refactor|rename_|^reformat_|^optimize_|^convert_)/ },
    { group: '构建与运行', pattern: /(^build_|^run_|^execute_run|^execute_terminal|^get_file_problems|^lint_|^get_project_|_run_configurations)/ },
    { group: '文件读写', pattern: /(^read_file|^create_new_file|^apply_patch|^open_file|^list_directory|^get_all_open_file)/ }
];

// 默认分组顺序。Agent 可通过映射文件的 order 字段覆盖。
const DEFAULT_GROUP_ORDER = ['文件读写', '搜索与符号', '重构与格式化', '构建与运行', 'Git 与变更列表', '数据库', '调试', '覆盖率与代码检查', '其他'];

function readCategoryMap() {
    try {
        if (!fs.existsSync(CATEGORY_MAP_PATH)) return { groups: {}, order: [], agent: [] };
        const parsed = JSON.parse(fs.readFileSync(CATEGORY_MAP_PATH, 'utf8'));
        return {
            groups: parsed && typeof parsed.groups === 'object' && parsed.groups ? parsed.groups : {},
            order: Array.isArray(parsed && parsed.order) ? parsed.order : [],
            // agent 记录「由 Agent 显式指定」的工具名。
            // groups 里其余条目是启发式预填的骨架，两者要能区分开，
            // 否则速查表头会把自动预填误报成「Agent 指定」。
            agent: Array.isArray(parsed && parsed.agent) ? parsed.agent : []
        };
    } catch (error) {
        log(`读取分类映射失败：${error && error.message}，降级为纯启发式`);
        return { groups: {}, order: [], agent: [] };
    }
}

function writeCategoryMap(map) {
    const payload = {
        groups: (map && map.groups) || {},
        order: (map && map.order) || [],
        agent: Array.from(new Set((map && map.agent) || []))
    };
    fs.writeFileSync(CATEGORY_MAP_PATH, JSON.stringify(payload, null, 2), 'utf8');
    return payload;
}

/**
 * 决定某个工具归属哪个分组。优先级：
 *   1. Agent 在映射文件里指定的分类（权威）
 *   2. 内置词根启发式（兜底，保证新增工具不丢失）
 *   3. 「其他」
 */
function resolveToolGroup(name, categoryMap) {
    const key = String(name || '');
    if (!key) return '其他';

    if (categoryMap && categoryMap.groups && Object.prototype.hasOwnProperty.call(categoryMap.groups, key)) {
        const mapped = categoryMap.groups[key];
        if (mapped) return String(mapped);
    }

    const lower = key.toLowerCase();
    for (const rule of GROUP_HEURISTICS) {
        if (rule.pattern.test(lower)) return rule.group;
    }
    return '其他';
}

function summarizeToolParameters(schema) {
    if (!schema || typeof schema !== 'object' || !schema.properties || typeof schema.properties !== 'object') {
        return { required: [], optional: [], hasSchema: false };
    }
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const required = [];
    const optional = [];
    for (const key of Object.keys(schema.properties)) {
        if (requiredSet.has(key)) required.push(key);
        else optional.push(key);
    }
    return { required, optional, hasSchema: true };
}

function buildCheatsheetMarkdown(tools, serverInfo, categoryMap) {
    const map = categoryMap || { groups: {}, order: [] };
    const groups = new Map();
    const unmapped = [];
    for (const tool of tools) {
        if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
        const group = resolveToolGroup(tool.name, map);
        if (group === '其他') unmapped.push(tool.name);
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(tool);
    }

    // 分组顺序：映射文件里 Agent 指定的优先，其余按默认顺序补齐
    const orderSet = new Set();
    const orderedGroups = [];
    for (const name of (map.order || [])) {
        if (name && !orderSet.has(name)) { orderSet.add(name); orderedGroups.push(name); }
    }
    for (const name of DEFAULT_GROUP_ORDER) {
        if (!orderSet.has(name)) { orderSet.add(name); orderedGroups.push(name); }
    }
    for (const name of groups.keys()) {
        if (!orderSet.has(name)) { orderSet.add(name); orderedGroups.push(name); }
    }

    const mappedCount = Object.keys(map.groups || {}).length;
    const agentCount = Array.isArray(map.agent) ? map.agent.length : 0;
    const seededCount = Math.max(0, mappedCount - agentCount);
    const lines = [];
    lines.push('# IDEA MCP 工具速查表');
    lines.push('');
    lines.push(`> 自动生成时间：${new Date().toISOString()}`);
    if (serverInfo) {
        const parts = [serverInfo.name, serverInfo.version].filter(Boolean);
        if (parts.length) lines.push(`> 服务端：${parts.join(' ')}`);
    }
    lines.push(`> 工具总数：${tools.length}`);
    if (agentCount) {
        lines.push(`> Agent 指定分类：${agentCount} 条（权威，优先级最高）`);
    }
    if (seededCount) {
        lines.push(`> 启发式预填：${seededCount} 条（骨架，可覆盖）`);
    }
    if (mappedCount) {
        lines.push('> 以上均来自 tool-category-map.json，可直接编辑该文件调整。');
    }
    if (unmapped.length) {
        lines.push(`> ⚠️ 未分类：${unmapped.length} 个（${unmapped.slice(0, 5).join('、')}${unmapped.length > 5 ? ' 等' : ''}）`);
        lines.push('> 可用 `idea_set_tool_category` 指定归属，或一次性传 `groups` 参数覆盖。');
    }
    lines.push('>');
    lines.push('> 本文件由 `idea_cheatsheet` 自动生成，用于快速定位工具名与必填参数。');
    lines.push('> IDEA 升级后工具可能变化：传 `refresh:true` 重新生成，或直接删除本文件。');
    lines.push('');

    for (const group of orderedGroups) {
        const list = groups.get(group);
        if (!list || !list.length) continue;
        list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
        lines.push(`## ${group}（${list.length}）`);
        lines.push('');
        for (const tool of list) {
            const summary = summarizeToolParameters(tool.inputSchema);
            const requiredText = summary.required.length
                ? `必需：${summary.required.map(item => `${item}`).join('、')}`
                : '无必填参数';
            const optionalText = summary.optional.length
                ? `　可选：${summary.optional.join('、')}`
                : '';
            const title = tool.title ? ` — ${tool.title}` : '';
            lines.push(`- ${tool.name}${title}`);
            lines.push(`  ${requiredText}${optionalText}`);
            const description = String(tool.description || '').replace(/\s+/g, ' ').trim();
            if (description) {
                lines.push(`  ${description.length > 120 ? `${description.slice(0, 120)}…` : description}`);
            }
        }
        lines.push('');
    }

    return `${lines.join('\n').trimEnd()}\n`;
}

function readCheatsheetIfExists() {
    try {
        if (!fs.existsSync(CHEATSHEET_PATH)) return null;
        const content = fs.readFileSync(CHEATSHEET_PATH, 'utf8');
        return content && content.trim() ? content : null;
    } catch (error) {
        log(`读取速查表失败：${error && error.message}`);
        return null;
    }
}

/**
 * 解析 Agent 传来的 groups 参数。支持两种形态：
 *   - JSON 对象字符串：{"read_file":"文件读写","xdebug_run_to_line":"调试"}
 *   - 数组（每项带 name + group）：[{"name":"read_file","group":"文件读写"}]
 * 返回扁平映射 { 工具名: 分类名 }。
 */
function parseGroupOverrides(value) {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    let raw = value;
    if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) return null;
        try { raw = JSON.parse(text); } catch {
            throw new Error('groups 参数解析失败。请传 JSON 对象，如 {"read_file":"文件读写","xdebug_run_to_line":"调试"}');
        }
    }
    const out = {};
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (!item || typeof item !== 'object') continue;
            const name = String(item.name ?? item.tool ?? '').trim();
            const group = String(item.group ?? item.category ?? '').trim();
            if (name && group) out[name] = group;
        }
    } else if (raw && typeof raw === 'object') {
        for (const [name, group] of Object.entries(raw)) {
            const key = String(name || '').trim();
            const val = String(group || '').trim();
            if (key && val) out[key] = val;
        }
    }
    return Object.keys(out).length ? out : null;
}

async function runCheatsheet(client, request) {
    const refresh = truthy(request.refresh) || truthy(request.force) || truthy(request.regenerate);

    // Agent 若直接给出分类，先落到映射文件，再强制重新生成
    const overrides = parseGroupOverrides(request.groups ?? request.categories);
    let overrideCount = 0;
    if (overrides) {
        const map = readCategoryMap();
        Object.assign(map.groups, overrides);
        map.agent = Array.from(new Set([...(map.agent || []), ...Object.keys(overrides)]));
        const groupsInUse = new Set(Object.values(map.groups));
        const extraOrder = Array.from(groupsInUse).filter(name => !DEFAULT_GROUP_ORDER.includes(name));
        if (extraOrder.length) {
            map.order = Array.from(new Set([...(map.order || []), ...extraOrder]));
        }
        writeCategoryMap(map);
        overrideCount = Object.keys(overrides).length;
        log(`Agent 写入 ${overrideCount} 条工具分类映射`);
    }

    if (!refresh && !overrideCount) {
        const cached = readCheatsheetIfExists();
        if (cached) {
            return {
                status: 'success',
                result: cached,
                path: CHEATSHEET_PATH,
                cached: true,
                message: '速查表已存在，直接返回缓存内容。需要重新生成请传 refresh:true。'
            };
        }
    }

    const tools = await client.listTools();
    let categoryMap = readCategoryMap();
    let seededMap = 0;

    // 若映射文件不存在，生成一份骨架，把当前启发式命中的分类写进去。
    // 目的：让 tool-category-map.json 始终可见、可直接编辑，
    // 避免出现「只看到 md 没有 json，分不清是没创建还是被删了」的困惑。
    if (!fs.existsSync(CATEGORY_MAP_PATH)) {
        const seeded = {};
        for (const tool of tools) {
            const name = tool && tool.name;
            if (!name) continue;
            const group = resolveToolGroup(name, { groups: {}, order: [] });
            if (group && group !== '其他') seeded[name] = group;
        }
        if (Object.keys(seeded).length) {
            const groupsInUse = new Set(Object.values(seeded));
            const extraOrder = Array.from(groupsInUse).filter(name => !DEFAULT_GROUP_ORDER.includes(name));
            try {
                // agent 留空：这批是启发式预填，不是 Agent 的判断结果
                writeCategoryMap({ groups: seeded, order: extraOrder, agent: [] });
                seededMap = Object.keys(seeded).length;
                categoryMap = readCategoryMap();
                log(`映射文件不存在，已按启发式生成骨架：${seededMap} 条`);
            } catch (error) {
                log(`生成映射骨架失败：${error && error.message}`);
            }
        }
    }

    const markdown = buildCheatsheetMarkdown(tools, client.serverInfo, categoryMap);

    let written = false;
    let writeError = '';
    try {
        fs.writeFileSync(CHEATSHEET_PATH, markdown, 'utf8');
        written = true;
    } catch (error) {
        writeError = error && error.message ? error.message : String(error);
        log(`写入速查表失败：${writeError}`);
    }

    const unmapped = tools
        .map(tool => tool && tool.name)
        .filter(name => name && resolveToolGroup(name, categoryMap) === '其他');

    const notes = [];
    if (written) notes.push(`已生成 ${tools.length} 个工具的速查表：${CHEATSHEET_PATH}`);
    else notes.push(`已生成 ${tools.length} 个工具的速查表，但写入失败（${writeError}），仅返回文本`);
    if (overrideCount) notes.push(`Agent 本次指定了 ${overrideCount} 条分类映射`);
    if (seededMap) notes.push(`映射文件原先不存在，已按启发式生成骨架（${seededMap} 条），可直接编辑 ${CATEGORY_MAP_PATH}`);
    if (unmapped.length) {
        notes.push(`仍有 ${unmapped.length} 个工具未分类（${unmapped.slice(0, 5).join('、')}${unmapped.length > 5 ? ' 等' : ''}），可用 groups 参数或 idea_set_tool_category 指定`);
    }

    return {
        status: 'success',
        result: markdown,
        path: CHEATSHEET_PATH,
        categoryMapPath: CATEGORY_MAP_PATH,
        cached: false,
        generated: true,
        written,
        toolCount: tools.length,
        overriddenGroups: overrideCount,
        unmappedTools: unmapped,
        message: notes.join('；')
    };
}

/**
 * 设置单个或一批工具的分类。写入 tool-category-map.json，下次生成速查表时生效。
 * 不重新生成速查表本体，只更新映射（除非传 regenerate:true）。
 */
async function runSetToolCategory(client, request) {
    const toolName = pickString(request, ['tool', 'toolName', 'name', 'tool_name']);
    const group = pickString(request, ['group', 'category', 'groupId', 'class']);
    const groupsArg = request.groups ?? request.categories;

    let entries = null;
    if (groupsArg !== undefined && groupsArg !== null && String(groupsArg).trim() !== '') {
        entries = parseGroupOverrides(groupsArg);
    } else {
        if (!toolName) throw new Error('缺少 tool 参数：请提供要归类的工具名，或用 groups 一次传入多个映射');
        if (!group) throw new Error('缺少 group 参数：请提供目标分类名');
        entries = { [toolName]: group };
    }
    if (!entries) throw new Error('没有可写入的分类映射');

    const map = readCategoryMap();
    const before = { ...map.groups };
    Object.assign(map.groups, entries);
    map.agent = Array.from(new Set([...(map.agent || []), ...Object.keys(entries)]));

    const groupsInUse = new Set(Object.values(map.groups));
    const extraOrder = Array.from(groupsInUse).filter(name => !DEFAULT_GROUP_ORDER.includes(name));
    if (extraOrder.length) {
        map.order = Array.from(new Set([...(map.order || []), ...extraOrder]));
    }
    writeCategoryMap(map);

    const changed = Object.keys(entries).filter(name => before[name] !== entries[name]);
    const lines = [];
    lines.push(`已写入分类映射：${Object.keys(entries).length} 条（其中变化 ${changed.length} 条）`);
    for (const [name, groups] of Object.entries(entries)) {
        const prev = before[name] ? `（原：${before[name]}）` : '';
        lines.push(`- ${name} → ${groups}${prev}`);
    }
    lines.push('');
    lines.push(`映射文件：${CATEGORY_MAP_PATH}`);
    lines.push('下次调用 idea_cheatsheet 时生效；传 refresh:true 可立即重建速查表。');

    if (truthy(request.regenerate) || truthy(request.refresh)) {
        const tools = await client.listTools();
        const markdown = buildCheatsheetMarkdown(tools, client.serverInfo, map);
        fs.writeFileSync(CHEATSHEET_PATH, markdown, 'utf8');
        lines.push(`已顺带重建速查表（${tools.length} 个工具）。`);
    }

    return {
        status: 'success',
        result: lines.join('\n'),
        categoryMapPath: CATEGORY_MAP_PATH,
        applied: entries,
        changed
    };
}

// ---------------------------------------------------------------- hunk 行号规范化

/**
 * 把 IDEA 的 hunk 输出转换为 1-based 闭区间形式，数组元素形如 “5-5”。
 *
 * 为什么需要这一步：
 *   IDEA 对“插入点” hunk（rangeStart === rangeEnd）会显示成 `lines 5-4` 这种倒挂形态。
 *   若照抄 “5-4” 传给 move_hunks_to_changelist，按文档的相交判定
 *   （line1 === line2 时要求 start <= line1 && line1 < end）会解析成空区间，
 *   永远命中不到该 hunk。正确的移动区间必须是 “5-5”。
 */
function toMoveRangeToken(hunk) {
    const start = hunk.rangeStart + 1;
    const end = Math.max(start, hunk.rangeEnd);
    return `${start}-${end}`;
}

/**
 * 解析 IDEA `list_file_hunks` 的文本输出。
 * 返回 [{ index, displayStart, displayEnd, rangeStart, rangeEnd, changelist }]
 * - displayStart/displayEnd：IDEA 展示值（1-based，插入点会出现 start > end）
 * - rangeStart/rangeEnd：LocalRange 原值（0-based，左闭右开）
 */
function parseHunkList(text) {
    const hunks = [];
    const pattern = /^#(\d+):\s*lines\s+(\d+)-(\d+)\s*\(0-based\s*\[(\d+),\s*(\d+)\)\)\s*->\s*(.+)$/;
    for (const line of String(text || '').split(/\r?\n/)) {
        const match = pattern.exec(line.trim());
        if (!match) continue;
        hunks.push({
            index: Number(match[1]),
            displayStart: Number(match[2]),
            displayEnd: Number(match[3]),
            rangeStart: Number(match[4]),
            rangeEnd: Number(match[5]),
            changelist: match[6].trim()
        });
    }
    return hunks;
}

function parseRangeToken(token) {
    const text = String(token ?? '').trim();
    if (!text) return null;
    const match = /^(\d+)\s*(?:[-~:至到]\s*(\d+))?$/.exec(text);
    if (!match) return null;
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= 0) return null;
    return start <= end ? { start, end } : { start: end, end: start };
}

function normalizeRangeList(value) {
    let raw = value;
    if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) return [];
        if (text.startsWith('[') || text.startsWith('{')) {
            try { raw = JSON.parse(text); } catch { raw = text.split(/[,;，；]+/); }
        } else {
            raw = text.split(/[,;，；\s]+/).filter(Boolean);
        }
    }
    if (!Array.isArray(raw)) raw = [raw];

    const out = [];
    for (const item of raw) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
            const start = Number(item.start ?? item.startLine ?? item.from ?? item.begin);
            const end = Number(item.end ?? item.endLine ?? item.to ?? item.finish ?? start);
            if (Number.isFinite(start) && Number.isFinite(end) && start > 0 && end > 0) {
                out.push(start <= end ? { start, end } : { start: end, end: start });
            }
            continue;
        }
        if (Array.isArray(item)) {
            const start = Number(item[0]);
            const end = Number(item[1] ?? item[0]);
            if (Number.isFinite(start) && Number.isFinite(end) && start > 0 && end > 0) {
                out.push(start <= end ? { start, end } : { start: end, end: start });
            }
            continue;
        }
        const parsed = parseRangeToken(item);
        if (parsed) out.push(parsed);
    }
    return out;
}

/** 判定 0-based 半开区间 [a, b) 是否与 hunk 相交（移植文档 §6.5 的算法） */
function intersectsHunk(a, b, hunk) {
    if (hunk.rangeStart === hunk.rangeEnd) {
        return a <= hunk.rangeStart && hunk.rangeStart < b;
    }
    return hunk.rangeStart < b && hunk.rangeEnd > a;
}

function collectHitHunks(ranges, hunks, oneBased) {
    const hits = new Map();
    const misses = [];
    for (const range of ranges) {
        const a = oneBased ? range.start - 1 : range.start;
        const b = oneBased ? range.end : range.end;
        let matched = false;
        for (const hunk of hunks) {
            if (intersectsHunk(a, b, hunk)) {
                matched = true;
                hits.set(hunk.index, hunk);
            }
        }
        if (!matched) misses.push(`${range.start}-${range.end}`);
    }
    return {
        hits: Array.from(hits.values()).sort((x, y) => x.rangeStart - y.rangeStart),
        misses
    };
}

async function runHunkNormalize(client, config, request, projectPath) {
    const file = pickString(request, ['file', 'filePath', 'file_path', 'path']);
    if (!file) throw new Error('缺少 file 参数：请提供项目相对路径，例如 src/main/kotlin/Foo.kt');

    const rawInput = request.hunks ?? request.lines ?? request.ranges ?? request.range;
    if (rawInput === undefined || rawInput === null || String(rawInput).trim() === '') {
        throw new Error('缺少 hunks 参数：请提供行区间，如 "10-25"、"10-25,40-50" 或 ["10-25","40-50"]');
    }

    const ranges = normalizeRangeList(rawInput);
    if (!ranges.length) {
        throw new Error('无法解析 hunks 参数。请使用 "起始行-结束行" 格式，例如 "10-25"，单个行号可写 "42"');
    }

    const baseMode = String(request.base ?? request.lineBase ?? request.linebase ?? 'auto').trim().toLowerCase();

    const listing = await invokeTool(client, config, 'list_file_hunks', { file }, projectPath);
    if (listing.status === 'error') return listing;

    const hunks = parseHunkList(listing.result);
    if (!hunks.length) {
        throw new Error(`IDEA 返回中没有可解析的 hunk。原始返回：${truncate(listing.result, 300)}`);
    }

    let oneBased = true;
    let note = '按 1-based 闭区间解释请求范围。';
    if (['0-based', 'zero', 'half-open', '0'].includes(baseMode)) {
        oneBased = false;
        note = '按 0-based 半开区间解释请求范围。';
    } else if (['1-based', 'one', 'closed', '1'].includes(baseMode)) {
        oneBased = true;
        note = '按 1-based 闭区间解释请求范围。';
    } else {
        const firstTry = collectHitHunks(ranges, hunks, true);
        if (firstTry.hits.length === 0) {
            const secondTry = collectHitHunks(ranges, hunks, false);
            if (secondTry.hits.length > 0) {
                oneBased = false;
                note = 'auto：按 1-based 零命中，改按 0-based 半开区间解释后命中。';
            } else {
                note = 'auto：默认按 1-based 闭区间解释。';
            }
        }
    }

    const { hits, misses } = collectHitHunks(ranges, hunks, oneBased);
    const moveArgs = hits.map(toMoveRangeToken);

    const lines = [];
    lines.push(`文件：${file}`);
    lines.push(`请求区间：${ranges.map(range => `${range.start}-${range.end}`).join(', ')}（${note}）`);
    lines.push(`IDEA 当前 ${hunks.length} 个 hunk，命中 ${hits.length} 个。`);
    lines.push('');

    if (hits.length) {
        lines.push('命中的 hunk：');
        for (const hunk of hits) {
            lines.push(`- #${hunk.index}　1-based [${hunk.rangeStart + 1}, ${Math.max(hunk.rangeStart + 1, hunk.rangeEnd)}]　0-based [${hunk.rangeStart}, ${hunk.rangeEnd})　→ ${hunk.changelist}`);
        }
        lines.push('');
        lines.push('可直接用于 idea_move_hunks 的 hunks 参数：');
        lines.push(`[${moveArgs.map(item => `"${item}"`).join(', ')}]`);
    } else {
        lines.push('没有任何请求区间命中 hunk。');
    }

    if (misses.length) {
        lines.push('');
        lines.push(`未命中任何 hunk 的区间：${misses.join(', ')}`);
    }

    const changelist = pickString(request, ['changelist', 'changeListName', 'changelistName', 'changeList', 'name']);
    if (changelist && hits.length) {
        lines.push('');
        lines.push('若要真正执行移动：');
        lines.push(`command=idea_move_hunks, file=${file}, hunks=[${moveArgs.map(item => `"${item}"`).join(', ')}], changelist=${changelist}`);
    }

    return {
        status: hits.length ? 'success' : 'error',
        result: lines.join('\n'),
        file,
        base: oneBased ? '1-based' : '0-based',
        totalHunks: hunks.length,
        matchedHunks: hits.map(hunk => ({
            index: hunk.index,
            oneBased: `${hunk.rangeStart + 1}-${Math.max(hunk.rangeStart + 1, hunk.rangeEnd)}`,
            zeroBased: `[${hunk.rangeStart}, ${hunk.rangeEnd})`,
            changelist: hunk.changelist,
            displayWas: `${hunk.displayStart}-${hunk.displayEnd}`
        })),
        moveHunks: moveArgs,
        unmatchedRanges: misses
    };
}

function collectCallArguments(request) {
    let base = {};
    const rawArguments = request.arguments ?? request.args;
    if (rawArguments !== undefined && rawArguments !== null && String(rawArguments).trim() !== '') {
        if (typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
            base = { ...rawArguments };
        } else {
            let parsed;
            try { parsed = JSON.parse(String(rawArguments)); } catch { parsed = undefined; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('arguments 必须是 JSON 对象字符串，例如 {"file_path":"src/A.kt","limit":50}');
            }
            base = parsed;
        }
    }

    for (const [key, value] of Object.entries(request)) {
        if (key === 'arguments' || key === 'args') continue;
        if (CALL_IGNORED_KEYS.has(key.toLowerCase())) continue;
        if (value === undefined || value === null) continue;
        const targetKey = key.startsWith('arg_') ? key.slice(4) : key;
        if (!targetKey) continue;
        base[targetKey] = value;
    }
    return base;
}

async function runIdeaCall(client, config, request, projectPath) {
    const tool = pickString(request, ['tool', 'toolName', 'targetTool', 'target_tool', 'mcpTool', 'mcp_tool']);
    if (!tool) {
        throw new Error('缺少 tool 参数：请提供要调用的 IDEA MCP 工具名（可用 idea_list_tools 查看）');
    }
    const args = collectCallArguments(request);
    return invokeTool(client, config, tool, args, projectPath);
}

// ---------------------------------------------------------------- 请求分发

async function handleRequest(request) {
    const config = readConfig();
    const rawCommand = String(request.command ?? '').trim();
    const command = rawCommand.toLowerCase();
    // 目标项目必须由调用方显式传入（工作区根路径或会话中提到的路径）。
    // 不读取任何全局默认值：宁可报「无法判定项目」，也不要静默操作错误工程。
    const projectPath = normalizeProjectPath(request.projectPath || request.project_path || '');

    const client = new IdeaMcpClient(config);
    await client.connect();

    try {
        if (!command) {
            const hasTool = Boolean(pickString(request, ['tool', 'toolName', 'targetTool', 'target_tool', 'mcpTool', 'mcp_tool']));
            if (hasTool) return await runIdeaCall(client, config, request, projectPath);
            return await runListTools(client, request);
        }

        switch (command) {
            case 'idea_list_tools':
            case 'list_tools':
            case 'listtools':
                return await runListTools(client, request);

            case 'idea_cheatsheet':
            case 'cheatsheet':
            case 'tool_cheatsheet':
                return await runCheatsheet(client, request);

            case 'idea_normalize_hunk':
            case 'normalize_hunk':
            case 'hunk_normalize':
                return await runHunkNormalize(client, config, request, projectPath);

            case 'idea_set_tool_category':
            case 'set_tool_category':
            case 'tool_category':
                return await runSetToolCategory(client, request);

            case 'idea_call':
            case 'call':
            case 'call_tool':
                return await runIdeaCall(client, config, request, projectPath);

            case 'idea_changelists':
            case 'changelists':
            case 'list_changelists': {
                const args = {};
                if (request.includeFiles !== undefined) args.includeFiles = truthy(request.includeFiles);
                if (request.maxFilesPerChangelist !== undefined && String(request.maxFilesPerChangelist).trim() !== '') {
                    args.maxFilesPerChangelist = request.maxFilesPerChangelist;
                }
                return await invokeTool(client, config, 'get_changelists', args, projectPath);
            }

            case 'idea_file_hunks':
            case 'file_hunks':
            case 'list_file_hunks': {
                const file = pickString(request, ['file', 'filePath', 'file_path', 'path']);
                if (!file) throw new Error('缺少 file 参数：请提供项目相对路径，例如 src/main/kotlin/Foo.kt');
                return await invokeTool(client, config, 'list_file_hunks', { file }, projectPath);
            }

            case 'idea_move_hunks':
            case 'move_hunks':
            case 'move_hunks_to_changelist': {
                const file = pickString(request, ['file', 'filePath', 'file_path', 'path']);
                const changelist = pickString(request, ['changelist', 'changeListName', 'changelistName', 'changeList', 'name']);
                if (!file) throw new Error('缺少 file 参数：请提供项目相对路径');
                if (!changelist) throw new Error('缺少 changelist 参数：请提供目标变更列表名');
                const hunks = normalizeHunks(request.hunks ?? request.ranges ?? request.lines);
                return await invokeTool(client, config, 'move_hunks_to_changelist', { file, hunks, changelist }, projectPath);
            }

            default:
                throw new Error(`未知命令 "command=${rawCommand}"。可用命令：idea_list_tools、idea_cheatsheet、idea_set_tool_category、idea_call、idea_changelists、idea_file_hunks、idea_move_hunks、idea_normalize_hunk；或省略 command 直接提供 tool 参数走通用调用。`);
        }
    } finally {
        await client.close();
    }
}

// ---------------------------------------------------------------- 入口

async function readStdin() {
    process.stdin.setEncoding('utf8');
    let data = '';
    for await (const chunk of process.stdin) data += chunk;
    return data;
}

async function main() {
    let output;
    try {
        const input = (await readStdin()).trim();
        if (!input) throw new Error('未从 stdin 收到任何输入');
        let request;
        try {
            request = JSON.parse(input);
        } catch (error) {
            throw new Error(`无法解析输入 JSON：${error.message}`);
        }
        if (!request || typeof request !== 'object' || Array.isArray(request)) {
            throw new Error('输入必须是 JSON 对象');
        }
        output = await handleRequest(request);
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        log(`处理失败：${message}`);
        output = { status: 'error', error: `IntelliJIDEAMcpBridge 错误：${message}` };
    }

    const payload = JSON.stringify(output, null, 2);
    await new Promise(resolve => {
        process.stdout.write(payload, 'utf8', resolve);
    });
    // 不调用 process.exit：让 Node 自然退出，避免 stdout 未刷完就强制终止
    // 导致 Windows 下出现 0xC0000409（STATUS_STACK_BUFFER_OVERRUN）退出码。
    process.exitCode = 0;
}

if (require.main === module) {
    main();
}

module.exports = {
    handleRequest,
    readConfig,
    coerceArguments,
    coerceValue,
    normalizeHunks,
    extractToolText,
    buildCheatsheetMarkdown,
    resolveToolGroup,
    summarizeToolParameters,
    parseGroupOverrides,
    readCategoryMap,
    writeCategoryMap,
    CHEATSHEET_PATH,
    CATEGORY_MAP_PATH,
    DEFAULT_GROUP_ORDER,
    GROUP_HEURISTICS,
    parseHunkList,
    normalizeRangeList,
    toMoveRangeToken,
    intersectsHunk,
    IdeaMcpClient
};