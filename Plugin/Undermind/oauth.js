'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const DEFAULTS = Object.freeze({
    endpoint: 'https://mcp.undermind.ai/mcp',
    authorizationEndpoint: 'https://api.undermind.ai/o/authorize/',
    tokenEndpoint: 'https://api.undermind.ai/o/token/',
    revocationEndpoint: 'https://api.undermind.ai/o/revoke_token/',
    redirectUri: 'http://127.0.0.1:8787/callback',
    scope: 'mcp',
    timeoutMs: 180000,
    refreshSkewMs: 120000,
    lockTimeoutMs: 15000,
    staleLockMs: 30000
});

const USER_AGENT = 'VCPToolBox-Undermind/1.0.0 (https://github.com/lioensky/VCPToolBox)';
const DEFAULT_PLUGIN_DIR = __dirname;

function parseEnvFile(content) {
    const result = {};
    for (const rawLine of String(content || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        let value = line.slice(eqIdx + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
            (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
        ) {
            value = value.slice(1, -1);
        }
        result[key] = value;
    }
    return result;
}

function loadPluginEnv(pluginDir = DEFAULT_PLUGIN_DIR) {
    const envPath = path.join(pluginDir, 'config.env');
    try {
        if (!fs.existsSync(envPath)) return {};
        return parseEnvFile(fs.readFileSync(envPath, 'utf8'));
    } catch {
        return {};
    }
}

function resolveConfig({ env = process.env, pluginDir = DEFAULT_PLUGIN_DIR } = {}) {
    const fileEnv = loadPluginEnv(pluginDir);
    const pick = (key, fallback = '') => {
        const fromEnv = env && env[key] !== undefined && String(env[key]).trim() !== '' ? String(env[key]).trim() : '';
        if (fromEnv) return fromEnv;
        const fromFile = fileEnv[key] !== undefined && String(fileEnv[key]).trim() !== '' ? String(fileEnv[key]).trim() : '';
        if (fromFile) return fromFile;
        return fallback;
    };

    const rawTimeout = Number(pick('UNDERMIND_TIMEOUT_MS', String(DEFAULTS.timeoutMs)));
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? Math.floor(rawTimeout) : DEFAULTS.timeoutMs;
    const tokenFile = pick('UNDERMIND_TOKEN_FILE') || path.join(pluginDir, 'state', 'oauth-token.json');

    return {
        clientId: pick('UNDERMIND_CLIENT_ID'),
        redirectUri: pick('UNDERMIND_REDIRECT_URI', DEFAULTS.redirectUri),
        endpoint: pick('UNDERMIND_MCP_ENDPOINT', DEFAULTS.endpoint),
        authorizationEndpoint: pick('UNDERMIND_AUTH_ENDPOINT', DEFAULTS.authorizationEndpoint),
        tokenEndpoint: pick('UNDERMIND_TOKEN_ENDPOINT', DEFAULTS.tokenEndpoint),
        revocationEndpoint: pick('UNDERMIND_REVOCATION_ENDPOINT', DEFAULTS.revocationEndpoint),
        scope: pick('UNDERMIND_SCOPE', DEFAULTS.scope),
        tokenFile: path.resolve(pluginDir, tokenFile),
        timeoutMs
    };
}

function base64Url(buffer) {
    return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function generatePkcePair() {
    const codeVerifier = base64Url(crypto.randomBytes(32));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
    return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

function generateState() {
    return base64Url(crypto.randomBytes(24));
}

function buildAuthorizationUrl(config, { state, codeChallenge }) {
    if (!config.clientId) {
        throw new Error('未配置 UNDERMIND_CLIENT_ID。请在 Plugin/Undermind/config.env 中设置 CIMD URL 或预注册的 client_id。');
    }
    const url = new URL(config.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('scope', config.scope);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('resource', config.endpoint);
    return url.toString();
}

function normalizeTokenResponse(payload, { now = Date.now(), previous = null, clientId = '' } = {}) {
    if (!payload || typeof payload !== 'object' || typeof payload.access_token !== 'string' || !payload.access_token.trim()) {
        throw new Error('OAuth 令牌响应缺少有效的 access_token。');
    }
    const expiresInSec = Number(payload.expires_in);
    const expiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0
        ? now + Math.floor(expiresInSec * 1000)
        : now + 3600 * 1000;

    return {
        access_token: payload.access_token.trim(),
        refresh_token: typeof payload.refresh_token === 'string' && payload.refresh_token.trim()
            ? payload.refresh_token.trim()
            : (previous && previous.refresh_token ? previous.refresh_token : ''),
        token_type: typeof payload.token_type === 'string' && payload.token_type.trim() ? payload.token_type.trim() : 'Bearer',
        scope: typeof payload.scope === 'string' && payload.scope.trim() ? payload.scope.trim() : (previous && previous.scope ? previous.scope : DEFAULTS.scope),
        expires_at: expiresAt,
        updated_at: now,
        client_id: clientId || (previous && previous.client_id ? previous.client_id : '')
    };
}

async function readTokenStore(tokenFile) {
    try {
        const raw = await fsp.readFile(tokenFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        return parsed;
    } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        throw new Error('无法读取 Undermind 本地授权状态，请检查文件权限或重新登录。');
    }
}

async function writeTokenStoreAtomic(tokenFile, tokenData) {
    const dir = path.dirname(tokenFile);
    await fsp.mkdir(dir, { recursive: true });
    const tmpFile = `${tokenFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const serialized = `${JSON.stringify(tokenData, null, 2)}\n`;
    await fsp.writeFile(tmpFile, serialized, { encoding: 'utf8', mode: 0o600 });
    try {
        await fsp.rename(tmpFile, tokenFile);
    } catch (error) {
        // Windows 下偶发目标文件短暂占用时兜底覆盖
        await fsp.copyFile(tmpFile, tokenFile);
        await fsp.unlink(tmpFile).catch(() => {});
        if (error && error.code !== 'EPERM' && error.code !== 'EEXIST' && error.code !== 'EACCES') {
            throw error;
        }
    }
    try {
        await fsp.chmod(tokenFile, 0o600);
    } catch {
        // Windows 忽略 POSIX chmod 差异
    }
}

async function removeTokenStore(tokenFile) {
    try {
        await fsp.unlink(tokenFile);
        return true;
    } catch (error) {
        if (error && error.code === 'ENOENT') return false;
        throw error;
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// 跨进程文件锁：防止并发请求同时触发 Refresh Token 轮换导致旧 refresh_token 失效。
async function withFileLock(tokenFile, fn, { lockTimeoutMs = DEFAULTS.lockTimeoutMs, staleLockMs = DEFAULTS.staleLockMs } = {}) {
    const dir = path.dirname(tokenFile);
    await fsp.mkdir(dir, { recursive: true });
    const lockPath = `${tokenFile}.lock`;
    const deadline = Date.now() + lockTimeoutMs;
    let handle = null;

    while (!handle) {
        try {
            handle = await fsp.open(lockPath, 'wx', 0o600);
            await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
        } catch (error) {
            if (!error || error.code !== 'EEXIST') throw error;
            try {
                const stat = await fsp.stat(lockPath);
                if (Date.now() - stat.mtimeMs > staleLockMs) {
                    await fsp.unlink(lockPath).catch(() => {});
                    continue;
                }
            } catch {
                // 锁刚被其他进程释放，立即重试
                continue;
            }
            if (Date.now() >= deadline) {
                throw new Error('等待 Undermind OAuth 令牌刷新锁超时，请稍后重试。');
            }
            await sleep(50);
        }
    }

    try {
        return await fn();
    } finally {
        try { await handle.close(); } catch {}
        try { await fsp.unlink(lockPath); } catch {}
    }
}

async function postTokenForm(tokenEndpoint, params, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
    const body = new URLSearchParams(params);
    const response = await fetchImpl(tokenEndpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'User-Agent': USER_AGENT
        },
        body: body.toString(),
        signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = null;
    }
    if (!response.ok) {
        const detail = parsed && (parsed.error_description || parsed.error)
            ? `${parsed.error || 'oauth_error'}: ${parsed.error_description || ''}`.trim()
            : (text || `HTTP ${response.status}`);
        const err = new Error(`Undermind OAuth 令牌请求失败 (${response.status}): ${detail}`);
        err.status = response.status;
        err.oauthError = parsed && parsed.error ? parsed.error : undefined;
        throw err;
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Undermind OAuth 令牌端点返回了非 JSON 响应。');
    }
    return parsed;
}

async function exchangeAuthorizationCode(config, { code, codeVerifier }, { fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
    if (!config.clientId) {
        throw new Error('未配置 UNDERMIND_CLIENT_ID。');
    }
    const payload = await postTokenForm(config.tokenEndpoint, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        code_verifier: codeVerifier,
        resource: config.endpoint
    }, { fetchImpl });

    const tokenData = normalizeTokenResponse(payload, { now, clientId: config.clientId });
    await writeTokenStoreAtomic(config.tokenFile, tokenData);
    return tokenData;
}

async function refreshTokenLocked(config, { fetchImpl = globalThis.fetch, now = Date.now(), force = false, expectedAccessToken = '' } = {}) {
    return withFileLock(config.tokenFile, async () => {
        const current = await readTokenStore(config.tokenFile);
        if (!current || !current.access_token) {
            throw new Error('尚未完成 Undermind OAuth 授权。请先在终端运行：node Plugin/Undermind/auth.js login');
        }

        const currentNow = typeof now === 'function' ? now() : now;
        const stillFresh = typeof current.expires_at === 'number' && current.expires_at - DEFAULTS.refreshSkewMs > currentNow;

        // 另一个并发进程可能已经完成了轮换刷新：
        // - 非强制刷新时，只要当前磁盘里的 token 未临期就直接复用；
        // - 强制刷新（401 触发）时，若磁盘里的 access_token 已不同于刚才失败的那个旧 token，也直接复用。
        if (!force && stillFresh) {
            return { token: current, refreshed: false };
        }
        if (force && expectedAccessToken && current.access_token !== expectedAccessToken && stillFresh) {
            return { token: current, refreshed: false };
        }

        if (!current.refresh_token) {
            throw new Error('Undermind 访问令牌已过期且缺少 refresh_token。请重新运行：node Plugin/Undermind/auth.js login');
        }

        const clientId = config.clientId || current.client_id;
        if (!clientId) {
            throw new Error('缺少 UNDERMIND_CLIENT_ID，无法刷新 Undermind 令牌。请在 Plugin/Undermind/config.env 中配置。');
        }

        const payload = await postTokenForm(config.tokenEndpoint, {
            grant_type: 'refresh_token',
            refresh_token: current.refresh_token,
            client_id: clientId,
            resource: config.endpoint
        }, { fetchImpl });

        const updated = normalizeTokenResponse(payload, { now: currentNow, previous: current, clientId });
        await writeTokenStoreAtomic(config.tokenFile, updated);
        return { token: updated, refreshed: true };
    });
}

async function getValidAccessToken(config, { fetchImpl = globalThis.fetch, now = () => Date.now(), forceRefresh = false, previousAccessToken = '' } = {}) {
    const currentNow = typeof now === 'function' ? now() : now;
    if (!forceRefresh) {
        const cached = await readTokenStore(config.tokenFile);
        if (!cached || !cached.access_token) {
            throw new Error('尚未完成 Undermind OAuth 授权。请先在终端运行：node Plugin/Undermind/auth.js login');
        }
        if (typeof cached.expires_at === 'number' && cached.expires_at - DEFAULTS.refreshSkewMs > currentNow) {
            return { token: cached, refreshed: false };
        }
    }
    return refreshTokenLocked(config, {
        fetchImpl,
        now: currentNow,
        force: forceRefresh,
        expectedAccessToken: previousAccessToken
    });
}

async function revokeStoredToken(config, { fetchImpl = globalThis.fetch } = {}) {
    const current = await readTokenStore(config.tokenFile);
    let remoteRevoked = false;
    if (current && config.revocationEndpoint) {
        const clientId = config.clientId || current.client_id;
        const targetToken = current.refresh_token || current.access_token;
        if (clientId && targetToken) {
            try {
                const body = new URLSearchParams({
                    token: targetToken,
                    client_id: clientId
                });
                const res = await fetchImpl(config.revocationEndpoint, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'User-Agent': USER_AGENT
                    },
                    body: body.toString(),
                    signal: AbortSignal.timeout(15000)
                });
                remoteRevoked = res.ok;
            } catch {
                remoteRevoked = false;
            }
        }
    }
    const localRemoved = await removeTokenStore(config.tokenFile);
    return { localRemoved, remoteRevoked };
}

async function inspectAuthStatus(config, { now = Date.now() } = {}) {
    const stored = await readTokenStore(config.tokenFile);
    const authorized = Boolean(stored?.access_token);
    return {
        authorized,
        access_token_expired: authorized && Number.isFinite(stored.expires_at) ? stored.expires_at <= now : null
    };
}

module.exports = {
    DEFAULTS,
    USER_AGENT,
    parseEnvFile,
    loadPluginEnv,
    resolveConfig,
    generatePkcePair,
    generateState,
    buildAuthorizationUrl,
    normalizeTokenResponse,
    readTokenStore,
    writeTokenStoreAtomic,
    removeTokenStore,
    withFileLock,
    exchangeAuthorizationCode,
    refreshTokenLocked,
    getValidAccessToken,
    revokeStoredToken,
    inspectAuthStatus
};
