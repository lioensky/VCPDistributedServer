'use strict';

const {
    USER_AGENT,
    resolveConfig,
    getValidAccessToken,
    inspectAuthStatus
} = require('./oauth');

function nonEmptyString(value, name, maxLength) {
    if (typeof value !== 'string' || !value.trim() || (maxLength && value.length > maxLength)) {
        throw new Error(`${name} 必须是非空字符串${maxLength ? `，最多 ${maxLength} 字符` : ''}。`);
    }
    return value.trim();
}

function parseArgumentsObject(value) {
    if (value === undefined || value === null || value === '') return {};
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            throw new Error('arguments 必须是合法的 JSON 对象字符串。');
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('arguments 必须是 JSON 对象。');
    }
    return parsed;
}

function normalizeRequest(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('输入必须是 JSON 对象。');
    }

    const command = nonEmptyString(input.command, 'command', 120);
    if (command === 'auth_status') {
        return { kind: 'auth_status' };
    }
    if (command === 'list_tools') {
        return { kind: 'list_tools' };
    }
    if (command === 'call_tool') {
        const mcpTool = nonEmptyString(input.mcp_tool || input.target_tool, 'mcp_tool', 128);
        const args = parseArgumentsObject(input.arguments);
        return { kind: 'call_tool', name: mcpTool, arguments: args };
    }

    // 便捷直调：允许把远端 MCP 工具名直接作为 command，其余业务字段作为 arguments（也可结合 arguments 对象）。
    const extraArgs = {};
    for (const [key, val] of Object.entries(input)) {
        if (key === 'command' || key === 'arguments' || key === 'tool_name') continue;
        if (val !== undefined) extraArgs[key] = val;
    }
    const explicitArgs = input.arguments !== undefined ? parseArgumentsObject(input.arguments) : {};
    return {
        kind: 'call_tool',
        name: command,
        arguments: { ...extraArgs, ...explicitArgs }
    };
}

function isUnauthorizedError(error) {
    if (!error) return false;
    if (error.code === 401 || error.status === 401 || error.statusCode === 401) return true;
    const msg = String(error.message || '');
    return /\b401\b|unauthorized|invalid_token/i.test(msg);
}

async function withMcpClient(config, accessToken, fetchImpl, callback) {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

    const client = new Client({ name: 'VCPToolBox-Undermind', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(config.endpoint), {
        requestInit: {
            headers: {
                'User-Agent': USER_AGENT,
                Authorization: `Bearer ${accessToken}`
            }
        },
        fetch: fetchImpl
    });

    const options = {
        signal: AbortSignal.timeout(config.timeoutMs),
        timeout: config.timeoutMs,
        resetTimeoutOnProgress: true,
        maxTotalTimeout: config.timeoutMs
    };
    const onAbort = () => {
        client.close().catch(() => {});
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
    try {
        await client.connect(transport, options);
        return await callback(client, options);
    } finally {
        options.signal.removeEventListener('abort', onAbort);
        await client.close().catch(() => {});
    }
}

async function executeMcpOperation(config, request, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    let { token } = await getValidAccessToken(config, { fetchImpl, now });

    const runOnce = async (accessToken) => withMcpClient(config, accessToken, fetchImpl, async (client, options) => {
        const { tools } = await client.listTools({}, options);
        if (request.kind === 'list_tools') {
            return {
                status: 'success',
                result: {
                    endpoint: config.endpoint,
                    tool_count: tools.length,
                    tools: tools.map(tool => ({
                        name: tool.name,
                        description: tool.description || '',
                        inputSchema: tool.inputSchema || { type: 'object', properties: {} }
                    }))
                }
            };
        }

        const matched = tools.find(tool => tool.name === request.name);
        if (!matched) {
            const available = tools.map(tool => tool.name).join(', ');
            return {
                status: 'error',
                error: `Undermind MCP 未提供工具 "${request.name}"。可用工具: ${available || '(无)'}`,
                result: { available_tools: tools.map(tool => tool.name) }
            };
        }

        const response = await client.callTool(
            { name: request.name, arguments: request.arguments },
            undefined,
            options
        );
        const content = Array.isArray(response.content) ? response.content : [];
        const result = {
            ...(response.structuredContent && typeof response.structuredContent === 'object' ? response.structuredContent : {}),
            content
        };
        if (response.isError) {
            const errorText = content
                .filter(item => item && item.type === 'text' && typeof item.text === 'string')
                .map(item => item.text)
                .join('\n')
                .trim();
            return {
                status: 'error',
                error: errorText || `Undermind MCP 工具 "${request.name}" 返回错误。`,
                result
            };
        }
        return { status: 'success', result };
    });

    try {
        return await runOnce(token.access_token);
    } catch (error) {
        if (!isUnauthorizedError(error)) throw error;
        // 遇到 401 时加锁刷新一次令牌并重试，防止因服务端提前吊销/时钟偏差导致单次失败。
        const refreshed = await getValidAccessToken(config, {
            fetchImpl,
            now,
            forceRefresh: true,
            previousAccessToken: token.access_token
        });
        token = refreshed.token;
        return await runOnce(token.access_token);
    }
}

async function processRequest(input, { fetch: fetchImpl = globalThis.fetch, env = process.env, pluginDir, now = () => Date.now() } = {}) {
    const request = normalizeRequest(input);
    const config = resolveConfig({ env, pluginDir });

    if (request.kind === 'auth_status') {
        const status = await inspectAuthStatus(config, { now: typeof now === 'function' ? now() : now });
        return { status: 'success', result: status };
    }

    return executeMcpOperation(config, request, { fetchImpl, now });
}

if (require.main === module) {
    (async () => {
        try {
            let raw = '';
            for await (const chunk of process.stdin) raw += chunk;
            const parsed = raw.trim() ? JSON.parse(raw) : {};
            const output = await processRequest(parsed);
            process.stdout.write(JSON.stringify(output));
        } catch (error) {
            process.stdout.write(JSON.stringify({ status: 'error', error: error.message }));
            process.exitCode = 1;
        }
    })();
}

module.exports = {
    processRequest,
    normalizeRequest,
    isUnauthorizedError,
    USER_AGENT
};
