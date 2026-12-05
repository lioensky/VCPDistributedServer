#!/usr/bin/env node
/**
 * GPTImageGen - GPT Image 2 / 2.5 / 2.6 图像生成插件
 *
 * 通过 OpenAI 兼容 API（含本地 NewAPI 等）调用 gpt-image 系列模型进行图像生成与编辑。
 * 零外部依赖，仅使用 Node.js 原生模块。
 *
 * 通信协议：stdio JSON（VCP 插件标准协议）
 * 流程：stdin 接收 JSON 参数 → 解析命令 → 调用 API（含多通道 400 参数降级防御）→ 魔数识别保存图像到本地 → stdout 输出 JSON 结果
 *
 * @author 小飒 (Xiaosa) & infinite-vector & Kerr & 叶
 * @version 1.2.1
 */

import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { URL, fileURLToPath, pathToFileURL } from 'url';

// ============================================================
// 模型与参数常量
// ============================================================

export const DEFAULT_GPT_IMAGE_MODEL = 'gpt-image-2.6-sunburst';

export const MODEL_ALIASES = Object.freeze({
    '2.6-sunburst': 'gpt-image-2.6-sunburst',
    'sunburst': 'gpt-image-2.6-sunburst',
    '2.6-flare': 'gpt-image-2.6-flare',
    'flare': 'gpt-image-2.6-flare',
    '2.5-sunburst': 'gpt-image-2.5-sunburst',
    '2.5-flare': 'gpt-image-2.5-flare'
});

export const SUPPORTED_MODELS_INFO = Object.freeze({
    'gpt-image-2.6-sunburst': '默认模型，2.6 旗舰高细节/一致修图',
    'gpt-image-2.6-flare': '2.6 极速小模型',
    'gpt-image-2.5-sunburst': '2.5 底座备选'
});

export const VALID_QUALITIES = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'auto']);
export const VALID_BACKGROUNDS = Object.freeze(['transparent', 'opaque', 'auto']);
export const VALID_COMPLEXITIES = Object.freeze(['low', 'medium', 'high']);
export const VALID_OUTPUT_FORMATS = Object.freeze(['png', 'jpeg', 'webp', 'svg', 'gif']);
export const RASTER_OUTPUT_FORMATS = Object.freeze(['png', 'jpeg', 'webp']);
export const NON_SILENT_DOWNGRADE_FORMATS = Object.freeze(['svg', 'gif']);
export const VALID_RESPONSE_FORMATS = Object.freeze(['b64_json', 'url']);
export const VISION_SAFE_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const EXPLICIT_GENERATE_COMMANDS = new Set([
    'generate', 'gptgenerateimage', 'generate_image', 'generateimage',
    'text2image', 't2i', 'txt2img', 'text_to_image', 'create', 'draw',
    '文生图', '生图', '画图', '生成图片'
]);

const EXPLICIT_EDIT_COMMANDS = new Set([
    'edit', 'gpteditimage', 'edit_image', 'editimage',
    'compose', 'compose_image', 'image2image', 'i2i', 'img2img', 'image_to_image',
    'inpaint', 'remix', '修图', '改图', '图生图', '垫图', '编辑图片', '多图合成'
]);

export const MAX_IMAGE_SIZE = 4 * 1024 * 1024; // 4MB — OpenAI /v1/images/edits 单图大小限制
export const MAX_PARAM_FALLBACK_ATTEMPTS = 3;

const MIME_BY_EXT = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml'
});

// ============================================================
// 环境变量与路径规范化
// ============================================================

function firstNonEmpty(...values) {
    for (const value of values) {
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed.length > 0) return trimmed;
        }
    }
    return '';
}

function parseIntWithDefault(rawValue, fallback, min = 0) {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
        return fallback;
    }
    const parsed = parseInt(String(rawValue).trim(), 10);
    if (!Number.isFinite(parsed) || parsed < min) return fallback;
    return parsed;
}

/**
 * 规范化 Base URL：去掉尾部斜杠，并去除末尾的 /v1（以及误填的端点后缀），
 * 以便统一拼接 /v1/images/generations、/v1/images/edits、/v1/chat/completions。
 * 若显式保留了 /v1/images，则在 URL 构造阶段按该路径族处理。
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
    let cleaned = firstNonEmpty(rawUrl, 'https://api.openai.com').replace(/\/+$/, '');
    cleaned = cleaned.replace(/\/v1\/(?:chat\/completions|images\/generations|images\/edits)$/i, '');
    if (/\/v1$/i.test(cleaned)) {
        cleaned = cleaned.replace(/\/v1$/i, '');
    }
    return cleaned.replace(/\/+$/, '');
}

/**
 * 从环境变量解析运行时配置。
 * 凭证优先级：插件非空 OPENAI_API_KEY / OPENAI_BASE_URL > 根目录注入 API_Key(API_KEY) / API_URL > 兜底默认。
 *
 * @param {NodeJS.ProcessEnv|Record<string, string|undefined>} [env=process.env]
 */
export function resolveRuntimeConfig(env = process.env) {
    const apiKey = firstNonEmpty(env.OPENAI_API_KEY, env.API_Key, env.API_KEY);
    const rawBaseUrl = firstNonEmpty(env.OPENAI_BASE_URL, env.API_URL, env.API_Url, 'https://api.openai.com');
    const baseUrl = normalizeBaseUrl(rawBaseUrl);

    const defaultModel = resolveModelName(
        firstNonEmpty(env.GPT_IMAGE_MODEL, DEFAULT_GPT_IMAGE_MODEL),
        DEFAULT_GPT_IMAGE_MODEL
    );

    return {
        apiKey,
        rawBaseUrl: rawBaseUrl.replace(/\/+$/, ''),
        baseUrl,
        defaultModel,
        defaultSize: firstNonEmpty(env.DEFAULT_SIZE, '1024x1024'),
        defaultQuality: firstNonEmpty(env.DEFAULT_QUALITY, 'auto').toLowerCase(),
        defaultResponseFormat: firstNonEmpty(env.DEFAULT_RESPONSE_FORMAT, 'b64_json').toLowerCase(),
        defaultBackground: firstNonEmpty(env.DEFAULT_BACKGROUND, 'auto').toLowerCase(),
        defaultComplexity: firstNonEmpty(env.DEFAULT_COMPLEXITY),
        defaultOutputFormat: firstNonEmpty(env.DEFAULT_OUTPUT_FORMAT),
        defaultOutputCompression: firstNonEmpty(env.DEFAULT_OUTPUT_COMPRESSION),
        debug: String(env.DebugMode || '').trim().toLowerCase() === 'true',
        useChatCompletionsMode: String(env.USE_CHAT_COMPLETIONS_MODE || '').trim().toLowerCase() === 'true',
        maxRetries: parseIntWithDefault(env.MAX_RETRIES, 2, 0),
        retryBaseDelayMs: parseIntWithDefault(env.RETRY_BASE_DELAY_MS, 2000, 100),
        projectBasePath: firstNonEmpty(env.PROJECT_BASE_PATH, process.cwd()),
        serverPort: firstNonEmpty(env.SERVER_PORT, '5000'),
        imageServerKey: firstNonEmpty(env.IMAGESERVER_IMAGE_KEY),
        varHttpUrl: firstNonEmpty(env.VarHttpUrl, 'http://localhost').replace(/\/+$/, '')
    };
}

/**
 * 归一化模型名称：支持常用简写映射，对其余任意自定义模型名一律原样透传。
 *
 * @param {string} [rawModel]
 * @param {string} [defaultModel=DEFAULT_GPT_IMAGE_MODEL]
 * @returns {string}
 */
export function resolveModelName(rawModel, defaultModel = DEFAULT_GPT_IMAGE_MODEL) {
    const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
    if (!trimmed) return defaultModel;
    const aliasKey = trimmed.toLowerCase();
    return MODEL_ALIASES[aliasKey] || trimmed;
}

export function buildImageGenerationUrls(baseUrlOrRaw = resolveRuntimeConfig().rawBaseUrl) {
    const cleaned = firstNonEmpty(baseUrlOrRaw, 'https://api.openai.com').replace(/\/+$/, '');
    const urls = [];

    if (/\/v1\/images$/i.test(cleaned)) {
        urls.push(`${cleaned}/generations`);
        urls.push(cleaned);
        return [...new Set(urls)];
    }

    const root = normalizeBaseUrl(cleaned);
    urls.push(`${root}/v1/images/generations`);
    urls.push(`${root}/v1/images`);
    return [...new Set(urls)];
}

export function buildImageEditUrl(baseUrlOrRaw = resolveRuntimeConfig().rawBaseUrl) {
    const cleaned = firstNonEmpty(baseUrlOrRaw, 'https://api.openai.com').replace(/\/+$/, '');
    if (/\/v1\/images$/i.test(cleaned)) {
        return `${cleaned}/edits`;
    }
    const root = normalizeBaseUrl(cleaned);
    return `${root}/v1/images/edits`;
}

export function buildChatCompletionsUrl(baseUrlOrRaw = resolveRuntimeConfig().rawBaseUrl) {
    const root = normalizeBaseUrl(baseUrlOrRaw);
    return `${root}/v1/chat/completions`;
}

// ============================================================
// 工具与参数校验函数
// ============================================================

function outputAndExit(result) {
    const code = result && result.status === 'success' ? 0 : 1;
    const payload = JSON.stringify(result);

    process.exitCode = code;
    process.stdout.write(payload, () => {
        // 清理空闲 HTTP keep-alive socket，让事件循环在 stdout 排空后快速自然退出
        try { http.globalAgent.destroy(); } catch {}
        try { https.globalAgent.destroy(); } catch {}
        // Windows Node 24 + libuv 管道模式禁止在 write/end 回调内立即 process.exit()，
        // 否则大包输出（尤其 showbase64=true）易撞上未排空的 async handle 触发 UV_HANDLE_CLOSING (0xC0000409)。
        // 让事件循环自然退出，并以 unref 定时器兜底防挂死。
        setTimeout(() => process.exit(code), 1500).unref();
    });
}

function debugLog(config, ...args) {
    const isDebug = typeof config === 'object' && config !== null && 'debug' in config
        ? config.debug
        : String(process.env.DebugMode || '').trim().toLowerCase() === 'true';
    const messageArgs = typeof config === 'object' && config !== null && 'debug' in config
        ? args
        : [config, ...args];
    if (isDebug) {
        console.error('[GPTImageGen DEBUG]', ...messageArgs);
    }
}

/**
 * 规范化尺寸参数：
 * - 支持 "auto"（忽略大小写）
 * - 支持纯数字简写（如 "1024" → "1024x1024"）
 * - 支持 WIDTHxHEIGHT（忽略 X 大小写）
 *
 * @param {string|number} rawSize
 * @returns {string}
 */
export function normalizeSize(rawSize) {
    const s = String(rawSize ?? '').trim();
    if (!s) return '1024x1024';
    if (s.toLowerCase() === 'auto') return 'auto';
    if (/^\d+$/.test(s)) return `${s}x${s}`;
    const match = s.match(/^(\d+)\s*[xX×]\s*(\d+)$/);
    if (match) return `${match[1]}x${match[2]}`;
    return s;
}

/**
 * 验证尺寸参数：支持 "auto" 或 WIDTHxHEIGHT（最短边 ≥ 256，最长边 ≤ 3840）
 *
 * @param {string} size
 * @returns {boolean}
 */
export function isValidSize(size) {
    if (typeof size !== 'string') return false;
    const trimmed = size.trim();
    if (trimmed.toLowerCase() === 'auto') return true;
    const match = trimmed.match(/^(\d+)x(\d+)$/i);
    if (!match) return false;
    const width = parseInt(match[1], 10);
    const height = parseInt(match[2], 10);
    return width >= 256 && height >= 256 && Math.max(width, height) <= 3840;
}

export function normalizeQuality(rawQuality) {
    return String(rawQuality ?? 'auto').trim().toLowerCase();
}

export function isValidQuality(quality) {
    return VALID_QUALITIES.includes(normalizeQuality(quality));
}

export function normalizeBackground(rawBackground) {
    return String(rawBackground ?? 'auto').trim().toLowerCase();
}

export function isValidBackground(background) {
    return VALID_BACKGROUNDS.includes(normalizeBackground(background));
}

export function normalizeComplexity(rawComplexity) {
    return String(rawComplexity ?? '').trim().toLowerCase();
}

export function isValidComplexity(complexity) {
    return VALID_COMPLEXITIES.includes(normalizeComplexity(complexity));
}

export function normalizeOutputFormat(rawFormat) {
    const normalized = String(rawFormat ?? '').trim().toLowerCase();
    if (normalized === 'jpg') return 'jpeg';
    return normalized;
}

export function isValidOutputFormat(format) {
    return VALID_OUTPUT_FORMATS.includes(normalizeOutputFormat(format));
}

function normalizeExtensionToken(token) {
    if (!token || typeof token !== 'string') return '';
    const t = token.trim().toLowerCase();
    if (t === 'jpeg' || t === 'jpg' || t.includes('jpeg') || t.includes('jpg')) return 'jpg';
    if (t === 'webp' || t.includes('webp')) return 'webp';
    if (t === 'gif' || t.includes('gif')) return 'gif';
    if (t === 'svg' || t === 'svg+xml' || t.includes('svg')) return 'svg';
    if (t === 'png' || t.includes('png')) return 'png';
    return '';
}

export function getMimeTypeForExtension(ext) {
    const normalized = normalizeExtensionToken(ext) || 'png';
    return MIME_BY_EXT[normalized] || 'image/png';
}

/**
 * 通过二进制文件头魔数探测图像真实格式。
 * 优先级：PNG > JPEG > WebP (RIFF....WEBP) > GIF (GIF8) > SVG (<svg / <?xml...<svg)
 *
 * @param {Buffer} buffer
 * @returns {{ ext: string, mime: string }|null}
 */
export function detectImageFormatFromBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;

    // PNG: 89 50 4E 47 0D 0A 1A 0A (前4字节已具备唯一魔数特征)
    if (buffer.length >= 4 &&
        buffer[0] === 0x89 && buffer[1] === 0x50 &&
        buffer[2] === 0x4E && buffer[3] === 0x47) {
        return { ext: 'png', mime: 'image/png' };
    }

    // JPEG: FF D8 FF
    if (buffer.length >= 3 &&
        buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
        return { ext: 'jpg', mime: 'image/jpeg' };
    }

    // WebP: RIFF....WEBP
    if (buffer.length >= 12 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP') {
        return { ext: 'webp', mime: 'image/webp' };
    }

    // GIF: GIF87a / GIF89a
    if (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'GIF8') {
        return { ext: 'gif', mime: 'image/gif' };
    }

    // SVG: 文本 XML / <svg
    const headText = buffer.subarray(0, Math.min(buffer.length, 1024))
        .toString('utf8')
        .replace(/^\uFEFF/, '')
        .trimStart()
        .toLowerCase();

    if (headText.startsWith('<svg') ||
        ((headText.startsWith('<?xml') || headText.startsWith('<!doctype svg') || headText.startsWith('<!--')) &&
            headText.includes('<svg'))) {
        return { ext: 'svg', mime: 'image/svg+xml' };
    }

    return null;
}

/**
 * 根据 Content-Type、URL/路径或输出格式提示推断图片扩展名
 *
 * @param {string} [contentType]
 * @param {string} [urlOrPath]
 * @param {string} [outputFormat]
 * @returns {string}
 */
export function inferImageExtension(contentType = '', urlOrPath = '', outputFormat = '') {
    const byOutput = normalizeExtensionToken(outputFormat);
    if (byOutput) return byOutput;

    const byContentType = normalizeExtensionToken(contentType);
    if (byContentType) return byContentType;

    if (urlOrPath) {
        if (/\.jpe?g(?:[?#].*)?$/i.test(urlOrPath) || /\.jpe?g\b/i.test(urlOrPath)) return 'jpg';
        if (/\.webp(?:[?#].*)?$/i.test(urlOrPath) || /\.webp\b/i.test(urlOrPath)) return 'webp';
        if (/\.gif(?:[?#].*)?$/i.test(urlOrPath) || /\.gif\b/i.test(urlOrPath)) return 'gif';
        if (/\.svg(?:[?#].*)?$/i.test(urlOrPath) || /\.svg\b/i.test(urlOrPath)) return 'svg';
        if (/\.png(?:[?#].*)?$/i.test(urlOrPath) || /\.png\b/i.test(urlOrPath)) return 'png';
    }

    return 'png';
}

/**
 * 综合探测图片格式与 MIME：魔数优先，其次 api/item output_format、Content-Type、URL，最后兜底 PNG。
 *
 * @param {Buffer|null} buffer
 * @param {object} [hints]
 * @param {string} [hints.outputFormat]
 * @param {string} [hints.contentType]
 * @param {string} [hints.urlOrPath]
 * @returns {{ ext: string, mime: string, detectedBy: string }}
 */
export function detectImageFormat(buffer, hints = {}) {
    const magic = detectImageFormatFromBuffer(buffer);
    if (magic) {
        return { ...magic, detectedBy: 'magic' };
    }

    const byOutput = normalizeExtensionToken(hints.outputFormat);
    if (byOutput) {
        return { ext: byOutput, mime: getMimeTypeForExtension(byOutput), detectedBy: 'output_format' };
    }

    const byCt = normalizeExtensionToken(hints.contentType);
    if (byCt) {
        return { ext: byCt, mime: getMimeTypeForExtension(byCt), detectedBy: 'content_type' };
    }

    const byPath = inferImageExtension('', hints.urlOrPath || '');
    if (hints.urlOrPath && byPath) {
        return { ext: byPath, mime: getMimeTypeForExtension(byPath), detectedBy: 'url_or_path' };
    }

    return { ext: 'png', mime: 'image/png', detectedBy: 'fallback' };
}

function firstNonNull(...values) {
    for (const value of values) {
        if (value === undefined || value === null) continue;
        if (typeof value === 'string' && value.trim() === '') continue;
        return value;
    }
    return undefined;
}

function toOptionalString(...values) {
    const value = firstNonNull(...values);
    if (value === undefined) return '';
    return String(value).trim();
}

function parseBooleanFlag(...values) {
    const raw = firstNonNull(...values);
    if (raw === undefined) return false;
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') return raw !== 0;
    const lowered = String(raw).trim().toLowerCase();
    return lowered === 'true' || lowered === '1' || lowered === 'yes';
}

/**
 * 原生 FC (vcptools) / VCP 文本双协议入参归一化：
 * 兼容嵌套 arguments / args / params / parameters 对象（或 JSON 字符串），
 * 外层显式非 null/undefined 字段优先，内层字段填补空缺。
 *
 * @param {object} rawArgs
 * @returns {object}
 */
export function normalizeInputArgs(rawArgs) {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        throw new Error('GPTImageGen: 输入参数必须是有效的 JSON 对象');
    }

    let merged = { ...rawArgs };
    for (const nestedKey of ['arguments', 'args', 'params', 'parameters']) {
        let nested = merged[nestedKey];
        if (typeof nested === 'string' && nested.trim().startsWith('{')) {
            try {
                nested = JSON.parse(nested);
            } catch {
                nested = null;
            }
        }
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
            const base = { ...nested };
            for (const [k, v] of Object.entries(merged)) {
                if (k === nestedKey) continue;
                if (v !== undefined && v !== null) {
                    base[k] = v;
                } else if (!(k in base)) {
                    base[k] = v;
                }
            }
            merged = base;
        }
    }
    return merged;
}

/**
 * 解析并校验插件输入参数（纯函数，便于单测复用）。
 *
 * @param {object} rawArgs - stdin JSON 参数对象
 * @param {object} [config] - resolveRuntimeConfig 返回的配置
 * @returns {object} 标准化后的参数对象
 */
export function parsePluginArgs(rawArgs, config = resolveRuntimeConfig()) {
    const args = normalizeInputArgs(rawArgs);

    const showBase64 = parseBooleanFlag(
        args.showbase64,
        args.showBase64,
        args.show_base64,
        args.return_base64,
        args.returnBase64
    );

    const rawCommand = toOptionalString(args.command, args.Command, args.cmd, args.action, args.Action);
    const cmdLower = rawCommand.toLowerCase();
    const detectedImages = collectImageInputs(args);

    let isEditMode;
    if (EXPLICIT_EDIT_COMMANDS.has(cmdLower)) {
        isEditMode = true;
    } else if (EXPLICIT_GENERATE_COMMANDS.has(cmdLower)) {
        isEditMode = false;
    } else {
        // 省略 command 或传入未枚举动作词时，若携带参考图则自动识别为图生图模式
        isEditMode = detectedImages.length > 0;
    }

    const prompt = toOptionalString(args.prompt, args.Prompt, args.text, args.description);
    if (!prompt) {
        throw new Error('GPTImageGen: 缺少 prompt 参数。请提供图像描述文本。');
    }

    const model = resolveModelName(toOptionalString(args.model, args.Model), config.defaultModel);

    const rawSize = firstNonNull(
        args.size, args.Size, args.resolution, args.Resolution, args.image_size, args.imageSize, config.defaultSize
    );
    const size = normalizeSize(rawSize);
    if (!isValidSize(size)) {
        throw new Error(
            `GPTImageGen: 无效的 size 参数 "${rawSize}"。支持 "auto" 或 WIDTHxHEIGHT（最短边 ≥ 256，最长边 ≤ 3840）。常用尺寸: auto, 1024x1024, 1536x1024, 1024x1536, 2048x2048, 3840x2160`
        );
    }

    const rawQuality = firstNonNull(args.quality, args.Quality, config.defaultQuality);
    const quality = normalizeQuality(rawQuality);
    if (!isValidQuality(quality)) {
        throw new Error(
            `GPTImageGen: 无效的 quality 参数 "${rawQuality}"。支持的值: ${VALID_QUALITIES.join(', ')}`
        );
    }

    const explicitBackgroundRaw = firstNonNull(args.background, args.Background);
    const hasExplicitBackground = explicitBackgroundRaw !== undefined;
    const background = normalizeBackground(hasExplicitBackground ? explicitBackgroundRaw : config.defaultBackground);
    if (!isValidBackground(background)) {
        throw new Error(
            `GPTImageGen: 无效的 background 参数 "${background}"。支持的值: ${VALID_BACKGROUNDS.join(', ')}`
        );
    }

    const explicitNRaw = firstNonNull(args.n, args.count, args.num_images, args.numImages);
    const hasExplicitN = explicitNRaw !== undefined;
    let n = 1;
    if (hasExplicitN) {
        const parsedN = parseInt(String(explicitNRaw).trim(), 10);
        if (!Number.isFinite(parsedN) || parsedN < 1) {
            throw new Error(`GPTImageGen: 无效的 n 参数 "${explicitNRaw}"。支持范围: 1-10`);
        }
        n = Math.min(parsedN, 10);
    }

    const rawResponseFormat = toOptionalString(
        args.response_format, args.responseFormat, config.defaultResponseFormat, 'b64_json'
    ).toLowerCase();
    if (!VALID_RESPONSE_FORMATS.includes(rawResponseFormat)) {
        throw new Error(
            `GPTImageGen: 无效的 response_format 参数 "${rawResponseFormat}"。支持的值: ${VALID_RESPONSE_FORMATS.join(', ')}`
        );
    }

    // 以下扩展参数：仅当调用方明确传入非空非 null 值或显式配置非空时才附带，默认请求绝不主动塞入
    const rawComplexity = toOptionalString(args.complexity, args.Complexity, config.defaultComplexity);
    let complexity;
    if (rawComplexity) {
        complexity = normalizeComplexity(rawComplexity);
        if (!isValidComplexity(complexity)) {
            throw new Error(
                `GPTImageGen: 无效的 complexity 参数 "${rawComplexity}"。支持的值: ${VALID_COMPLEXITIES.join(', ')}`
            );
        }
    }

    const rawOutputFormat = toOptionalString(
        args.output_format, args.outputFormat, args.format, config.defaultOutputFormat
    );
    let output_format;
    if (rawOutputFormat) {
        output_format = normalizeOutputFormat(rawOutputFormat);
        if (!isValidOutputFormat(output_format)) {
            throw new Error(
                `GPTImageGen: 无效的 output_format 参数 "${rawOutputFormat}"。支持的值: ${VALID_OUTPUT_FORMATS.join(', ')}`
            );
        }
    }

    const rawCompression = firstNonNull(
        args.output_compression,
        args.outputCompression,
        args.compression,
        config.defaultOutputCompression !== '' ? config.defaultOutputCompression : undefined
    );
    let output_compression;
    if (rawCompression !== undefined) {
        const parsedComp = parseInt(String(rawCompression).trim(), 10);
        if (!Number.isFinite(parsedComp) || parsedComp < 0 || parsedComp > 100) {
            throw new Error(
                `GPTImageGen: 无效的 output_compression 参数 "${rawCompression}"。支持范围: 0-100（整数）`
            );
        }
        output_compression = parsedComp;
    }

    const rawFrameCount = firstNonNull(args.frame_count, args.frameCount);
    let frame_count;
    if (rawFrameCount !== undefined) {
        const parsedFc = parseInt(String(rawFrameCount).trim(), 10);
        if (!Number.isFinite(parsedFc) || parsedFc < 2 || parsedFc > 16) {
            throw new Error(
                `GPTImageGen: 无效的 frame_count 参数 "${rawFrameCount}"。支持范围: 2-16（仅随 gif 发送）`
            );
        }
        frame_count = parsedFc;
    }

    const rawFrameDuration = firstNonNull(args.frame_duration_ms, args.frameDurationMs);
    let frame_duration_ms;
    if (rawFrameDuration !== undefined) {
        const parsedFd = parseInt(String(rawFrameDuration).trim(), 10);
        if (!Number.isFinite(parsedFd) || parsedFd < 20) {
            throw new Error(
                `GPTImageGen: 无效的 frame_duration_ms 参数 "${rawFrameDuration}"。必须为 ≥ 20 的整数（仅随 gif 发送）`
            );
        }
        frame_duration_ms = parsedFd;
    }

    return {
        command: isEditMode ? 'GPTEditImage' : 'GPTGenerateImage',
        isEditMode,
        prompt,
        model,
        size,
        quality,
        background,
        n,
        response_format: rawResponseFormat,
        complexity,
        output_format,
        output_compression,
        frame_count,
        frame_duration_ms,
        showBase64,
        hasExplicitBackground,
        hasExplicitN
    };
}

// ============================================================
// HTTP 请求封装
// ============================================================

function tryExtractCompleteJson(text) {
    if (!text || typeof text !== 'string') return null;

    const trimmed = text.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;

    try {
        return JSON.parse(trimmed);
    } catch {
        // 继续尝试从前缀中提取完整 JSON
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    const opening = trimmed[0];
    const closing = opening === '{' ? '}' : ']';

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];

        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }

        if (ch === '"') {
            inString = true;
            continue;
        }

        if (ch === opening) depth++;
        if (ch === closing) {
            depth--;
            if (depth === 0) {
                const candidate = trimmed.slice(0, i + 1);
                try {
                    return JSON.parse(candidate);
                } catch {
                    return null;
                }
            }
        }
    }

    return null;
}

function httpRequest(url, options = {}, body = null, config = resolveRuntimeConfig()) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const transport = parsedUrl.protocol === 'https:' ? https : http;

        const reqOptions = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: options.method || 'GET',
            headers: options.headers || {},
            timeout: options.timeout || 300000
        };

        debugLog(config, `HTTP ${reqOptions.method} ${url}`);

        let settled = false;
        const settle = (fn, value) => {
            if (settled) return;
            settled = true;
            fn(value);
        };

        const req = transport.request(reqOptions, (res) => {
            const chunks = [];
            let chunkCount = 0;

            const finalize = () => {
                const responseBody = Buffer.concat(chunks).toString('utf-8');
                settle(resolve, {
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: responseBody
                });
            };

            res.on('data', (chunk) => {
                if (settled) return;

                chunks.push(chunk);
                chunkCount++;

                // 对 200 + JSON 响应尝试提前提取完整 JSON，避免兼容渠道迟迟不结束连接
                // 仅当新块含闭合括号时才拼接扫描，避免大 base64 分块 O(N^2) 拼接损耗
                const contentType = String(res.headers['content-type'] || '').toLowerCase();
                const shouldTryEarlyJson =
                    res.statusCode === 200 &&
                    (contentType.includes('application/json') || contentType.includes('text/json') || contentType === '') &&
                    (chunk.includes(0x7d) || chunk.includes(0x5d));

                if (shouldTryEarlyJson) {
                    const partialBody = Buffer.concat(chunks).toString('utf-8');
                    const parsed = tryExtractCompleteJson(partialBody);

                    if (parsed) {
                        debugLog(config, `HTTP early JSON extraction succeeded after ${chunkCount} chunk(s), destroying response stream early.`);
                        settled = true;
                        res.destroy();
                        req.destroy();
                        resolve({
                            statusCode: res.statusCode,
                            headers: res.headers,
                            body: JSON.stringify(parsed)
                        });
                    }
                }
            });

            res.on('end', () => {
                if (settled) return;
                finalize();
            });

            res.on('error', (err) => {
                if (settled) return;
                settle(reject, new Error(`HTTP response failed: ${err.message}`));
            });
        });

        req.on('error', (err) => {
            if (settled) return;
            settle(reject, new Error(`HTTP request failed: ${err.message}`));
        });

        req.on('timeout', () => {
            if (settled) return;
            req.destroy();
            settle(reject, new Error('HTTP request timed out'));
        });

        if (body) {
            req.write(body);
        }

        req.end();
    });
}

async function httpRequestWithRetry(url, options = {}, body = null, config = resolveRuntimeConfig()) {
    const maxRetries = Number.isFinite(config.maxRetries) ? config.maxRetries : 2;
    const baseDelay = Number.isFinite(config.retryBaseDelayMs) ? config.retryBaseDelayMs : 2000;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const response = await httpRequest(url, options, body, config);

        if ((response.statusCode === 429 || response.statusCode === 503) && attempt < maxRetries) {
            const delay = baseDelay * Math.pow(3, attempt);
            debugLog(config, `Received ${response.statusCode}, retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`);
            await new Promise(r => setTimeout(r, delay));
            continue;
        }

        return response;
    }
    return httpRequest(url, options, body, config);
}

function downloadImage(url) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const transport = parsedUrl.protocol === 'https:' ? https : http;

        const reqOptions = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'GET',
            timeout: 60000
        };

        const req = transport.request(reqOptions, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                downloadImage(res.headers.location).then(resolve).catch(reject);
                return;
            }

            if (res.statusCode !== 200) {
                reject(new Error(`Failed to download image: HTTP ${res.statusCode}`));
                return;
            }

            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({
                data: Buffer.concat(chunks),
                contentType: res.headers['content-type'] || ''
            }));
        });

        req.on('error', (err) => reject(new Error(`Image download failed: ${err.message}`)));
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Image download timed out'));
        });
        req.end();
    });
}

// ============================================================
// 图片输入处理
// ============================================================

function extractImageSourceString(item) {
    if (!item) return '';
    if (typeof item === 'string') return item.trim();
    if (typeof item === 'object' && !Array.isArray(item)) {
        if (typeof item.url === 'string') return item.url.trim();
        if (typeof item.image_url === 'string') return item.image_url.trim();
        if (item.image_url && typeof item.image_url === 'object' && typeof item.image_url.url === 'string') {
            return item.image_url.url.trim();
        }
        if (typeof item.path === 'string') return item.path.trim();
        if (typeof item.file_path === 'string') return item.file_path.trim();
        if (typeof item.base64 === 'string') return item.base64.trim();
        if (typeof item.data === 'string') return item.data.trim();
    }
    return '';
}

function parseImageArrayInput(value) {
    if (value === undefined || value === null) return [];
    if (Array.isArray(value)) return value.filter((item) => item !== undefined && item !== null);
    if (typeof value !== 'string') return [value];

    const trimmed = value.trim();
    if (!trimmed) return [];

    if (trimmed.startsWith('[')) {
        // 先按标准 JSON 解析，避免把已正确转义的 Windows 路径反斜杠二次加倍
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed.filter((item) => item !== undefined && item !== null);
        } catch {
            try {
                const sanitized = trimmed.replace(/\\/g, '\\\\');
                const parsed = JSON.parse(sanitized);
                if (Array.isArray(parsed)) return parsed.filter((item) => item !== undefined && item !== null);
            } catch {
                // Keep as a single image string if JSON parsing fails.
            }
        }
    }

    return [trimmed];
}

const IMAGE_INPUT_KEYS = [
    'image', 'Image', 'images', 'Images',
    'image_url', 'imageUrl', 'image_urls', 'imageUrls',
    'source_image', 'sourceImage', 'source_images', 'sourceImages',
    'input_image', 'inputImage', 'input_images', 'inputImages',
    'reference_image', 'referenceImage', 'reference_images', 'referenceImages',
    'image_base64', 'imageBase64', 'image_base64s'
];

export function collectImageInputs(rawArgs) {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return [];
    const args = normalizeInputArgs(rawArgs);
    const images = [];
    const seen = new Set();

    const pushImage = (value) => {
        for (const item of parseImageArrayInput(value)) {
            const str = extractImageSourceString(item);
            if (str && !seen.has(str)) {
                seen.add(str);
                images.push(str);
            }
        }
    };

    for (const key of IMAGE_INPUT_KEYS) {
        if (args[key] !== undefined && args[key] !== null) {
            pushImage(args[key]);
        }
    }

    const indexedKeys = Object.keys(args)
        .map((key) => {
            const match = key.match(/^image(?:_url)?_?(\d+)$/i) || key.match(/^image_base64_?(\d+)$/i);
            return match ? { key, index: parseInt(match[1], 10) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.index - b.index || a.key.localeCompare(b.key));

    for (const { key } of indexedKeys) {
        pushImage(args[key]);
    }

    return images;
}

function resolveFileUriToPath(input) {
    try {
        return fileURLToPath(input);
    } catch {
        // 兼容非标准 file:///C:\foo\bar.png 或含未转义字符的写法
        let stripped = input.replace(/^file:\/+/i, '');
        if (process.platform !== 'win32' && !stripped.startsWith('/')) {
            stripped = '/' + stripped;
        }
        try {
            stripped = decodeURIComponent(stripped);
        } catch {
            // 保留原始字符（如含裸 %）
        }
        return stripped;
    }
}

/**
 * 若输入 URL 指向本机 VCP 图床（/pw=.../images/... 或 /images/...），
 * 优先解析为本地磁盘路径直读，避免环回下载失败，并严格校验防路径穿越。
 *
 * @param {string} inputUrl
 * @param {object} [config]
 * @returns {string|null}
 */
export function tryResolveLocalImageUrl(inputUrl, config = resolveRuntimeConfig()) {
    if (!inputUrl || !config.projectBasePath) return null;
    let parsed;
    try {
        parsed = new URL(inputUrl);
    } catch {
        return null;
    }

    const host = parsed.hostname.toLowerCase();
    let configHost = '';
    try {
        configHost = new URL(config.varHttpUrl).hostname.toLowerCase();
    } catch {
        configHost = '';
    }
    const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || (configHost && host === configHost);
    if (!isLocalHost) return null;

    const urlPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (config.serverPort && String(urlPort) !== String(config.serverPort)) {
        return null;
    }

    const match = parsed.pathname.match(/^(?:\/pw=[^/]+)?\/images\/(.+)$/i);
    if (!match) return null;

    let relPath = match[1];
    try {
        relPath = decodeURIComponent(relPath);
    } catch {
        return null;
    }

    const imageRoot = path.resolve(config.projectBasePath, 'image');
    const candidate = path.resolve(imageRoot, relPath);
    if (!candidate.startsWith(imageRoot + path.sep)) {
        return null;
    }

    try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    } catch {
        return null;
    }
    return null;
}

export async function processImageInput(imageInput, config = resolveRuntimeConfig()) {
    if (!imageInput || typeof imageInput !== 'string') {
        throw new Error('图片输入不能为空');
    }

    const input = imageInput.trim();

    // 已经是 data URI
    if (input.startsWith('data:image/')) {
        debugLog(config, 'Image input: data URI (direct pass-through)');
        const commaIdx = input.indexOf(',');
        if (commaIdx > 0) {
            const base64Part = input.substring(commaIdx + 1);
            const estimatedSize = Math.ceil(base64Part.length * 3 / 4);
            if (estimatedSize > MAX_IMAGE_SIZE) {
                throw new Error(`图片大小约 ${(estimatedSize / 1024 / 1024).toFixed(1)}MB，超过 ${MAX_IMAGE_SIZE / 1024 / 1024}MB 限制。请压缩后重试。`);
            }
        }
        return input;
    }

    // HTTP/HTTPS URL：优先检测是否为本机 VCP 图床路径直读，否则走网络下载
    if (input.startsWith('http://') || input.startsWith('https://')) {
        const localHit = tryResolveLocalImageUrl(input, config);
        if (localHit) {
            debugLog(config, 'Image input: local VCP image server direct read', localHit);
            const buffer = fs.readFileSync(localHit);
            if (buffer.length > MAX_IMAGE_SIZE) {
                throw new Error(`图片文件大小 ${(buffer.length / 1024 / 1024).toFixed(1)}MB，超过 ${MAX_IMAGE_SIZE / 1024 / 1024}MB 限制。请压缩后重试。`);
            }
            const detected = detectImageFormat(buffer, { urlOrPath: localHit });
            return `data:${detected.mime};base64,${buffer.toString('base64')}`;
        }

        debugLog(config, 'Image input: URL, downloading...', input.substring(0, 100));
        const { data: buffer, contentType } = await downloadImage(input);
        if (buffer.length > MAX_IMAGE_SIZE) {
            throw new Error(`下载的图片大小 ${(buffer.length / 1024 / 1024).toFixed(1)}MB，超过 ${MAX_IMAGE_SIZE / 1024 / 1024}MB 限制。请使用更小的图片或压缩后重试。`);
        }
        const detected = detectImageFormat(buffer, { contentType, urlOrPath: input });
        return `data:${detected.mime};base64,${buffer.toString('base64')}`;
    }

    // 本地文件路径（兼容 file:/// 编码的中文/空格路径）
    let filePath = input;
    if (/^file:\/\//i.test(input)) {
        filePath = resolveFileUriToPath(input);
    }

    if (!path.isAbsolute(filePath)) {
        filePath = path.join(config.projectBasePath, filePath);
    }

    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
        throw new Error(`图片文件不存在: ${filePath}`);
    }

    debugLog(config, 'Image input: local file', resolved);
    const buffer = fs.readFileSync(resolved);
    if (buffer.length > MAX_IMAGE_SIZE) {
        throw new Error(`图片文件大小 ${(buffer.length / 1024 / 1024).toFixed(1)}MB，超过 ${MAX_IMAGE_SIZE / 1024 / 1024}MB 限制。请压缩后重试。`);
    }
    const detected = detectImageFormat(buffer, { urlOrPath: resolved });
    return `data:${detected.mime};base64,${buffer.toString('base64')}`;
}

// ============================================================
// 核心 API 请求构造与多通道 400 防御
// ============================================================

export function buildGenerateRequestBody(params) {
    const body = {
        model: params.model,
        prompt: params.prompt,
        n: params.n,
        size: params.size,
        quality: params.quality,
        response_format: params.response_format
    };

    if (params.background !== undefined) {
        body.background = params.background;
    }

    // 以下扩展参数仅在明确提供时才附带，默认绝不塞入
    if (params.complexity) {
        body.complexity = params.complexity;
    }

    if (params.output_format) {
        body.output_format = params.output_format;
        if (params.output_compression !== undefined && (params.output_format === 'jpeg' || params.output_format === 'webp')) {
            body.output_compression = params.output_compression;
        }
        if (params.output_format === 'gif') {
            if (params.frame_count !== undefined) body.frame_count = params.frame_count;
            if (params.frame_duration_ms !== undefined) body.frame_duration_ms = params.frame_duration_ms;
        }
    }

    return body;
}

export function buildEditFormFieldsSpec(params) {
    const fields = [
        { name: 'model', value: params.model },
        { name: 'prompt', value: params.prompt },
        { name: 'size', value: params.size },
        { name: 'quality', value: params.quality },
        { name: 'response_format', value: params.response_format }
    ];

    // 仅在显式提供或非默认 'auto' 时附带，以免破坏不认识这些字段的旧渠道
    if (params.background && (params.hasExplicitBackground || params.background !== 'auto')) {
        fields.push({ name: 'background', value: params.background });
    }

    if (params.n !== undefined && (params.hasExplicitN || params.n > 1)) {
        fields.push({ name: 'n', value: String(params.n) });
    }

    if (params.complexity) {
        fields.push({ name: 'complexity', value: params.complexity });
    }

    if (params.output_format) {
        fields.push({ name: 'output_format', value: params.output_format });
        if (params.output_compression !== undefined && (params.output_format === 'jpeg' || params.output_format === 'webp')) {
            fields.push({ name: 'output_compression', value: String(params.output_compression) });
        }
        if (params.output_format === 'gif') {
            if (params.frame_count !== undefined) fields.push({ name: 'frame_count', value: String(params.frame_count) });
            if (params.frame_duration_ms !== undefined) fields.push({ name: 'frame_duration_ms', value: String(params.frame_duration_ms) });
        }
    }

    return fields;
}

const KNOWN_TUNABLE_PARAMS = [
    'output_format',
    'output_compression',
    'complexity',
    'frame_count',
    'frame_duration_ms',
    'background',
    'quality',
    'size',
    'n'
];

const NON_PARAMETER_ERROR_CODES = new Set([
    'content_policy_violation',
    'moderation_blocked',
    'model_not_found',
    'invalid_api_key',
    'insufficient_quota',
    'billing_hard_limit_reached'
]);

/**
 * 识别上游 400/422 错误是否属于「不支持的后端参数 / 未知参数」，并抽取受影响字段。
 */
export function classifyBadRequestError(statusCode, responseBody = '') {
    let parsed = null;
    try {
        parsed = JSON.parse(responseBody);
    } catch {
        parsed = null;
    }

    const errorObj = parsed && typeof parsed === 'object' ? (parsed.error || parsed) : {};
    const errorCode = String(errorObj?.code || '').trim().toLowerCase();
    const errorType = String(errorObj?.type || '').trim().toLowerCase();
    const errorParam = String(errorObj?.param || '').trim().toLowerCase();
    const errorDetail = String(errorObj?.message || parsed?.message || responseBody || '').trim();

    if (statusCode !== 400 && statusCode !== 422) {
        return { isUnsupportedParam: false, errorCode, errorType, errorParam, mentionedParams: [], errorDetail };
    }

    if (NON_PARAMETER_ERROR_CODES.has(errorCode)) {
        return { isUnsupportedParam: false, errorCode, errorType, errorParam, mentionedParams: [], errorDetail };
    }

    const mentionedSet = new Set();
    if (errorParam && KNOWN_TUNABLE_PARAMS.includes(errorParam)) {
        mentionedSet.add(errorParam);
    }

    for (const key of KNOWN_TUNABLE_PARAMS) {
        const re = new RegExp(`\\b${key}\\b`, 'i');
        if (re.test(errorDetail)) {
            mentionedSet.add(key);
        }
    }

    if (!mentionedSet.has('quality') && /\b(xhigh|max)\b/i.test(errorDetail)) {
        mentionedSet.add('quality');
    }
    if (!mentionedSet.has('size') && /size\s*['"]?auto['"]?/i.test(errorDetail)) {
        mentionedSet.add('size');
    }

    const codeLooksUnsupported = errorCode === 'unsupported_backend_parameter' ||
        errorCode === 'unknown_parameter' ||
        errorCode === 'unsupported_parameter' ||
        errorCode === 'unsupported_value';

    const messageLooksUnsupported =
        /unsupported_backend_parameter|unknown_parameter|unknown parameter|unsupported parameter|cannot honor|unrecognized request argument|not supported for this model|invalid value.*supported values|extra fields not permitted|unexpected keyword argument/i.test(errorDetail);

    const isUnsupportedParam = codeLooksUnsupported || messageLooksUnsupported;

    return {
        isUnsupportedParam,
        errorCode,
        errorType,
        errorParam,
        mentionedParams: [...mentionedSet],
        errorDetail
    };
}

/**
 * 针对多通道 400 参数不兼容执行单轮安全降级策略：
 * - 若用户明确要求 svg / gif 而被拒绝，严禁静默转 PNG，返回 fatalError；
 * - 否则按受影响字段（或安全剥离优先级）剥离/回退，确保每步有真实变更以防死循环。
 *
 * @param {object} currentParams
 * @param {object} badRequestInfo - classifyBadRequestError 的结果
 * @returns {{ canRetry: boolean, nextParams?: object, changes?: string[], fatalError?: Error }}
 */
export function applyUnsupportedParameterFallback(currentParams, badRequestInfo) {
    if (!badRequestInfo || !badRequestInfo.isUnsupportedParam) {
        return { canRetry: false };
    }

    const mentioned = badRequestInfo.mentionedParams || [];
    const requestedFormat = currentParams.output_format;
    const isNonSilentFormat = NON_SILENT_DOWNGRADE_FORMATS.includes(requestedFormat);

    // 底线防御：矢量 SVG 或动图 GIF 被拒绝时，拒绝静默返回静态 PNG 欺骗调用方
    if (isNonSilentFormat) {
        const formatRejected = mentioned.includes('output_format') ||
            mentioned.includes('frame_count') ||
            mentioned.includes('frame_duration_ms') ||
            new RegExp(`\\b${requestedFormat}\\b`, 'i').test(badRequestInfo.errorDetail || '') ||
            mentioned.length === 0;

        if (formatRejected) {
            return {
                canRetry: false,
                fatalError: new Error(
                    `当前上游通道不支持 output_format="${requestedFormat}"（矢量 SVG / 动图 GIF 需要使用官方 Images API 通道，拒绝静默降级为静态栅格图）。原始错误: ${badRequestInfo.errorDetail}`
                )
            };
        }
    }

    const next = { ...currentParams };
    const changes = [];

    const stripOutputFormat = () => {
        if (next.output_format && RASTER_OUTPUT_FORMATS.includes(next.output_format)) {
            changes.push(`移除 output_format=${next.output_format}`);
            delete next.output_format;
            if (next.output_compression !== undefined) {
                changes.push(`移除 output_compression=${next.output_compression}`);
                delete next.output_compression;
            }
        }
    };

    const stripCompression = () => {
        if (next.output_compression !== undefined) {
            changes.push(`移除 output_compression=${next.output_compression}`);
            delete next.output_compression;
        }
    };

    const stripComplexity = () => {
        if (next.complexity) {
            changes.push(`移除 complexity=${next.complexity}`);
            delete next.complexity;
        }
    };

    const fallbackSize = () => {
        if (next.size === 'auto') {
            changes.push('size: auto → 1024x1024');
            next.size = '1024x1024';
        }
    };

    const fallbackQuality = () => {
        if (next.quality === 'xhigh' || next.quality === 'max') {
            changes.push(`quality: ${next.quality} → high`);
            next.quality = 'high';
        }
    };

    const stripBackground = () => {
        if (next.background !== undefined) {
            changes.push(`移除 background=${next.background}`);
            delete next.background;
            next.hasExplicitBackground = false;
        }
    };

    const stripN = () => {
        if (next.isEditMode && next.n !== undefined) {
            changes.push(`移除 edit 模式参数 n=${next.n}`);
            delete next.n;
            next.hasExplicitN = false;
        }
    };

    // 1. 优先按上游明确指出的参数降级
    for (const paramName of mentioned) {
        if (paramName === 'output_format') stripOutputFormat();
        else if (paramName === 'output_compression') stripCompression();
        else if (paramName === 'complexity') stripComplexity();
        else if (paramName === 'size') fallbackSize();
        else if (paramName === 'quality') fallbackQuality();
        else if (paramName === 'background') stripBackground();
        else if (paramName === 'n') stripN();
    }

    // 2. 若未精准命中任何变化，按保守安全顺序尝试一次剥离扩展参数或回退高阶值
    if (changes.length === 0) {
        if (next.complexity || next.output_compression !== undefined ||
            (next.output_format && RASTER_OUTPUT_FORMATS.includes(next.output_format))) {
            stripComplexity();
            stripCompression();
            stripOutputFormat();
        } else if (next.size === 'auto') {
            fallbackSize();
        } else if (next.quality === 'xhigh' || next.quality === 'max') {
            fallbackQuality();
        } else if (next.isEditMode && next.background !== undefined) {
            stripBackground();
        }
    }

    if (changes.length === 0) {
        return { canRetry: false };
    }

    return { canRetry: true, nextParams: next, changes };
}

/**
 * 通用有界参数降级重试执行器
 *
 * @param {object} initialParams
 * @param {(params: object) => Promise<object>} attemptFn - 接收当前 params 并返回 HTTP response { statusCode, headers, body }
 * @param {object} [config]
 */
export async function executeWithParameterFallback(initialParams, attemptFn, config = resolveRuntimeConfig()) {
    let activeParams = { ...initialParams };
    const degradations = [];

    for (let round = 0; round <= MAX_PARAM_FALLBACK_ATTEMPTS; round++) {
        const response = await attemptFn(activeParams);

        if (response.statusCode !== 400 && response.statusCode !== 422) {
            return { response, effectiveParams: activeParams, degradations };
        }

        const badRequestInfo = classifyBadRequestError(response.statusCode, response.body);
        if (!badRequestInfo.isUnsupportedParam || round === MAX_PARAM_FALLBACK_ATTEMPTS) {
            return { response, effectiveParams: activeParams, degradations };
        }

        const fallback = applyUnsupportedParameterFallback(activeParams, badRequestInfo);
        if (fallback.fatalError) {
            throw fallback.fatalError;
        }
        if (!fallback.canRetry) {
            return { response, effectiveParams: activeParams, degradations };
        }

        debugLog(config, `Parameter fallback round ${round + 1}:`, fallback.changes.join('; '));
        degradations.push(...fallback.changes);
        activeParams = fallback.nextParams;
    }

    throw new Error('GPTImageGen: 参数降级重试意外中止');
}

// ============================================================
// API 响应归一化
// ============================================================

function normalizeImageItem(item) {
    if (!item) return {};

    if (typeof item === 'string') {
        if (/^https?:\/\//i.test(item)) return { url: item };
        if (/^data:image\/[^;]+;base64,/i.test(item)) return { data_uri: item };
        return { b64_json: item };
    }

    if (typeof item !== 'object') return {};

    return {
        b64_json: item.b64_json || item.base64 || item.image_base64,
        data_uri: item.data_uri || item.dataUrl || item.image_data || item.image,
        url: item.url || item.image_url,
        output_format: item.output_format
    };
}

export function normalizeImageApiResponseBody(parsed) {
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('API 响应不是有效对象');
    }

    if (Array.isArray(parsed.data) && parsed.data.length > 0) {
        return {
            ...parsed,
            data: parsed.data.map(normalizeImageItem)
        };
    }

    if (parsed.b64_json || parsed.base64 || parsed.image_base64 || parsed.url || parsed.data_uri || parsed.image) {
        return {
            ...parsed,
            data: [normalizeImageItem(parsed)]
        };
    }

    const candidateArrays = [parsed.images, parsed.imageUrls, parsed.urls];
    for (const arr of candidateArrays) {
        if (Array.isArray(arr) && arr.length > 0) {
            return {
                ...parsed,
                data: arr.map(normalizeImageItem)
            };
        }
    }

    throw new Error(`API 响应中缺少有效的图像数据。响应: ${JSON.stringify(parsed).substring(0, 300)}`);
}

function parseApiResponse(response, config = resolveRuntimeConfig()) {
    debugLog(config, 'API Response Status:', response.statusCode);
    debugLog(config, 'API Response Body (first 500 chars):', String(response.body || '').substring(0, 500));

    if (response.statusCode === 200) {
        let parsed;
        try {
            parsed = JSON.parse(response.body);
        } catch {
            throw new Error(`API 返回了无效的 JSON 响应: ${String(response.body || '').substring(0, 200)}`);
        }

        return normalizeImageApiResponseBody(parsed);
    }

    let errorDetail = '';
    try {
        const errorBody = JSON.parse(response.body);
        errorDetail = errorBody.error?.message || errorBody.message || JSON.stringify(errorBody);
    } catch {
        errorDetail = String(response.body || '').substring(0, 300);
    }

    const maxRetries = config.maxRetries ?? 2;
    let err;
    switch (response.statusCode) {
        case 429:
            err = new Error(`API 请求被限流（429 Too Many Requests），已重试 ${maxRetries} 次仍失败。详情: ${errorDetail}`);
            break;
        case 401:
            err = new Error(`API 认证失败（401 Unauthorized），请检查 OPENAI_API_KEY 或根目录 API_Key 配置。详情: ${errorDetail}`);
            break;
        case 403:
            err = new Error(`API 访问被拒绝（403 Forbidden），请检查 API Key 权限。详情: ${errorDetail}`);
            break;
        case 400:
            err = new Error(`API 请求参数错误（400 Bad Request）。详情: ${errorDetail}`);
            break;
        case 404:
            err = new Error(`API 端点不存在（404 Not Found）。详情: ${errorDetail}`);
            break;
        case 405:
            err = new Error(`API 方法不被允许（405 Method Not Allowed）。详情: ${errorDetail}`);
            break;
        case 503:
            err = new Error(`API 服务不可用（503 Service Unavailable），已重试 ${maxRetries} 次仍失败。详情: ${errorDetail}`);
            break;
        default:
            err = new Error(`API 请求失败（HTTP ${response.statusCode}）。详情: ${errorDetail}`);
    }
    err.statusCode = response.statusCode;
    throw err;
}

// ============================================================
// Chat Completions 兼容通道
// ============================================================

function shouldFallbackToChatCompletions(error) {
    const msg = error && error.message ? error.message : String(error);
    return /tool.?choice.*not found|image_generation.*not found|tools.*parameter/i.test(msg);
}

function extractImageFromChatResponse(parsed, config = resolveRuntimeConfig()) {
    if (Array.isArray(parsed.data) && parsed.data.length > 0) {
        debugLog(config, 'Chat Completions: response already in standard images format');
        return normalizeImageApiResponseBody(parsed);
    }

    const choices = parsed.choices;
    if (Array.isArray(choices) && choices.length > 0) {
        const message = choices[0].message;

        if (message) {
            if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
                for (const toolCall of message.tool_calls) {
                    if (toolCall.function && toolCall.function.name === 'image_generation') {
                        let toolArgs;
                        try {
                            toolArgs = JSON.parse(toolCall.function.arguments);
                        } catch {
                            toolArgs = {};
                        }

                        if (toolArgs.url || toolArgs.b64_json || toolArgs.image_url || toolArgs.base64) {
                            debugLog(config, 'Chat Completions: extracted image from tool_calls arguments');
                            return { data: [normalizeImageItem(toolArgs)] };
                        }

                        if (toolArgs.result) {
                            if (typeof toolArgs.result === 'string') {
                                return { data: [normalizeImageItem(toolArgs.result)] };
                            }
                            if (typeof toolArgs.result === 'object') {
                                return normalizeImageApiResponseBody(toolArgs.result);
                            }
                        }
                    }
                }
            }

            if (message.content) {
                if (typeof message.content === 'string') {
                    const content = message.content.trim();

                    try {
                        const contentParsed = JSON.parse(content);
                        if (contentParsed.data || contentParsed.url || contentParsed.b64_json) {
                            debugLog(config, 'Chat Completions: extracted image from message.content (JSON string)');
                            return normalizeImageApiResponseBody(contentParsed);
                        }
                    } catch {
                        // 不是 JSON，继续识别 URL 或 data URI
                    }

                    if (/^https?:\/\/.+\.(png|jpg|jpeg|webp|gif|svg)/i.test(content)) {
                        debugLog(config, 'Chat Completions: extracted image URL from message.content');
                        return { data: [{ url: content }] };
                    }

                    if (/^data:image\/[^;]+;base64,/i.test(content)) {
                        debugLog(config, 'Chat Completions: extracted data URI from message.content');
                        return { data: [normalizeImageItem(content)] };
                    }

                    const urlMatch = content.match(/https?:\/\/[^\s"'<>]+\.(png|jpg|jpeg|webp|gif|svg)(\?[^\s"'<>]*)?/i);
                    if (urlMatch) {
                        debugLog(config, 'Chat Completions: extracted image URL from message.content text');
                        return { data: [{ url: urlMatch[0] }] };
                    }
                }

                if (Array.isArray(message.content)) {
                    const imageItems = [];
                    for (const part of message.content) {
                        if (part.type === 'image_url' && part.image_url?.url) {
                            imageItems.push(normalizeImageItem(part.image_url.url));
                        } else if (part.type === 'image' && (part.url || part.b64_json || part.data)) {
                            imageItems.push(normalizeImageItem(part));
                        }
                    }
                    if (imageItems.length > 0) {
                        debugLog(config, 'Chat Completions: extracted', imageItems.length, 'image(s) from multimodal content');
                        return { data: imageItems };
                    }
                }
            }
        }
    }

    if (parsed.image || parsed.image_url || parsed.b64_json || parsed.url) {
        debugLog(config, 'Chat Completions: extracted image from top-level fields');
        return { data: [normalizeImageItem(parsed)] };
    }

    throw new Error(`Chat Completions 模式：无法从响应中提取图像数据。响应结构: ${JSON.stringify(parsed).substring(0, 500)}`);
}

async function callImageAPIViaChatCompletions(params, config = resolveRuntimeConfig()) {
    const apiUrl = buildChatCompletionsUrl(config.rawBaseUrl);

    debugLog(config, 'Chat Completions mode: using', apiUrl);

    const requestBody = {
        model: params.model,
        messages: [
            {
                role: 'user',
                content: params.prompt
            }
        ],
        tools: [
            {
                type: 'function',
                function: {
                    name: 'image_generation',
                    description: 'Generate an image based on the prompt',
                    parameters: {
                        type: 'object',
                        properties: {
                            prompt: {
                                type: 'string',
                                description: 'The image generation prompt'
                            },
                            size: {
                                type: 'string',
                                description: 'Image size: auto or WIDTHxHEIGHT'
                            },
                            quality: {
                                type: 'string',
                                description: 'Image quality: low, medium, high, xhigh, max, auto'
                            },
                            background: {
                                type: 'string',
                                description: 'Background: transparent, opaque, auto'
                            },
                            n: {
                                type: 'number',
                                description: 'Number of images to generate (1-10)'
                            },
                            complexity: {
                                type: 'string',
                                description: 'Generation complexity: low, medium, high'
                            },
                            output_format: {
                                type: 'string',
                                description: 'Output format: png, jpeg, webp, svg, gif'
                            },
                            output_compression: {
                                type: 'number',
                                description: 'Compression level 0-100 for jpeg/webp'
                            }
                        },
                        required: ['prompt']
                    }
                }
            }
        ],
        tool_choice: {
            type: 'function',
            function: { name: 'image_generation' }
        }
    };

    const bodyStr = JSON.stringify(requestBody);
    debugLog(config, 'Chat Completions Request Body:', bodyStr.substring(0, 800));

    const response = await httpRequestWithRetry(apiUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${config.apiKey}`,
            'Accept': 'application/json',
            'Content-Length': Buffer.byteLength(bodyStr)
        },
        timeout: 300000
    }, bodyStr, config);

    debugLog(config, 'Chat Completions Response Status:', response.statusCode);
    debugLog(config, 'Chat Completions Response Body (first 800 chars):', String(response.body || '').substring(0, 800));

    if (response.statusCode !== 200) {
        parseApiResponse(response, config);
    }

    let parsed;
    try {
        parsed = JSON.parse(response.body);
    } catch {
        throw new Error(`Chat Completions API 返回了无效的 JSON 响应: ${String(response.body || '').substring(0, 200)}`);
    }

    return extractImageFromChatResponse(parsed, config);
}

// ============================================================
// 文生图与图生图 API 调用
// ============================================================

async function callImageAPI(params, config = resolveRuntimeConfig()) {
    if (config.useChatCompletionsMode) {
        debugLog(config, 'USE_CHAT_COMPLETIONS_MODE=true, directly using Chat Completions path');
        const apiResult = await callImageAPIViaChatCompletions(params, config);
        return { apiResult, effectiveParams: params, degradations: [] };
    }

    const apiUrls = buildImageGenerationUrls(config.rawBaseUrl);
    debugLog(config, 'API Request Candidate URLs:', JSON.stringify(apiUrls));

    let lastError = null;

    for (let i = 0; i < apiUrls.length; i++) {
        const apiUrl = apiUrls[i];
        try {
            debugLog(config, `Trying image generation endpoint [${i + 1}/${apiUrls.length}]:`, apiUrl);

            const { response, effectiveParams, degradations } = await executeWithParameterFallback(
                params,
                async (attemptParams) => {
                    const requestBody = buildGenerateRequestBody(attemptParams);
                    const bodyStr = JSON.stringify(requestBody);
                    debugLog(config, 'API Request Body:', bodyStr.substring(0, 600));

                    return httpRequestWithRetry(apiUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${config.apiKey}`,
                            'Accept': 'application/json',
                            'Content-Length': Buffer.byteLength(bodyStr)
                        },
                        timeout: 300000
                    }, bodyStr, config);
                },
                config
            );

            if ((response.statusCode === 404 || response.statusCode === 405) && i < apiUrls.length - 1) {
                debugLog(config, `Endpoint ${apiUrl} returned ${response.statusCode}, trying next candidate endpoint.`);
                continue;
            }

            const apiResult = parseApiResponse(response, config);
            return { apiResult, effectiveParams, degradations };
        } catch (error) {
            lastError = error;
            const msg = error && error.message ? error.message : String(error);

            if (shouldFallbackToChatCompletions(error)) {
                debugLog(config, `Standard images endpoint failed with tool_choice error, falling back to Chat Completions mode. Error: ${msg}`);
                const apiResult = await callImageAPIViaChatCompletions(params, config);
                return { apiResult, effectiveParams: params, degradations: [] };
            }

            if ((/HTTP 404|HTTP 405|404 Not Found|405 Method Not Allowed/i.test(msg)) && i < apiUrls.length - 1) {
                debugLog(config, `Endpoint ${apiUrl} failed with endpoint-like error, trying next candidate. Error: ${msg}`);
                continue;
            }

            throw error;
        }
    }

    throw lastError || new Error('图像生成请求失败：没有可用的 API 端点');
}

function buildMultipartBody(boundary, fields) {
    const parts = [];

    for (const field of fields) {
        let header = `--${boundary}\r\n`;

        if (field.filename) {
            header += `Content-Disposition: form-data; name="${field.name}"; filename="${field.filename}"\r\n`;
            header += `Content-Type: ${field.contentType || 'application/octet-stream'}\r\n`;
        } else {
            header += `Content-Disposition: form-data; name="${field.name}"\r\n`;
        }

        header += '\r\n';
        parts.push(Buffer.from(header, 'utf-8'));

        if (Buffer.isBuffer(field.value)) {
            parts.push(field.value);
        } else {
            parts.push(Buffer.from(String(field.value), 'utf-8'));
        }

        parts.push(Buffer.from('\r\n', 'utf-8'));
    }

    parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf-8'));
    return Buffer.concat(parts);
}

export function parseDataURI(dataURI) {
    const match = String(dataURI || '').match(/^data:(image\/([a-z0-9.+-]+));base64,(.+)$/is);
    if (!match) {
        throw new Error('无效的 data URI 格式');
    }
    const mimeType = match[1].toLowerCase();
    const rawSubtype = match[2].toLowerCase();
    const extension = normalizeExtensionToken(rawSubtype) || rawSubtype;
    return {
        mimeType,
        extension,
        buffer: Buffer.from(match[3], 'base64')
    };
}

async function callEditAPI(params, config = resolveRuntimeConfig()) {
    const apiUrl = buildImageEditUrl(config.rawBaseUrl);
    debugLog(config, 'Edit API Request URL:', apiUrl);

    const parsedImages = params.imageDataURIs.map((uri) => parseDataURI(uri));

    const { response, effectiveParams, degradations } = await executeWithParameterFallback(
        params,
        async (attemptParams) => {
            const boundary = `----VCPBoundary${crypto.randomUUID().replace(/-/g, '')}`;
            const fields = buildEditFormFieldsSpec(attemptParams);

            for (let i = 0; i < parsedImages.length; i++) {
                const { buffer, mimeType, extension } = parsedImages[i];
                fields.push({
                    name: 'image[]',
                    value: buffer,
                    filename: `input_${i}.${extension}`,
                    contentType: mimeType
                });
                debugLog(config, `Edit API: attached image[${i}], size=${buffer.length} bytes, type=${mimeType}`);
            }

            const body = buildMultipartBody(boundary, fields);
            debugLog(config, 'Edit API: model =', attemptParams.model, 'multipart body size =', body.length, 'bytes');

            return httpRequestWithRetry(apiUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': `multipart/form-data; boundary=${boundary}`,
                    'Authorization': `Bearer ${config.apiKey}`,
                    'Accept': 'application/json',
                    'Content-Length': body.length
                },
                timeout: 300000
            }, body, config);
        },
        config
    );

    const apiResult = parseApiResponse(response, config);
    return { apiResult, effectiveParams, degradations };
}

// ============================================================
// 图像保存与响应构建
// ============================================================

/**
 * 将图像数据保存到本地文件系统（自动通过魔数探测真实格式）
 *
 * @param {Buffer} imageBuffer
 * @param {number} [index=0]
 * @param {string|{contentType?: string, outputFormat?: string, urlOrPath?: string}} [typeOrHints='']
 * @param {object} [config]
 */
export function saveImageToLocal(imageBuffer, index = 0, typeOrHints = '', config = resolveRuntimeConfig()) {
    const hints = typeof typeOrHints === 'string'
        ? { contentType: typeOrHints }
        : (typeOrHints || {});

    const detected = detectImageFormat(imageBuffer, hints);
    const imageDir = path.join(config.projectBasePath, 'image', 'gptimagegen');
    const fileName = `${crypto.randomUUID()}.${detected.ext}`;
    const localPath = path.join(imageDir, fileName);

    const resolvedDir = path.resolve(imageDir);
    const resolvedPath = path.resolve(localPath);
    if (!resolvedPath.startsWith(resolvedDir + path.sep) && resolvedPath !== resolvedDir) {
        throw new Error('路径安全检查失败：检测到路径逃逸尝试');
    }

    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(localPath, imageBuffer);
    debugLog(config, `Image ${index} saved to: ${localPath} (mime=${detected.mime}, by=${detected.detectedBy})`);

    const relativeServerPath = `gptimagegen/${fileName}`;
    const serverPath = `image/gptimagegen/${fileName}`;
    const accessibleUrl = `${config.varHttpUrl}:${config.serverPort}/pw=${config.imageServerKey}/images/${relativeServerPath}`;

    return {
        localPath,
        accessibleUrl,
        serverPath,
        fileName,
        ext: detected.ext,
        mimeType: detected.mime,
        detectedBy: detected.detectedBy
    };
}

/**
 * 根据 API 结果构建标准化的 VCP 插件响应
 *
 * @param {object} apiResult
 * @param {object} params
 * @param {object} [config]
 */
export async function buildResponse(apiResult, params, config = resolveRuntimeConfig()) {
    const content = [];
    const imageUrls = [];
    const savedImages = [];
    const savedBuffers = [];

    for (let i = 0; i < apiResult.data.length; i++) {
        const item = apiResult.data[i];
        let imageBuffer = null;
        let contentType = '';
        let urlOrPath = '';
        const outputFormatHint = item.output_format || apiResult.output_format || '';

        if (item.b64_json) {
            imageBuffer = Buffer.from(item.b64_json, 'base64');
        } else if (item.data_uri && typeof item.data_uri === 'string' && item.data_uri.startsWith('data:image/')) {
            const match = item.data_uri.match(/^data:(image\/[^;]+);base64,(.+)$/is);
            if (!match) {
                debugLog(config, `Warning: Image ${i} data_uri format invalid, skipping`);
                continue;
            }
            contentType = match[1];
            imageBuffer = Buffer.from(match[2], 'base64');
        } else if (item.url) {
            debugLog(config, `Downloading image ${i} from URL: ${item.url}`);
            urlOrPath = item.url;
            const downloaded = await downloadImage(item.url);
            imageBuffer = downloaded.data;
            contentType = downloaded.contentType;
        } else {
            debugLog(config, `Warning: Image ${i} has no b64_json, data_uri or url field, skipping`);
            continue;
        }

        const savedInfo = saveImageToLocal(imageBuffer, i, {
            contentType,
            outputFormat: outputFormatHint,
            urlOrPath
        }, config);

        savedImages.push(savedInfo);
        imageUrls.push(savedInfo.accessibleUrl);

        if (params.showBase64) {
            savedBuffers.push({ buffer: imageBuffer, mimeType: savedInfo.mimeType });
        }

        debugLog(config, `Image ${i}: saved as ${savedInfo.fileName}, accessible at ${savedInfo.accessibleUrl}`);
    }

    if (savedImages.length === 0) {
        throw new Error('API 未返回任何有效的图像数据');
    }

    const imageListText = savedImages.map((img, i) => {
        const idx = savedImages.length > 1 ? ` ${i + 1}` : '';
        return `- 图片${idx} URL: ${img.accessibleUrl}\n- 图片${idx} 服务器路径: ${img.serverPath}\n- 图片${idx} 文件名: ${img.fileName}\n- 图片${idx} 格式: ${img.ext}`;
    }).join('\n');

    const extraLines = [];
    if (params.complexity) extraLines.push(`- 复杂度: ${params.complexity}`);
    if (params.output_format) extraLines.push(`- 请求格式: ${params.output_format}`);
    if (Array.isArray(params.degradations) && params.degradations.length > 0) {
        extraLines.push(`- 通道兼容降级: ${params.degradations.join('; ')}`);
    }

    let skippedNonRasterCount = 0;
    const visionImageParts = [];
    if (params.showBase64) {
        for (const { buffer, mimeType } of savedBuffers) {
            if (VISION_SAFE_IMAGE_MIMES.includes(mimeType)) {
                visionImageParts.push({
                    type: 'image_url',
                    image_url: {
                        url: `data:${mimeType};base64,${buffer.toString('base64')}`
                    }
                });
            } else {
                skippedNonRasterCount++;
                debugLog(config, `Skipping non-raster MIME "${mimeType}" from image_url payload to avoid upstream vision 400`);
            }
        }
    }

    const imgTagsText = savedImages.map((img) => `<img src="${img.accessibleUrl}" alt="generated image">`).join('\n');
    const skippedVisionNote = skippedNonRasterCount > 0
        ? `- 视觉回执提示: 检测到 ${skippedNonRasterCount} 张非栅格图像（如 SVG），因多模态视觉接口不支持该 MIME，已跳过 image_url base64 块，请直接通过上方图片 URL 展示。\n`
        : '';

    const textContent = `图片已成功生成！\n` +
        `- 模型: ${params.model}\n` +
        `- 提示词: ${params.prompt}\n` +
        `- 尺寸: ${params.size}\n` +
        `- 质量: ${params.quality}\n` +
        `- 背景: ${params.background ?? 'auto'}\n` +
        (extraLines.length ? `${extraLines.join('\n')}\n` : '') +
        `- 数量: ${savedImages.length}\n` +
        `${imageListText}\n` +
        `${skippedVisionNote}` +
        `可直接展示的标签：\n${imgTagsText}\n` +
        `本次图像任务已完成，无需再次调用生图工具（除非用户明确要求重新生成或修改），请直接将上述图片展示给用户。`;

    content.push({
        type: 'text',
        text: textContent
    });

    for (const part of visionImageParts) {
        content.push(part);
    }

    const details = {
        serverPath: savedImages.map(img => img.serverPath),
        fileName: savedImages.map(img => img.fileName),
        imageUrls,
        prompt: params.prompt,
        command: params.command || 'GPTGenerateImage',
        model: params.model,
        size: params.size,
        quality: params.quality,
        background: params.background ?? 'auto',
        image_count: savedImages.length,
        formats: savedImages.map(img => img.ext)
    };

    if (params.complexity) details.complexity = params.complexity;
    if (params.output_format) details.output_format = params.output_format;
    if (Array.isArray(params.degradations) && params.degradations.length > 0) {
        details.degraded = params.degradations;
    }

    if (savedImages.length === 1) {
        details.serverPath = savedImages[0].serverPath;
        details.fileName = savedImages[0].fileName;
        details.format = savedImages[0].ext;
    }

    return {
        status: 'success',
        result: {
            content,
            details
        }
    };
}

// ============================================================
// 主函数 & CLI 入口守卫
// ============================================================

export async function runPluginWithArgs(args, config = resolveRuntimeConfig()) {
    if (!config.apiKey) {
        throw new Error('GPTImageGen: API 密钥未配置。请在 Plugin/GPTImageGen/config.env 中设置 OPENAI_API_KEY，或在 VCPToolBox 根目录 config.env 中设置 API_Key。');
    }

    if (!config.projectBasePath) {
        throw new Error('GPTImageGen: PROJECT_BASE_PATH 环境变量未设置');
    }

    const normalizedArgs = normalizeInputArgs(args);
    const params = parsePluginArgs(normalizedArgs, config);
    debugLog(config, 'Parsed params:', {
        command: params.command,
        model: params.model,
        size: params.size,
        quality: params.quality,
        background: params.background,
        n: params.n,
        response_format: params.response_format,
        complexity: params.complexity,
        output_format: params.output_format
    });

    let callResult;
    if (params.isEditMode) {
        const imageInputs = collectImageInputs(normalizedArgs);
        if (imageInputs.length === 0) {
            throw new Error('GPTImageGen [edit]: 缺少 image 参数。请提供要编辑的原始图片（支持 URL、base64 data URI 或本地文件路径）。');
        }

        const imageDataURIs = [];
        for (const img of imageInputs) {
            imageDataURIs.push(await processImageInput(img, config));
        }

        debugLog(config, 'Edit mode: processed', imageDataURIs.length, 'input image(s)');
        callResult = await callEditAPI({
            ...params,
            imageDataURIs
        }, config);
    } else {
        callResult = await callImageAPI(params, config);
    }

    const finalParams = {
        ...callResult.effectiveParams,
        command: params.command,
        showBase64: params.showBase64,
        degradations: callResult.degradations
    };

    return buildResponse(callResult.apiResult, finalParams, config);
}

async function main() {
    const config = resolveRuntimeConfig();
    try {
        const input = await new Promise((resolve, reject) => {
            let data = '';
            process.stdin.setEncoding('utf8');
            process.stdin.on('data', (chunk) => { data += chunk; });
            process.stdin.on('end', () => resolve(data));
            process.stdin.on('error', (err) => reject(err));
        });

        if (!input.trim()) {
            return outputAndExit({ status: 'error', error: 'GPTImageGen: 未收到任何输入数据' });
        }

        let args;
        try {
            args = JSON.parse(input);
        } catch (e) {
            return outputAndExit({ status: 'error', error: `GPTImageGen: 输入数据 JSON 解析失败 - ${e.message}` });
        }

        debugLog(config, 'Received args:', JSON.stringify(args));
        const response = await runPluginWithArgs(args, config);
        outputAndExit(response);
    } catch (err) {
        debugLog(config, 'Error:', err.message, err.stack);
        outputAndExit({
            status: 'error',
            error: err.message.startsWith('GPTImageGen') ? err.message : `GPTImageGen Plugin Error: ${err.message}`
        });
    }
}

function isDirectExecution() {
    if (!process.argv[1]) return false;
    try {
        const entryHref = pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;
        const selfHref = pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
        return process.platform === 'win32'
            ? entryHref.toLowerCase() === selfHref.toLowerCase()
            : entryHref === selfHref;
    } catch {
        return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
    }
}

if (isDirectExecution()) {
    main();
}