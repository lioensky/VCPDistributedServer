'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
    DEFAULTS,
    USER_AGENT,
    resolveConfig,
    generatePkcePair,
    buildAuthorizationUrl,
    exchangeAuthorizationCode,
    readTokenStore,
    writeTokenStoreAtomic,
    getValidAccessToken,
    revokeStoredToken
} = require('./oauth');
const { processRequest, normalizeRequest } = require('./Undermind');
const { parseLoopbackCallback } = require('./auth');

async function makeTempDir() {
    return fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-undermind-test-'));
}

function createMockServer({
    validToken = 'tok_v1',
    refreshedToken = 'tok_v2',
    refreshedRefreshToken = 'rt_v2',
    sse = false,
    isError = false,
    rejectFirstCallWith401 = false,
    refreshDelayMs = 0
} = {}) {
    const state = {
        currentValidToken: validToken,
        tokenRefreshCount: 0,
        mcpRequests: [],
        tokenRequests: [],
        rejectedOnce: false
    };

    const fetch = async (url, init = {}) => {
        const urlStr = String(url);
        const headers = new Headers(init.headers);
        assert.equal(headers.get('user-agent'), USER_AGENT);

        if (urlStr === DEFAULTS.tokenEndpoint) {
            const params = new URLSearchParams(init.body);
            state.tokenRequests.push(Object.fromEntries(params.entries()));
            const grantType = params.get('grant_type');
            if (grantType === 'authorization_code') {
                return new Response(JSON.stringify({
                    access_token: validToken,
                    refresh_token: 'rt_v1',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: 'mcp'
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (grantType === 'refresh_token') {
                if (refreshDelayMs > 0) {
                    await new Promise(resolve => setTimeout(resolve, refreshDelayMs));
                }
                state.tokenRefreshCount++;
                state.currentValidToken = refreshedToken;
                return new Response(JSON.stringify({
                    access_token: refreshedToken,
                    refresh_token: refreshedRefreshToken,
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: 'mcp'
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ error: 'unsupported_grant_type' }), { status: 400 });
        }

        if (urlStr === DEFAULTS.revocationEndpoint) {
            return new Response('', { status: 200 });
        }

        if (urlStr === DEFAULTS.endpoint) {
            const authHeader = headers.get('authorization');
            if (rejectFirstCallWith401 && !state.rejectedOnce) {
                state.rejectedOnce = true;
                return new Response('', {
                    status: 401,
                    headers: { 'www-authenticate': 'Bearer error="invalid_token"' }
                });
            }
            if (authHeader !== `Bearer ${state.currentValidToken}`) {
                return new Response('', { status: 401 });
            }
            if (init.method === 'GET') {
                return new Response(null, { status: 405 });
            }
            const message = JSON.parse(init.body);
            state.mcpRequests.push(message);
            if (message.method === 'notifications/initialized') {
                return new Response(null, { status: 202 });
            }
            let result;
            if (message.method === 'initialize') {
                result = {
                    protocolVersion: '2025-03-26',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'undermind-mock', version: '1.0.0' }
                };
            } else if (message.method === 'tools/list') {
                result = {
                    tools: [
                        {
                            name: 'list_workspaces',
                            description: 'List user Undermind workspaces',
                            inputSchema: { type: 'object', properties: {} }
                        },
                        {
                            name: 'deep_search',
                            description: 'Run deep scientific search',
                            inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
                        }
                    ]
                };
            } else if (message.method === 'tools/call') {
                assert.equal(headers.get('mcp-session-id'), 'undermind-session');
                result = {
                    content: [{ type: 'text', text: isError ? 'quota exceeded' : `Result for ${message.params.name}: ${JSON.stringify(message.params.arguments)}` }],
                    structuredContent: { ok: !isError, echoed: message.params.arguments },
                    ...(isError ? { isError: true } : {})
                };
            } else {
                throw new Error(`Unexpected MCP method: ${message.method}`);
            }
            const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
            const useSse = sse && message.method === 'tools/call';
            return new Response(useSse ? `event: message\ndata: ${body}\n\n` : body, {
                status: 200,
                headers: {
                    'Content-Type': useSse ? 'text/event-stream' : 'application/json',
                    'Mcp-Session-Id': 'undermind-session'
                }
            });
        }

        throw new Error(`Unexpected URL: ${urlStr}`);
    };

    return { fetch, state };
}

test('PKCE pair uses S256 and authorization URL includes resource indicator', () => {
    const { codeVerifier, codeChallenge, codeChallengeMethod } = generatePkcePair();
    assert.equal(codeChallengeMethod, 'S256');
    const expected = crypto.createHash('sha256').update(codeVerifier).digest('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    assert.equal(codeChallenge, expected);

    const config = { ...DEFAULTS, clientId: 'https://example.com/client.json' };
    const authUrl = new URL(buildAuthorizationUrl(config, { state: 'st_123', codeChallenge }));
    assert.equal(`${authUrl.origin}${authUrl.pathname}`, DEFAULTS.authorizationEndpoint);
    assert.equal(authUrl.searchParams.get('client_id'), 'https://example.com/client.json');
    assert.equal(authUrl.searchParams.get('scope'), 'mcp');
    assert.equal(authUrl.searchParams.get('resource'), DEFAULTS.endpoint);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
});

test('authorization code exchange persists token and auth_status reports authorized', async () => {
    const dir = await makeTempDir();
    try {
        const tokenFile = path.join(dir, 'state', 'oauth-token.json');
        const env = {
            UNDERMIND_CLIENT_ID: 'https://example.com/client.json',
            UNDERMIND_TOKEN_FILE: tokenFile
        };
        const config = resolveConfig({ env, pluginDir: dir });
        const mock = createMockServer();

        const now = 1_700_000_000_000;
        const token = await exchangeAuthorizationCode(config, { code: 'abc', codeVerifier: 'ver_1' }, { fetchImpl: mock.fetch, now });
        assert.equal(token.access_token, 'tok_v1');
        assert.equal(token.refresh_token, 'rt_v1');
        assert.equal(mock.state.tokenRequests[0].grant_type, 'authorization_code');
        assert.equal(mock.state.tokenRequests[0].resource, DEFAULTS.endpoint);

        const status = await processRequest({ command: 'auth_status' }, { env, pluginDir: dir, now: () => now + 10_000 });
        assert.equal(status.status, 'success');
        assert.deepEqual(status.result, { authorized: true, access_token_expired: false });
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('auth_status exposes only status flags, including on expiry or missing credentials', async () => {
    const dir = await makeTempDir();
    try {
        const tokenFile = path.join(dir, 'mock-private-file.json');
        const status = () => processRequest({ command: 'auth_status' }, {
            pluginDir: dir, env: { UNDERMIND_TOKEN_FILE: tokenFile }, now: () => 1000
        });
        assert.deepEqual((await status()).result, { authorized: false, access_token_expired: null });
        await writeTokenStoreAtomic(tokenFile, { access_token: 'fixture', expires_at: 1000 });
        assert.deepEqual((await status()).result, { authorized: true, access_token_expired: true });
        await fsp.writeFile(tokenFile, 'invalid-private-fixture');
        await assert.rejects(status(), { message: '无法读取 Undermind 本地授权状态，请检查文件权限或重新登录。' });
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('list_tools and call_tool work with JSON and SSE responses and direct command shortcut', async () => {
    const dir = await makeTempDir();
    try {
        const tokenFile = path.join(dir, 'oauth-token.json');
        const env = { UNDERMIND_CLIENT_ID: 'client_demo', UNDERMIND_TOKEN_FILE: tokenFile };
        const now = 1_700_000_000_000;
        await writeTokenStoreAtomic(tokenFile, {
            access_token: 'tok_v1',
            refresh_token: 'rt_v1',
            token_type: 'Bearer',
            scope: 'mcp',
            expires_at: now + 3600_000,
            updated_at: now,
            client_id: 'client_demo'
        });

        const mock = createMockServer({ sse: true });
        const listed = await processRequest({ command: 'list_tools' }, { fetch: mock.fetch, env, pluginDir: dir, now: () => now });
        assert.equal(listed.status, 'success');
        assert.equal(listed.result.tool_count, 2);
        assert.deepEqual(listed.result.tools.map(t => t.name), ['list_workspaces', 'deep_search']);

        const called = await processRequest(
            { command: 'call_tool', mcp_tool: 'deep_search', arguments: '{"query":"anodal 2 mA tDCS"}' },
            { fetch: mock.fetch, env, pluginDir: dir, now: () => now }
        );
        assert.equal(called.status, 'success');
        assert.equal(called.result.echoed.query, 'anodal 2 mA tDCS');
        assert.match(called.result.content[0].text, /anodal 2 mA tDCS/);

        const shortcut = await processRequest(
            { command: 'deep_search', query: 'mRNA stability', tool_name: 'Undermind' },
            { fetch: mock.fetch, env, pluginDir: dir, now: () => now }
        );
        assert.equal(shortcut.status, 'success');
        assert.deepEqual(shortcut.result.echoed, { query: 'mRNA stability' });
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('concurrent near-expiry refresh rotates refresh token only once under file lock', async () => {
    const dir = await makeTempDir();
    try {
        const tokenFile = path.join(dir, 'oauth-token.json');
        const env = { UNDERMIND_CLIENT_ID: 'client_demo', UNDERMIND_TOKEN_FILE: tokenFile };
        const config = resolveConfig({ env, pluginDir: dir });
        const now = 1_700_000_000_000;
        await writeTokenStoreAtomic(tokenFile, {
            access_token: 'tok_old',
            refresh_token: 'rt_v1',
            token_type: 'Bearer',
            scope: 'mcp',
            expires_at: now + 10_000, // within refreshSkewMs
            updated_at: now - 3590_000,
            client_id: 'client_demo'
        });

        const mock = createMockServer({ validToken: 'tok_old', refreshedToken: 'tok_v2', refreshedRefreshToken: 'rt_v2', refreshDelayMs: 60 });
        const [r1, r2, r3] = await Promise.all([
            getValidAccessToken(config, { fetchImpl: mock.fetch, now: () => now }),
            getValidAccessToken(config, { fetchImpl: mock.fetch, now: () => now }),
            getValidAccessToken(config, { fetchImpl: mock.fetch, now: () => now })
        ]);

        assert.equal(mock.state.tokenRefreshCount, 1);
        assert.equal(r1.token.access_token, 'tok_v2');
        assert.equal(r2.token.access_token, 'tok_v2');
        assert.equal(r3.token.access_token, 'tok_v2');

        const persisted = await readTokenStore(tokenFile);
        assert.equal(persisted.access_token, 'tok_v2');
        assert.equal(persisted.refresh_token, 'rt_v2');
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('401 from MCP triggers forced token refresh and transparent retry', async () => {
    const dir = await makeTempDir();
    try {
        const tokenFile = path.join(dir, 'oauth-token.json');
        const env = { UNDERMIND_CLIENT_ID: 'client_demo', UNDERMIND_TOKEN_FILE: tokenFile };
        const now = 1_700_000_000_000;
        await writeTokenStoreAtomic(tokenFile, {
            access_token: 'tok_v1',
            refresh_token: 'rt_v1',
            token_type: 'Bearer',
            scope: 'mcp',
            expires_at: now + 3600_000,
            updated_at: now,
            client_id: 'client_demo'
        });

        const mock = createMockServer({ rejectFirstCallWith401: true });
        const result = await processRequest(
            { command: 'call_tool', mcp_tool: 'list_workspaces', arguments: '{}' },
            { fetch: mock.fetch, env, pluginDir: dir, now: () => now }
        );
        assert.equal(result.status, 'success');
        assert.equal(mock.state.tokenRefreshCount, 1);
        const persisted = await readTokenStore(tokenFile);
        assert.equal(persisted.access_token, 'tok_v2');
        assert.equal(persisted.refresh_token, 'rt_v2');
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('MCP error responses, unknown tools, invalid arguments and revoke work as expected', async () => {
    const dir = await makeTempDir();
    try {
        const tokenFile = path.join(dir, 'oauth-token.json');
        const env = { UNDERMIND_CLIENT_ID: 'client_demo', UNDERMIND_TOKEN_FILE: tokenFile };
        const now = 1_700_000_000_000;
        await writeTokenStoreAtomic(tokenFile, {
            access_token: 'tok_v1',
            refresh_token: 'rt_v1',
            token_type: 'Bearer',
            scope: 'mcp',
            expires_at: now + 3600_000,
            updated_at: now,
            client_id: 'client_demo'
        });

        const errMock = createMockServer({ isError: true });
        const errRes = await processRequest(
            { command: 'call_tool', mcp_tool: 'deep_search', arguments: { query: 'test' } },
            { fetch: errMock.fetch, env, pluginDir: dir, now: () => now }
        );
        assert.equal(errRes.status, 'error');
        assert.equal(errRes.error, 'quota exceeded');

        const missingTool = await processRequest(
            { command: 'call_tool', mcp_tool: 'nonexistent_tool' },
            { fetch: errMock.fetch, env, pluginDir: dir, now: () => now }
        );
        assert.equal(missingTool.status, 'error');
        assert.match(missingTool.error, /nonexistent_tool/);
        assert.deepEqual(missingTool.result.available_tools, ['list_workspaces', 'deep_search']);

        for (const bad of [null, [], {}, { command: 'call_tool' }, { command: 'call_tool', mcp_tool: 'x', arguments: '[1,2]' }, { command: 'call_tool', mcp_tool: 'x', arguments: 'not-json' }]) {
            assert.throws(() => normalizeRequest(bad));
        }

        assert.deepEqual(parseLoopbackCallback('http://127.0.0.1:8787/callback'), { host: '127.0.0.1', port: 8787, pathname: '/callback' });
        assert.throws(() => parseLoopbackCallback('https://example.com/callback'));

        const config = resolveConfig({ env, pluginDir: dir });
        const revoked = await revokeStoredToken(config, { fetchImpl: errMock.fetch });
        assert.equal(revoked.localRemoved, true);
        assert.equal(revoked.remoteRevoked, true);
        assert.equal(await readTokenStore(tokenFile), null);
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});
