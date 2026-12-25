// --- 模块导入（ESM 语法 + Windows/Linux 双平台 N-API 自动加载） ---
import { createRequire } from 'module';
import * as fs from 'fs/promises';
import * as path from 'path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);

function loadNativeQuantizer() {
    const candidates = process.platform === 'win32'
        ? ['./midi_quantizer.win32-x64-msvc.node', './midi_quantizer.node']
        : ['./midi_quantizer.node', './midi_quantizer.linux-x64-gnu.node'];
    let lastErr;
    for (const candidate of candidates) {
        try {
            return require(candidate);
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('Failed to load midi_quantizer native N-API addon');
}

const { MidiQuantizer } = loadNativeQuantizer();

let serverConfig = {};
let pluginConfig = {};
let sendVcpLog;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const inputDir = path.join(__dirname, 'midi-input');
const defaultOutputDir = path.join(__dirname, 'midi-output');

function getOutputDirectory() {
    const mode = pluginConfig.OUTPUT_MODE || 'default';
    switch (mode) {
        case 'server':
            return pluginConfig.SERVER_ROOT || defaultOutputDir;
        case 'custom':
            if (!pluginConfig.CUSTOM_PATH) return defaultOutputDir;
            return path.isAbsolute(pluginConfig.CUSTOM_PATH)
                ? pluginConfig.CUSTOM_PATH
                : path.resolve(__dirname, pluginConfig.CUSTOM_PATH);
        default:
            return defaultOutputDir;
    }
}

function rustSafe(call) {
    try {
        return { ok: true, data: call() };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

async function initialize(config, services) {
    sendVcpLog = services?.sendVcpLog;
    try {
        const pluginEnvPath = path.join(__dirname, 'config.env');
        try {
            const pluginEnvContent = await fs.readFile(pluginEnvPath, 'utf-8');
            pluginConfig = dotenv.parse(pluginEnvContent);
            console.log('[MIDITranslator] 配置加载成功:', {
                outputMode: pluginConfig.OUTPUT_MODE || 'default',
                outputPath: getOutputDirectory()
            });
        } catch (e) {
            console.log('[MIDITranslator] 未找到 config.env，使用默认配置');
            pluginConfig = {};
        }
        await fs.mkdir(inputDir, { recursive: true });
        await fs.mkdir(getOutputDirectory(), { recursive: true });
        console.log('[MIDITranslator] 插件初始化完成');
    } catch (error) {
        console.error('[MIDITranslator] 初始化错误:', error);
    }
}

async function processToolCall(args) {
    const { command, ...params } = args;
    try {
        switch (command) {
            case 'parse_midi':                return await handleParseMidi(params);
            case 'generate_midi':             return await handleGenerateMidi(params);
            case 'list_midi_files':           return await handleListMidiFiles();
            case 'list_output_files':         return await handleListOutputFiles();
            case 'validate_dsl':              return await handleValidateDSL(params);
            case 'validate_dsl_with_details': return await handleValidateDSLWithDetails(params);
            case 'extract_events':            return await handleExtractEvents(params);
            default:
                return { status: 'error', error: `未知命令: ${command}` };
        }
    } catch (error) {
        return { status: 'error', error: error.message };
    }
}

async function handleParseMidi(params) {
    const { fileName, hexData } = params;
    try {
        let midiData, sourceName;
        if (hexData) {
            midiData = Buffer.from(hexData, 'hex');
            sourceName = 'Hex_Stream';
        } else if (fileName) {
            const filePath = path.isAbsolute(fileName) ? fileName : path.join(inputDir, fileName);
            await fs.access(filePath);
            midiData = await fs.readFile(filePath);
            sourceName = path.basename(filePath);
        } else {
            return { status: 'error', error: '缺少 fileName 或 hexData' };
        }
        const quantizer = new MidiQuantizer();
        const res = rustSafe(() => quantizer.quantize(midiData));
        if (!res.ok) return { status: 'error', error: res.error };
        return {
            status: 'success',
            result: `[MIDITranslator] 解析成功！\n来源: ${sourceName}\n大小: ${midiData.length} 字节`,
            dsl: res.data
        };
    } catch (error) {
        return { status: 'error', error: `解析失败: ${error.message}` };
    }
}

async function handleGenerateMidi(params) {
    const { dslContent, outputFileName } = params;
    if (!dslContent) return { status: 'error', error: '缺少 dslContent' };
    try {
        const quantizer = new MidiQuantizer();
        const res = rustSafe(() => quantizer.generate(dslContent));
        if (!res.ok) return { status: 'error', error: res.error };
        const midiBuffer = res.data;
        const finalFileName = outputFileName || `gen_${Date.now()}.mid`;
        const outputDirectory = getOutputDirectory();
        const outputPath = path.join(outputDirectory, finalFileName);
        await fs.mkdir(outputDirectory, { recursive: true });
        await fs.writeFile(outputPath, Buffer.from(midiBuffer));
        return {
            status: 'success',
            result: `[MIDITranslator] 生成成功！\n路径: ${outputPath}\n大小: ${midiBuffer.length} 字节`,
            outputPath,
            fileName: finalFileName
        };
    } catch (error) {
        return { status: 'error', error: error.message };
    }
}

async function handleListMidiFiles() {
    try {
        const inputFiles = await fs.readdir(inputDir);
        return { status: 'success', result: `输入目录文件: ${inputFiles.join(', ')}` };
    } catch (error) {
        return { status: 'error', error: error.message };
    }
}

async function handleListOutputFiles() {
    try {
        const outputDir = getOutputDirectory();
        const files = await fs.readdir(outputDir);
        return { status: 'success', result: `输出目录文件: ${files.join(', ')}` };
    } catch (error) {
        return { status: 'error', error: error.message };
    }
}

async function handleValidateDSL(params) {
    if (!params.dslContent) return { status: 'error', error: '缺少 dslContent' };
    const quantizer = new MidiQuantizer();
    const res = rustSafe(() => quantizer.validateDsl(params.dslContent));
    if (!res.ok) return { status: 'error', error: res.error };
    return { status: 'success', isValid: res.data };
}

async function handleValidateDSLWithDetails(params) {
    if (!params.dslContent) return { status: 'error', error: '缺少 dslContent' };
    const quantizer = new MidiQuantizer();
    const res = rustSafe(() => quantizer.validateDslWithDetails(params.dslContent));
    if (!res.ok) return { status: 'error', error: res.error };
    return { status: 'success', errors: res.data };
}

async function handleExtractEvents(params) {
    if (!params.dslContent || !params.eventType) {
        return { status: 'error', error: '缺少 dslContent 或 eventType' };
    }
    const quantizer = new MidiQuantizer();
    const res = rustSafe(() => quantizer.extractEvents(params.dslContent, params.eventType));
    if (!res.ok) return { status: 'error', error: res.error };
    return { status: 'success', events: res.data };
}

export { initialize, processToolCall };