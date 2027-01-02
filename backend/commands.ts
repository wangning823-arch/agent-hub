/**
 * Claude Code 命令定义
 */
import { homedir } from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { execSync, execFile } from 'child_process';
import { AgentType } from './types';

interface CommandDef {
  id: string;
  name: string;
  description: string;
  category: string;
  usage: string;
}

interface ModeOption {
  id: string;
  name: string;
  description: string;
}

interface ModelOption {
  id: string;
  name: string;
  description: string;
  contextLimit?: number;
  free?: boolean;
  // 由本机 CLI 直接列出（如 `opencode models`），可用性取决于本机 CLI 登录状态而非数据库 provider 授权
  fromCli?: boolean;
  isDefault?: boolean;
}

interface EffortOption {
  id: string;
  name: string;
  description: string;
}

const CLAUDE_COMMANDS: CommandDef[] = [
  // 会话管理
  { id: 'compact', name: '/compact', description: '压缩上下文，减少token使用', category: '会话', usage: '/compact' },
  { id: 'continue', name: '/continue', description: '继续上次的对话', category: '会话', usage: '/continue' },
  { id: 'resume', name: '/resume', description: '恢复指定会话', category: '会话', usage: '/resume [session-id]' },
  // 代码审查
  { id: 'review', name: '/review', description: '审查代码变更', category: '审查', usage: '/review' },
  { id: 'security-review', name: '/security-review', description: '安全审查代码', category: '审查', usage: '/security-review' },
  // 开发工具
  { id: 'debug', name: '/debug', description: '调试当前问题', category: '开发', usage: '/debug' },
  { id: 'simplify', name: '/simplify', description: '简化代码', category: '开发', usage: '/simplify' },
  { id: 'init', name: '/init', description: '初始化项目配置', category: '开发', usage: '/init' },
  // 批处理
  { id: 'batch', name: '/batch', description: '批量执行任务', category: '批处理', usage: '/batch' },
  { id: 'loop', name: '/loop', description: '循环执行任务', category: '批处理', usage: '/loop' },
  // 配置
  { id: 'update-config', name: '/update-config', description: '更新配置', category: '配置', usage: '/update-config' },
  // 分析和洞察
  { id: 'insights', name: '/insights', description: '获取代码洞察', category: '分析', usage: '/insights' },
  { id: 'context', name: '/context', description: '查看当前上下文', category: '分析', usage: '/context' },
  { id: 'cost', name: '/cost', description: '查看API使用成本', category: '分析', usage: '/cost' },
  // 团队协作
  { id: 'team-onboarding', name: '/team-onboarding', description: '团队新人引导', category: '团队', usage: '/team-onboarding' },
  // 调试工具
  { id: 'heapdump', name: '/heapdump', description: '生成堆转储', category: '调试', usage: '/heapdump' }
];

// 模式选项 - Claude Code
const PERMISSION_MODES: ModeOption[] = [
  { id: 'default', name: '默认', description: '标准权限模式' },
  { id: 'auto', name: '自动', description: '自动批准安全操作' },
  { id: 'bypassPermissions', name: '跳过权限', description: '跳过所有权限检查（危险）' },
  { id: 'plan', name: '计划模式', description: '只生成计划，不执行' },
  { id: 'acceptEdits', name: '接受编辑', description: '自动接受文件编辑' },
  { id: 'dontAsk', name: '不询问', description: '不询问直接执行' }
];

// 模式选项 - OpenCode（agent 类型）
const OPENCODE_MODES: ModeOption[] = [
  { id: 'build', name: 'Build', description: '执行代码修改和构建任务' },
  { id: 'plan', name: 'Plan', description: '只生成计划，不执行修改' }
];

// 模式选项 - Codex
const CODEX_MODES: ModeOption[] = [
  { id: 'default', name: '默认', description: '标准模式' },
  { id: 'fullAuto', name: 'Full Auto', description: '自动批准所有变更' }
];

// 模式选项 - Mimo
const MIMO_MODES: ModeOption[] = [
  { id: 'default', name: '默认', description: '标准权限模式' },
  { id: 'auto', name: '自动', description: '自动批准安全操作' },
  { id: 'bypassPermissions', name: '跳过权限', description: '跳过所有权限检查（危险）' },
  { id: 'plan', name: 'Plan', description: '计划模式 - 只规划不执行' },
  { id: 'build', name: 'Build', description: '构建模式 - 执行代码修改' },
  { id: 'compose', name: 'Compose', description: '编排模式 - 复杂工作流' }
];

// 按 agentType 获取模式列表
function getModesForAgent(agentType: AgentType): ModeOption[] {
  switch (agentType) {
    case 'claude-code':
      return PERMISSION_MODES;
    case 'opencode':
      return OPENCODE_MODES;
    case 'codex':
      return CODEX_MODES;
    case 'mimo':
      return MIMO_MODES;
    default:
      return PERMISSION_MODES;
  }
}

// Claude Code - 从配置文件读取模型，支持项目级配置
function loadClaudeModels(workdir?: string): ModelOption[] {
  // 优先读取项目级配置，读不到再读全局配置
  let settingsPath: string | undefined;
  if (workdir) {
    // 解析相对路径为绝对路径
    const resolvedWorkdir = path.isAbsolute(workdir)
      ? workdir
      : path.resolve(process.env.HOME || '/root', workdir);
    const projectSettingsPath = path.join(resolvedWorkdir, '.claude', 'settings.json');
    if (fs.existsSync(projectSettingsPath)) {
      settingsPath = projectSettingsPath;
    }
  }
  if (!settingsPath) {
    settingsPath = path.join(process.env.HOME || '/root', '.claude', 'settings.json');
  }

  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    const env = settings.env || {};

    const modelIds = new Set<string>();
    const defaultModel = env.ANTHROPIC_MODEL;
    if (defaultModel) modelIds.add(defaultModel);
    if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) modelIds.add(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
    if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) modelIds.add(env.ANTHROPIC_DEFAULT_OPUS_MODEL);
    if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) modelIds.add(env.ANTHROPIC_DEFAULT_HAIKU_MODEL);

    const models: ModelOption[] = [];
    if (defaultModel) {
      models.push({ id: defaultModel, name: defaultModel, description: '当前默认模型' });
    }
    for (const id of modelIds) {
      if (id !== defaultModel) {
        models.push({ id, name: id, description: '' });
      }
    }

    // 从数据库合并 contextLimit
    try {
      const dbModule = require('./db');
      const db = dbModule.getDb();
      const result = db.exec('SELECT id, context_limit FROM models');
      if (result.length > 0) {
        const ctxMap: Record<string, number> = {};
        for (const row of result[0].values) {
          ctxMap[row[0] as string] = row[1] as number;
        }
        for (const m of models) {
          if (ctxMap[m.id]) m.contextLimit = ctxMap[m.id];
        }
      }
    } catch (_) {}

    if (models.length === 0) {
      return [{ id: 'claude-sonnet-4-6', name: 'Sonnet 4', description: '默认模型' }];
    }
    return models;
  } catch (e: any) {
    console.warn('读取 Claude 配置失败:', e.message);
    return [{ id: 'claude-sonnet-4-6', name: 'Sonnet 4', description: '默认模型' }];
  }
}

// OpenCode - 动态获取模型列表 + 配置文件中的模型
let _opencodeModelsCache: ModelOption[] | null = null;
let _opencodeModelsCacheTime: number = 0;
// `opencode models` 只需 ~100ms，短 TTL 可让新登录的 provider（如 opencode-go）尽快出现在列表里；
// 过长（曾为 24 小时）会导致登录后模型长时间不可见
const OPENCODE_CACHE_TTL = 60 * 1000; // 1分钟
// 本地部署的 provider（如 ollama），不在模型选择里展示
const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'llamacpp', 'localai']);

function loadOpenCodeModels(): ModelOption[] {
  if (_opencodeModelsCache && (Date.now() - _opencodeModelsCacheTime < OPENCODE_CACHE_TTL)) return _opencodeModelsCache;
  const configPath = path.join(process.env.HOME || '/root', '.config', 'opencode', 'opencode.json');
  const models: ModelOption[] = [];
  const seen = new Set<string>();

  // 格式化上下文大小
  const formatCtx = (tokens: number): string => {
    if (!tokens) return '';
    if (tokens >= 1000000) return `${(tokens / 1000000).toFixed(0)}M`;
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
    return String(tokens);
  };

  // 1. 动态读取 opencode models（v2.3+ 不支持 --verbose，仅输出 provider/model 列表）
  try {
    const opencodeBin = findOpencodeBin();
    const npmBinPath = getNpmBinPath();
    const output = execSync(`${opencodeBin} models`, {
      encoding: 'utf-8',
      timeout: 30000,
      maxBuffer: 10 * 1024 * 1024,
      env: npmBinPath ? { ...process.env, PATH: npmBinPath + ':' + process.env.PATH } : process.env
    });

    for (const line of output.split('\n')) {
      const fullId = line.trim();
      if (!fullId || !fullId.includes('/')) continue;
      if (seen.has(fullId)) continue;
      if (LOCAL_PROVIDERS.has(fullId.split('/')[0])) continue;
      // 无 cost JSON 时：ID 含 -free 视为免费模型
      const isFree = /-free$/i.test(fullId) || fullId.includes('-free');
      models.push({
        id: fullId,
        name: fullId.split('/').pop() || fullId,
        description: isFree ? '免费' : 'OpenCode',
        free: isFree,
        fromCli: true
      });
      seen.add(fullId);
    }
    console.log(`[OpenCode] 动态读取到 ${models.length} 个模型`);
  } catch (e: any) {
    console.warn('[OpenCode] 动态读取模型失败，使用上次结果/硬编码列表:', e.message);
    // 降级顺序：上次成功的缓存 > 硬编码的免费模型
    const fallback = _opencodeModelsCache && _opencodeModelsCache.length > 0
      ? _opencodeModelsCache
      : [
        { id: 'opencode/gpt-5-nano', name: 'GPT-5 Nano', description: '免费 · 400K ctx · 推理', free: true },
        { id: 'opencode/big-pickle', name: 'Big Pickle', description: '免费 · 200K ctx · 推理', free: true },
        { id: 'opencode/minimax-m2.5-free', name: 'MiniMax M2.5 Free', description: '免费 · 204K ctx', free: true },
        { id: 'opencode/nemotron-3-super-free', name: 'Nemotron 3 Super Free', description: '免费 · 204K ctx', free: true },
      ];
    for (const m of fallback) {
      if (!seen.has(m.id)) {
        models.push(m);
        seen.add(m.id);
      }
    }
  }

  // 2. 从配置文件读取用户自定义的模型（bailian、mimo 等）
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const providers = config.provider || {};
    const defaultModel: string = config.model || '';

    // 默认模型优先显示
    if (defaultModel && !seen.has(defaultModel)) {
      const [providerName, ...modelParts] = defaultModel.split('/');
      const modelId = modelParts.join('/');
      const provider = providers[providerName];
      const modelInfo = provider?.models?.[modelId];
      models.unshift({
        id: defaultModel,
        name: modelInfo?.name || modelId,
        description: '当前默认模型',
        contextLimit: modelInfo?.limit?.context || 0
      });
      seen.add(defaultModel);
    }

    // 其他配置的模型
    for (const [providerName, provider] of Object.entries(providers) as [string, any][]) {
      const providerModels = provider.models || {};
      for (const [modelId, modelInfo] of Object.entries(providerModels) as [string, any][]) {
        const fullId = `${providerName}/${modelId}`;
        if (!seen.has(fullId)) {
          models.push({
            id: fullId,
            name: modelInfo?.name || modelId,
            description: provider.name || providerName,
            contextLimit: modelInfo?.limit?.context || 0
          });
          seen.add(fullId);
        }
      }
    }
  } catch (e: any) {
    console.warn('[OpenCode] 读取配置文件失败:', e.message);
  }

  _opencodeModelsCache = models;
  _opencodeModelsCacheTime = Date.now();
  return models;
}

// 查找 opencode 二进制路径
function findOpencodeBin(): string {
  const candidates = [
    path.join(process.env.HOME || '/root', '.npm-global/lib/node_modules/opencode-ai/bin/.opencode'),
    '/usr/local/lib/node_modules/opencode-ai/bin/.opencode',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    return execSync('which opencode 2>/dev/null', { encoding: 'utf-8' }).trim();
  } catch (e) {
    return 'opencode';
  }
}

// 获取 npm 全局 bin 路径
function getNpmBinPath(): string {
  try {
    const prefix = execSync('npm config get prefix', { encoding: 'utf-8' }).trim();
    return prefix + '/bin';
  } catch (e) {
    return '';
  }
}

// 以服务进程使用的 Codex 登录状态为准，兼容系统密钥环。
async function loadChatGPTModels(): Promise<ModelOption[]> {
  const loggedIn = await new Promise<boolean>(resolve => {
    execFile(process.env.CODEX_CLI_PATH || 'codex', ['login', 'status'], { timeout: 3000 },
      (err, stdout, stderr) => resolve(!err && /logged in using chatgpt/i.test(stdout + stderr)));
  });
  if (!loggedIn) return [];

  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  let configured = '';
  try {
    const root = fs.readFileSync(path.join(home, 'config.toml'), 'utf8').split(/^\s*\[/m)[0];
    const provider = root.match(/^\s*model_provider\s*=\s*["']([^"']+)/m)?.[1];
    if (!provider || provider === 'openai') {
      configured = root.match(/^\s*model\s*=\s*["']([^"']+)/m)?.[1] || '';
    }
  } catch { /* 首次登录可能没有配置文件 */ }

  const models: ModelOption[] = [];
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    for (const m of cache.models) {
      if (m?.visibility !== 'list' || typeof m.slug !== 'string' || !m.slug) continue;
      models.push({
        id: m.slug, name: `ChatGPT · ${m.display_name || m.slug}`, description: 'ChatGPT',
        fromCli: true, isDefault: m.slug === configured, contextLimit: m.context_window
      });
    }
  } catch { /* CLI 尚未生成缓存时使用配置中的模型 */ }
  if (!models.length) {
    models.push({ id: configured, name: configured ? `ChatGPT · ${configured}` : 'ChatGPT 默认模型',
      description: 'ChatGPT', fromCli: true, isDefault: true });
  }
  return models;
}

async function loadCodexModels(): Promise<ModelOption[]> {
  const models = await loadChatGPTModels();
  try {
    const { getDb } = require('./db');
    const db = getDb();
    if (!db) return models.length ? models : getDefaultCodexModels();

    // 获取所有 provider 及其 model
    const result = db.exec(`
      SELECT m.id, m.name, m.provider_id, m.context_limit, m.output_limit, p.name as provider_name
      FROM models m
      JOIN providers p ON m.provider_id = p.id
      WHERE p.owner_id IS NULL
      ORDER BY p.name, m.name
    `);

    for (const row of result[0]?.values || []) {
      const [modelId, modelName, providerId, contextLimit, outputLimit, providerName] = row;
      // 模型 ID 格式: provider_id/model_id（方便后续查找 provider 和 API key）
      const fullId = `${providerId}/${modelId}`;
      const ctx = contextLimit ? (contextLimit >= 1000000 ? `${(contextLimit / 1000000).toFixed(0)}M` : `${Math.round(contextLimit / 1000)}K`) : '';
      const desc = ctx ? `${providerName} · ${ctx}` : (providerName as string);
      models.push({ id: fullId, name: modelName as string, description: desc });
    }

    return models.length > 0 ? models : getDefaultCodexModels();
  } catch (e: any) {
    console.warn('读取 Codex 模型列表失败:', e.message);
    return models.length ? models : getDefaultCodexModels();
  }
}

function getDefaultCodexModels(): ModelOption[] {
  const defaults = ['o4-mini', 'o3', 'o3-mini', 'gpt-4.1', 'gpt-4.1-mini'];
  return defaults.map(m => ({ id: m, name: m, description: '' }));
}

// Mimo - 从 mimo CLI 获取模型列表
let _mimoModelsCache: ModelOption[] | null = null;
let _mimoModelsCacheTime: number = 0;
let _mimoRefreshPromise: Promise<void> | null = null;
// `mimo models --verbose` 约需 3 秒且会阻塞事件循环，所以用短 TTL + 后台异步刷新：
// 过期时先返回旧列表，同时异步重新读取，新登录的 provider（如 opencode-go）很快会出现在列表里
const MIMO_CACHE_TTL = 60 * 1000; // 1分钟

// opencode-go 订阅账户实际可用的模型（go API 只返回订阅允许的模型，mimo CLI 会列出整个目录）
const OPENCODE_GO_PROVIDER = 'opencode-go';
const OPENCODE_GO_MODELS_URL = 'https://opencode.ai/inference/go/openai/v1/models';
let _opencodeGoAllowed: Set<string> | null = null;
let _opencodeGoAllowedTime: number = 0;

function getOpencodeGoApiKey(): string | null {
  try {
    const authPath = path.join(process.env.HOME || '/root', '.local', 'share', 'mimocode', 'auth.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf-8'));
    const key = auth?.[OPENCODE_GO_PROVIDER]?.key;
    return typeof key === 'string' && key ? key : null;
  } catch (e) {
    return null;
  }
}

async function fetchOpencodeGoAllowed(): Promise<Set<string> | null> {
  if (_opencodeGoAllowed && (Date.now() - _opencodeGoAllowedTime < MIMO_CACHE_TTL)) return _opencodeGoAllowed;
  const key = getOpencodeGoApiKey();
  if (!key) return _opencodeGoAllowed;
  try {
    const res = await fetch(OPENCODE_GO_MODELS_URL, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json: any = await res.json();
    const ids: string[] = (json?.data || [])
      .map((m: any) => m?.id)
      .filter((id: any): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length > 0) {
      _opencodeGoAllowed = new Set(ids);
      _opencodeGoAllowedTime = Date.now();
    }
  } catch (e: any) {
    console.warn('[Mimo] 获取 opencode-go 可用模型失败，暂不过滤:', e.message);
  }
  return _opencodeGoAllowed;
}

// 只保留 go 订阅实际可用的模型；拿不到可用列表时保持原样
function filterOpencodeGoModels(models: ModelOption[], goAllowed: Set<string> | null): ModelOption[] {
  if (!goAllowed) return models;
  const prefix = OPENCODE_GO_PROVIDER + '/';
  return models.filter(m => !m.id.startsWith(prefix) || goAllowed.has(m.id.slice(prefix.length)));
}

function formatMimoCtx(tokens: number): string {
  if (!tokens) return '';
  if (tokens >= 1000000) return `${(tokens / 1000000).toFixed(0)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

// 输出是多组 "provider/model\n{JSON}" 格式，用大括号计数解析
function parseMimoModelsOutput(output: string): ModelOption[] {
  const models: ModelOption[] = [];
  const seen = new Set<string>();
  const lines = output.split('\n');
  let jsonStart = -1;
  let braceCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().startsWith('{') && jsonStart === -1) {
      jsonStart = i;
      braceCount = 0;
    }
    if (jsonStart !== -1) {
      for (const ch of line) {
        if (ch === '{') braceCount++;
        if (ch === '}') braceCount--;
      }
      if (braceCount === 0) {
        const jsonStr = lines.slice(jsonStart, i + 1).join('\n');
        try {
          const model = JSON.parse(jsonStr);
          if (model.id && model.providerID) {
            const fullId = `${model.providerID}/${model.id}`;
            if (!seen.has(fullId)) {
              const ctx = formatMimoCtx(model.limit?.context);
              const caps: string[] = [];
              if (model.capabilities?.reasoning) caps.push('推理');
              if (model.capabilities?.input?.image) caps.push('图像');
              if (model.capabilities?.toolcall) caps.push('工具');

              // 判断是否免费
              const isFree = model.cost && model.cost.input === 0 && model.cost.output === 0;
              const freeTag = isFree ? ' · 免费' : '';

              models.push({
                id: fullId,
                name: model.name || model.id,
                description: `${model.providerID}${ctx ? ' · ' + ctx + ' ctx' : ''}${freeTag}${caps.length ? ' · ' + caps.join('/') : ''}`,
                contextLimit: model.limit?.context || 0,
                free: isFree,
                fromCli: true
              });
              seen.add(fullId);
            }
          }
        } catch (e) { /* 忽略解析失败 */ }
        jsonStart = -1;
      }
    }
  }
  return models;
}

function runMimoModelsCli(): Promise<string> {
  const mimoBin = process.env.MIMO_CLI_PATH || 'mimo';
  return new Promise((resolve, reject) => {
    execFile(mimoBin, ['models', '--verbose'], {
      encoding: 'utf-8',
      timeout: 30000,
      maxBuffer: 10 * 1024 * 1024,
      env: process.env
    }, (err: any, stdout: string) => err ? reject(err) : resolve(stdout || ''));
  });
}

function refreshMimoModelsAsync(): Promise<void> {
  if (_mimoRefreshPromise) return _mimoRefreshPromise;
  _mimoRefreshPromise = (async () => {
    const [output, goAllowed] = await Promise.all([runMimoModelsCli(), fetchOpencodeGoAllowed()]);
    const models = parseMimoModelsOutput(output);
    _mimoModelsCache = filterOpencodeGoModels(models.length > 0 ? models : getDefaultMimoModels(), goAllowed);
    console.log(`[Mimo] 动态读取到 ${_mimoModelsCache.length} 个模型`);
  })()
    .catch((e: any) => {
      console.warn('[Mimo] 动态读取模型失败，保留上次结果/硬编码列表:', e.message);
      if (!_mimoModelsCache) _mimoModelsCache = getDefaultMimoModels();
    })
    .finally(() => {
      // 失败时也更新时间戳，避免每次请求都重复触发失败重试
      _mimoModelsCacheTime = Date.now();
      _mimoRefreshPromise = null;
    });
  return _mimoRefreshPromise;
}

async function loadMimoModels(): Promise<ModelOption[]> {
  if (_mimoModelsCache && (Date.now() - _mimoModelsCacheTime < MIMO_CACHE_TTL)) return _mimoModelsCache;

  // 已有缓存但过期：立即返回旧列表，后台异步刷新
  if (_mimoModelsCache) {
    void refreshMimoModelsAsync();
    return _mimoModelsCache;
  }

  // 冷启动（首次加载）：异步读取一次
  await refreshMimoModelsAsync();
  return _mimoModelsCache || getDefaultMimoModels();
}

function getDefaultMimoModels(): ModelOption[] {
  // Mimo 官方模型作为默认选项
  const defaults = [
    { id: 'mimo/mimo-auto', name: 'MiMo Auto', description: 'mimo · 1M ctx · 免费 · 推理/图像/工具', free: true, contextLimit: 1000000 },
    { id: 'xiaomi/mimo-v2-flash', name: 'MiMo-V2-Flash', description: 'xiaomi · 256K ctx · 推理/工具', contextLimit: 262144 },
    { id: 'xiaomi/mimo-v2-omni', name: 'MiMo-V2-Omni', description: 'xiaomi · 256K ctx · 推理/图像/工具', contextLimit: 262144 },
    { id: 'xiaomi/mimo-v2-pro', name: 'MiMo-V2-Pro', description: 'xiaomi · 256K ctx · 推理/工具', contextLimit: 262144 },
    { id: 'xiaomi/mimo-v2.5', name: 'MiMo-V2.5', description: 'xiaomi · 256K ctx · 推理/图像/工具', contextLimit: 262144 },
    { id: 'xiaomi/mimo-v2.5-pro', name: 'MiMo-V2.5-Pro', description: 'xiaomi · 256K ctx · 推理/图像/工具', contextLimit: 262144 },
    { id: 'xiaomi/mimo-v2.5-pro-ultraspeed', name: 'MiMo-V2.5-Pro-UltraSpeed', description: 'xiaomi · 256K ctx · 推理/工具', contextLimit: 262144 },
  ];
  return defaults.map(m => ({ id: m.id, name: m.name, description: m.description, contextLimit: m.contextLimit, free: m.free, fromCli: true }));
}

// 按 agentType 获取模型列表
async function getModelsForAgent(agentType: AgentType, workdir?: string): Promise<ModelOption[]> {
  switch (agentType) {
    case 'claude-code':
      return loadClaudeModels(workdir);
    case 'opencode':
      return loadOpenCodeModels();
    case 'codex':
      return loadCodexModels();
    case 'mimo':
      return await loadMimoModels();
    default:
      return loadClaudeModels(workdir);
  }
}

// 向后兼容：默认加载 Claude 模型
const MODELS: ModelOption[] = loadClaudeModels();

// 努力程度选项 - Claude Code
const EFFORT_LEVELS: EffortOption[] = [
  { id: 'none', name: '无', description: '不设置努力程度' },
  { id: 'low', name: '低', description: '快速响应，节省token' },
  { id: 'medium', name: '中', description: '平衡速度和质量' },
  { id: 'high', name: '高', description: '更深入的思考' },
  { id: 'max', name: '最大', description: '最深入的分析' }
];

// 推理强度选项 - OpenCode
const OPENCODE_VARIANTS: EffortOption[] = [
  { id: 'minimal', name: '极简', description: '最快响应' },
  { id: 'high', name: '高', description: '深入推理' },
  { id: 'max', name: '最大', description: '最深入分析' }
];

const CODEX_EFFORT_LEVELS: EffortOption[] = [
  { id: 'low', name: '低', description: '快速响应' },
  { id: 'medium', name: '中', description: '平衡速度和推理深度' },
  { id: 'high', name: '高', description: '深入推理' },
  { id: 'xhigh', name: '超高', description: '最深入的推理' }
];

// 推理强度选项 - Mimo
const MIMO_VARIANTS: EffortOption[] = [
  { id: 'minimal', name: '极简', description: '最快响应' },
  { id: 'high', name: '高', description: '深入推理' },
  { id: 'max', name: '最大', description: '最深入分析' }
];

// 按 agentType 获取努力程度列表
function getEffortsForAgent(agentType: AgentType): EffortOption[] {
  switch (agentType) {
    case 'claude-code':
      return EFFORT_LEVELS;
    case 'opencode':
      return OPENCODE_VARIANTS;
    case 'codex':
      return CODEX_EFFORT_LEVELS;
    case 'mimo':
      return MIMO_VARIANTS;
    default:
      return EFFORT_LEVELS;
  }
}

// OpenCode 命令定义
const OPENCODE_COMMANDS: CommandDef[] = [
  { id: 'continue', name: '继续上次', description: '继续上次的对话', category: '会话', usage: 'Continue from our last conversation' },
  { id: 'review', name: '代码审查', description: '审查当前代码变更', category: '审查', usage: 'Review the recent changes in this project' },
  { id: 'explain', name: '解释代码', description: '解释项目代码逻辑', category: '分析', usage: 'Explain the code in this project' },
  { id: 'refactor', name: '重构', description: '重构改善代码质量', category: '开发', usage: 'Refactor and improve code quality' },
  { id: 'test', name: '写测试', description: '为项目编写测试', category: '开发', usage: 'Write tests for this project' },
  { id: 'debug', name: '调试', description: '调试当前问题', category: '开发', usage: 'Debug the current issue' },
  { id: 'fix', name: '修复Bug', description: '修复已知的Bug', category: '开发', usage: 'Fix the bugs in this project' },
  { id: 'docs', name: '写文档', description: '为项目编写文档', category: '文档', usage: 'Write documentation for this project' }
];

// Codex 命令定义
const CODEX_COMMANDS: CommandDef[] = [
  { id: 'compact', name: '/compact', description: '压缩 Codex 上下文，保留会话', category: '会话', usage: '/compact' },
  { id: 'context', name: '/context', description: '查看当前上下文用量', category: '会话', usage: '/context' },
  { id: 'implement', name: '实现功能', description: '实现新功能', category: '开发', usage: 'Implement the requested feature' },
  { id: 'review', name: '代码审查', description: '审查代码变更', category: '审查', usage: 'Review the code changes' },
  { id: 'refactor', name: '重构', description: '重构代码', category: '开发', usage: 'Refactor the code for better quality' },
  { id: 'test', name: '写测试', description: '编写测试用例', category: '开发', usage: 'Write tests' },
  { id: 'fix', name: '修复Bug', description: '修复问题', category: '开发', usage: 'Fix the bug' },
  { id: 'explain', name: '解释代码', description: '解释代码逻辑', category: '分析', usage: 'Explain this code' }
];

// Mimo 命令定义
const MIMO_COMMANDS: CommandDef[] = [
  { id: 'implement', name: '实现功能', description: '实现新功能', category: '开发', usage: 'Implement the requested feature' },
  { id: 'review', name: '代码审查', description: '审查代码变更', category: '审查', usage: 'Review the code changes' },
  { id: 'refactor', name: '重构', description: '重构代码', category: '开发', usage: 'Refactor the code for better quality' },
  { id: 'test', name: '写测试', description: '编写测试用例', category: '开发', usage: 'Write tests' },
  { id: 'fix', name: '修复Bug', description: '修复问题', category: '开发', usage: 'Fix the bug' },
  { id: 'explain', name: '解释代码', description: '解释代码逻辑', category: '分析', usage: 'Explain this code' },
  { id: 'continue', name: '继续上次', description: '继续上次的对话', category: '会话', usage: 'Continue from our last conversation' }
  // { id: 'goal', name: '/goal', description: '设置当前工作目标', category: '会话', usage: '/goal ' } // 隐藏：目标监控功能暂不完善
];

// 按 agentType 获取命令列表（固定列表，启动时不再探测 Claude CLI）
function getCommandsForAgent(agentType: AgentType): CommandDef[] {
  switch (agentType) {
    case 'claude-code':
      return CLAUDE_COMMANDS;
    case 'opencode':
      return OPENCODE_COMMANDS;
    case 'codex':
      return CODEX_COMMANDS;
    case 'mimo':
      return MIMO_COMMANDS;
    default:
      return CLAUDE_COMMANDS;
  }
}

function clearModelCache(): void {
  _opencodeModelsCache = null;
  _opencodeModelsCacheTime = 0;
}

export {
  CLAUDE_COMMANDS,
  OPENCODE_COMMANDS,
  CODEX_COMMANDS,
  MIMO_COMMANDS,
  PERMISSION_MODES,
  MODELS,
  EFFORT_LEVELS,
  getModelsForAgent,
  getModesForAgent,
  getEffortsForAgent,
  getCommandsForAgent,
  clearModelCache
};
