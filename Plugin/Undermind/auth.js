'use strict';

const http = require('node:http');
const { spawn } = require('node:child_process');
const {
    resolveConfig,
    generatePkcePair,
    generateState,
    buildAuthorizationUrl,
    exchangeAuthorizationCode,
    refreshTokenLocked,
    revokeStoredToken,
    inspectAuthStatus
} = require('./oauth');
const { processRequest } = require('./Undermind');

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function tryOpenBrowser(url) {
    try {
        if (process.platform === 'win32') {
            const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true
            });
            child.unref();
            return true;
        }
        const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
        const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
        child.unref();
        return true;
    } catch {
        return false;
    }
}

function parseLoopbackCallback(redirectUri) {
    let parsed;
    try {
        parsed = new URL(redirectUri);
    } catch {
        throw new Error(`无效的 UNDERMIND_REDIRECT_URI: ${redirectUri}`);
    }
    if (parsed.protocol !== 'http:') {
        throw new Error(`本地 CLI 登录仅支持 http:// 回环回调地址，当前为: ${redirectUri}`);
    }
    const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
    if (!allowedHosts.has(parsed.hostname)) {
        throw new Error(`本地回调主机必须是 127.0.0.1 或 localhost，当前为: ${parsed.hostname}`);
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`无效的回调端口: ${parsed.port}`);
    }
    return {
        host: parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname.replace(/^\[|\]$/g, ''),
        port,
        pathname: parsed.pathname || '/'
    };
}

function renderHtml(title, body) {
    return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:600px;margin:48px auto;padding:0 20px;line-height:1.6;color:#111}code{background:#f3f4f6;padding:2px 6px;border-radius:4px}</style>
</head>
<body><h2>${escapeHtml(title)}</h2><p>${body}</p></body>
</html>`;
}

async function runLogin({ noBrowser = false, timeoutSec = 300 } = {}) {
    const config = resolveConfig();
    if (!config.clientId) {
        console.error('错误：未配置 UNDERMIND_CLIENT_ID。');
        console.error('请先复制 Plugin/Undermind/config.env.example 为 Plugin/Undermind/config.env，并填入你的 CIMD URL 或预注册 client_id。');
        console.error('参考文档：Plugin/Undermind/README.md');
        process.exitCode = 1;
        return;
    }

    const callback = parseLoopbackCallback(config.redirectUri);
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const expectedState = generateState();
    const authUrl = buildAuthorizationUrl(config, { state: expectedState, codeChallenge });

    let finish;
    let fail;
    const callbackPromise = new Promise((resolve, reject) => {
        finish = resolve;
        fail = reject;
    });

    const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', `http://${callback.host}:${callback.port}`);
        if (reqUrl.pathname !== callback.pathname) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
            return;
        }
        const error = reqUrl.searchParams.get('error');
        const errorDesc = reqUrl.searchParams.get('error_description');
        const state = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');

        if (error) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderHtml('Undermind 授权被拒绝或失败', `${escapeHtml(error)} ${escapeHtml(errorDesc || '')}`));
            fail(new Error(`OAuth 授权失败: ${error}${errorDesc ? ` (${errorDesc})` : ''}`));
            return;
        }
        if (!code || state !== expectedState) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderHtml('Undermind 授权校验失败', 'state 不匹配或缺少授权码 code，请重新执行登录命令。'));
            fail(new Error('OAuth 回调 state 校验失败或缺少授权码 code。'));
            return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderHtml('Undermind 授权成功', '已收到授权码，正在后台换取并保存令牌。你可以关闭此页面并返回终端查看结果。'));
        finish({ code });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(callback.port, callback.host, () => {
            server.off('error', reject);
            resolve();
        });
    });

    const timer = setTimeout(() => {
        fail(new Error(`等待浏览器 OAuth 回调超时（${timeoutSec} 秒）。`));
    }, timeoutSec * 1000);

    try {
        console.log('已启动本地 OAuth 回调监听：', config.redirectUri);
        console.log('\n请在浏览器中打开以下链接并登录授权 Undermind：\n');
        console.log(authUrl);
        console.log('');
        if (!noBrowser) {
            const opened = tryOpenBrowser(authUrl);
            if (opened) console.log('已尝试自动打开默认浏览器；如未弹出，请手动复制上面的链接。');
        }

        const { code } = await callbackPromise;
        console.log('收到授权码，正在向 Undermind 换取访问令牌...');
        const token = await exchangeAuthorizationCode(config, { code, codeVerifier });
        console.log('授权成功！令牌已保存到：', config.tokenFile);
        console.log('Access Token 过期时间：', new Date(token.expires_at).toISOString());
        console.log('Refresh Token 已保存：', token.refresh_token ? '是（后续会自动续期）' : '否');
        console.log('\n下一步可运行 `node Plugin/Undermind/auth.js tools` 查看账号下可用的 MCP 工具列表。');
    } finally {
        clearTimeout(timer);
        await new Promise(resolve => server.close(() => resolve()));
    }
}

async function main(argv = process.argv.slice(2)) {
    const cmd = argv[0] || 'status';
    const noBrowser = argv.includes('--no-browser');

    if (cmd === 'login') {
        await runLogin({ noBrowser });
        return;
    }
    if (cmd === 'status') {
        const status = await inspectAuthStatus(resolveConfig());
        console.log(JSON.stringify(status, null, 2));
        return;
    }
    if (cmd === 'refresh') {
        const config = resolveConfig();
        const { token } = await refreshTokenLocked(config, { force: true });
        console.log(JSON.stringify({
            refreshed: true,
            expires_at: new Date(token.expires_at).toISOString(),
            has_refresh_token: Boolean(token.refresh_token),
            token_file: config.tokenFile
        }, null, 2));
        return;
    }
    if (cmd === 'logout') {
        const result = await revokeStoredToken(resolveConfig());
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    if (cmd === 'tools') {
        const out = await processRequest({ command: 'list_tools' });
        console.log(JSON.stringify(out, null, 2));
        if (out.status !== 'success') process.exitCode = 1;
        return;
    }
    console.log([
        '用法: node Plugin/Undermind/auth.js <command> [--no-browser]',
        '',
        '命令:',
        '  login    启动本地回调并打开浏览器完成一次性 OAuth 登录授权',
        '  status   查看本地是否已授权、访问令牌是否已过期',
        '  refresh  手动强制刷新并轮换一次令牌',
        '  tools    测试连接 Undermind MCP 并列出所有可用工具及参数 schema',
        '  logout   吊销并删除本地保存的令牌'
    ].join('\n'));
}

if (require.main === module) {
    main().catch(error => {
        console.error('执行失败：', error.message);
        process.exitCode = 1;
    });
}

module.exports = { parseLoopbackCallback, main };
