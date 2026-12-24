#!/usr/bin/env node
// ============================================================
// create-aalis — 在新目录脚手架一个可运行的独立 Aalis 项目（纯 npm）
//
//   npm create aalis@latest my-bot                → 交互：对话模型、接入平台、要不要长期语义记忆
//   npm create aalis@latest my-bot -- --advanced  → 另问模板档、记忆后端、embedding 与向量库
//   npm create aalis@latest my-bot -- --yes       → 非交互：上面几问全取默认
//   npm create aalis@latest my-bot -- --tier minimal --no-install
//   npm create aalis@latest my-bot -- --yes --lang zh-CN,en → 指定 Aalis 的语言列表（安装界面也按它显示）
//   npm create aalis@latest my-bot -- --yes --channel beta → 各包装 beta、rc 与正式版里最新的（不给时装各包 latest 标签上的）
//
// 产出一个独立项目目录：package.json（依赖 @aalis/core + @aalis/runtime + 所选插件）、
// index.mjs（一行 start 启动）、数据目录 data/（aalis.config.yaml 与 secrets.yaml）、README、.gitignore，装了 WebUI 服务的
// 再依赖终端客户端（npm run aalis 调它的 aalis 命令）；随后自动 npm install，失败时按 npm 的报错写明是哪一类、怎么修。
// 启动：cd my-bot && npm start。
//
// 默认装 standard 档的常用一套；本机有 Ollama（认 OLLAMA_HOST）时对话模型默认用它，零 key 可用。
// 所选插件即写入 dependencies，由 @aalis/runtime 的 node_modules 加载器在启动时发现并加载。
// 终端里的文字取自本包的字典（中文、英文），按系统语言或 --lang 显示；生成的文件按安装界面的语言写。
// ============================================================

import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { arch, argv, cwd, env, exit, platform, stderr, stdin, stdout, version } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  matchLanguage,
  normalizeLanguages,
  resolveText,
  selfName,
  TextError,
  type TextRef,
  textLines,
  textOf,
} from '@aalis/schema-i18n';
import { compareVersions, versionMaturity } from '@aalis/util-dep-spec';
import { t } from './texts.js';

/** 模板档：bare 只有 core 与 runtime，full 为全部官方插件 */
type Tier = 'bare' | 'minimal' | 'standard' | 'full';

// 基础设施 + agent 套件：minimal 起步的自洽依赖闭包（网关路由 → 指令/agent →
// 会话 → 权限 → 消息归档 + 跨会话历史）。会话服务提供会话协议与审批：没有它，需要确认的工具调用一律被拒。
// 对话模型、平台与记忆后端由提问选。事件、钩子与贡献点由插件提供（core 不内置），
// gateway / agent / 指令等都 required 它们，缺了整个机器人挂起，故排在最前。多语言让各出口按读者的语言显示，没装时一律显示原文。
// 网络服务给各插件的出站连接选出口、判不可信的目标。
export const MINIMAL_BASE = [
  '@aalis/plugin-events',
  '@aalis/plugin-hooks',
  '@aalis/plugin-contributions',
  '@aalis/plugin-i18n',
  '@aalis/plugin-storage-local',
  '@aalis/plugin-process-local',
  '@aalis/plugin-network',
  '@aalis/plugin-gateway',
  '@aalis/plugin-commands',
  '@aalis/plugin-flow-control',
  '@aalis/plugin-agent',
  '@aalis/plugin-tools',
  '@aalis/plugin-prompt-budget',
  '@aalis/plugin-authority',
  '@aalis/plugin-session-manager',
  '@aalis/plugin-session-settings',
  '@aalis/plugin-session-server',
  '@aalis/plugin-message-archive',
  '@aalis/plugin-memory-history',
];

// standard 在 minimal 之上增加的常用能力（人设 / 记忆增强 / 常用工具 / 调度套件 / 技能、用户技能与用户工具 / 会话增强 / 诊断）。
// 平台与语义记忆由提问选；联网搜索要 key，默认不装，需要时在插件市场装（full 档带它）。
// 触及按一次工具调用签发凭据（这次调用能碰本机的什么），与系统工具同在这一档；隔离执行的 OS 沙箱也在这一档。
// 聊天审批让 IM 的群与私聊里能批的人在那个窗口里批准那里发起的事，没选 IM 平台时它不接入。
// 数据目录里的插件把 self/custom-plugins 下的插件包交给宿主装载，与人设、技能同在这一档。
const STANDARD_EXTRA = [
  '@aalis/plugin-persona',
  '@aalis/plugin-memory-summary',
  '@aalis/plugin-user-profile',
  '@aalis/plugin-user-relation',
  '@aalis/plugin-file-reader',
  '@aalis/plugin-tool-system',
  '@aalis/plugin-reach',
  '@aalis/plugin-sandbox-os',
  '@aalis/plugin-tool-search',
  '@aalis/plugin-media',
  '@aalis/plugin-scheduler',
  '@aalis/plugin-cron-engine',
  '@aalis/plugin-trigger-policy',
  '@aalis/plugin-todo-list',
  '@aalis/plugin-checkpoint',
  '@aalis/plugin-skills',
  '@aalis/plugin-custom-skills',
  '@aalis/plugin-custom-tools',
  '@aalis/plugin-custom-plugins',
  '@aalis/plugin-subagent',
  '@aalis/plugin-tool-session',
  '@aalis/plugin-doctor',
  '@aalis/plugin-mcp-client',
  '@aalis/plugin-chat-approval',
];

/** 终端里显示的文字：字典里的句子按显示语言渲染，品牌名、包名与命令这类原样 */
type Shown = string | TextRef;

/** 按显示语言取字符串 */
function shown(text: Shown, language: UiLanguage): string {
  return typeof text === 'string' ? text : resolveText(text, [language]);
}

/** 一个选项：插件包名（模板档的选项是档名）与终端里显示的说明 */
export interface Option {
  name: string;
  label: Shown;
}

const DEEPSEEK = '@aalis/plugin-llm-deepseek';
const OLLAMA_LLM = '@aalis/plugin-llm-ollama';
const OPENAI_EMBEDDING = '@aalis/plugin-embedding-openai';
const OLLAMA_EMBEDDING = '@aalis/plugin-embedding-ollama';
const SQLITE = '@aalis/plugin-memory-sqlite';
const FLAT = '@aalis/plugin-vectorstore-flat';
const LANCEDB = '@aalis/plugin-vectorstore-lancedb';
const WEBUI = '@aalis/plugin-webui-server';
/** 语义记忆：向量记忆加一个 embedding 提供者与一个向量库 */
const SEMANTIC_MEMORY = '@aalis/plugin-memory-vector';
/** 语义记忆用 Ollama Embedding 时的模型：那个插件的默认值 */
const OLLAMA_EMBEDDING_MODEL = 'nomic-embed-text';

/** 对话模型：单选，多装几个以后在插件市场装 */
export const CHAT_MODELS: Option[] = [
  { name: DEEPSEEK, label: 'DeepSeek' },
  { name: '@aalis/plugin-llm-openai', label: 'OpenAI' },
  { name: '@aalis/plugin-llm-anthropic', label: 'Claude' },
  { name: OLLAMA_LLM, label: t('localNoKey', { name: 'Ollama' }) },
];

export const PLATFORMS: Option[] = [
  { name: WEBUI, label: t('platformWebui') },
  { name: '@aalis/plugin-adapter-onebot', label: t('platformOnebot') },
];
const DEFAULT_PLATFORMS = [WEBUI];

export const MEMORY_BACKENDS: Option[] = [
  { name: SQLITE, label: t('memorySqlite') },
  { name: '@aalis/plugin-memory-inmemory', label: t('memoryInMemory') },
  { name: '@aalis/plugin-memory-mongodb', label: t('memoryMongodb') },
  { name: '@aalis/plugin-memory-files', label: t('memoryFiles') },
];

export const EMBEDDINGS: Option[] = [
  { name: OPENAI_EMBEDDING, label: 'OpenAI Embedding' },
  { name: OLLAMA_EMBEDDING, label: t('localNoKey', { name: 'Ollama Embedding' }) },
];

export const VECTORSTORES: Option[] = [
  { name: FLAT, label: t('vectorstoreFlat') },
  { name: LANCEDB, label: t('vectorstoreLancedb') },
];

const TIER_OPTIONS: Array<{ name: Tier; label: TextRef }> = [
  { name: 'bare', label: t('tierBare') },
  { name: 'minimal', label: t('tierMinimal') },
  { name: 'standard', label: t('tierStandard') },
  { name: 'full', label: t('tierFull') },
];

// ── 语言 ──────────────────────────────────────────────────

/** 安装界面的语言：本包字典有的语言（原文与译文） */
const UI_LANGUAGES = ['zh-CN', 'en'] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];

/** 第一方插件提供的语言：第一方字典都是原文 zh-CN、带 en */
const FIRST_PARTY_LANGUAGES = ['zh-CN', 'en'];

/** 按读者语言显示的插件：这批插件里有它时才排语言列表、写它的配置段 */
const I18N = '@aalis/plugin-i18n';

/**
 * 识别系统语言：Node 的 Intl 默认 locale（跟 LANG），规范化；认不出（und）时按 en-US。
 * 建项目时取一次：安装界面的语言、默认的语言列表与找语言包都按它
 */
export function systemLanguage(): string {
  const [tag] = normalizeLanguages([Intl.DateTimeFormat().resolvedOptions().locale]);
  return tag === undefined || tag.split('-')[0] === 'und' ? 'en-US' : tag;
}

/** --lang 的值：逗号分隔的语言列表，每项是认得的语言标签（判据同 plugin-i18n），规范化、去重；不合法时写明是哪一项 */
export function parseLanguages(raw: string): { ok: true; languages: string[] } | { ok: false; error: TextRef } {
  const languages: string[] = [];
  for (const item of raw.split(',').map(part => part.trim())) {
    const [tag] = normalizeLanguages([item]);
    if (tag === undefined) return { ok: false, error: t('badLanguage', { item }) };
    if (!languages.includes(tag)) languages.push(tag);
  }
  return { ok: true, languages };
}

/** 安装界面的语言：语言列表里第一个本包字典有的语言，都没有时按系统语言，再没有时为英文 */
export function uiLanguage(system: string, languages: readonly string[] = []): UiLanguage {
  const at = matchLanguage([...languages, system], UI_LANGUAGES);
  return at === undefined ? 'en' : UI_LANGUAGES[at];
}

// 要密钥的插件与它的键：配置里写成空项，让改配置文件的人看得到填在哪，结尾的「下一步」点名它们。提问不问密钥，
// 由用户在 WebUI 或 data/aalis.config.yaml 里填（data/ 不入库，见 .gitignore），启动时宿主把密钥移进
// secrets.yaml、配置里换成引用。不走 `.env` + `${VAR}` 插值：配置文件本身已被 ignore，那一层纯属多余。
const KNOWN_CONFIG: Record<string, string[]> = {
  [DEEPSEEK]: ['apiKey'],
  '@aalis/plugin-llm-openai': ['apiKey'],
  '@aalis/plugin-llm-anthropic': ['apiKey'],
  [OPENAI_EMBEDDING]: ['apiKey'],
  '@aalis/plugin-websearch-serper': ['apiKey'],
  '@aalis/plugin-image-generation': ['apiKey'],
};

/** minimal 与 standard 档里选的插件 */
export interface Picks {
  chat: string;
  platforms: string[];
  memory: string;
  /** 语义记忆（只在 standard 档）：不要时没有 */
  semantic?: { embedding: string; vectorstore: string };
}

/** 装哪些插件：full 档另带实时查到的官方插件（查不到为 null，回退离线表） */
type Plan =
  | { tier: 'bare' }
  | { tier: 'full'; catalog: string[] | null }
  | { tier: 'minimal' | 'standard'; picks: Picks };

const semanticFor = (local: boolean) => ({ embedding: local ? OLLAMA_EMBEDDING : OPENAI_EMBEDDING, vectorstore: FLAT });

/** 各问的默认答案（--yes、--tier 与回车）：探到 Ollama 时对话模型与语义记忆都用它，否则 DeepSeek、不装语义记忆 */
export function defaultPicks(tier: 'minimal' | 'standard', ollama: boolean): Picks {
  const picks: Picks = { chat: ollama ? OLLAMA_LLM : DEEPSEEK, platforms: [...DEFAULT_PLATFORMS], memory: SQLITE };
  if (tier === 'standard' && ollama) picks.semantic = semanticFor(ollama);
  return picks;
}

/**
 * 逐项提问：对话模型、接入平台、要不要语义记忆（standard 档）；advanced 另问记忆后端、embedding 与向量库。只问装哪些插件，
 * 密钥、地址这类设置在 WebUI 或配置文件里填。没有 LanceDB 预编译件的平台不列它
 */
export async function askPicks(
  p: Prompter,
  o: { tier: 'minimal' | 'standard'; advanced: boolean; ollama: boolean; lancedb: boolean },
): Promise<Picks> {
  const { chat, platforms, memory, semantic } = defaultPicks(o.tier, o.ollama);
  const picks: Picks = {
    chat: (await p.choose(t('chatTitle'), CHAT_MODELS, chat)).name,
    platforms: await p.chooseMany(t('platformsTitle'), PLATFORMS, platforms),
    memory: o.advanced ? (await p.choose(t('memoryTitle'), MEMORY_BACKENDS, memory)).name : memory,
  };
  if (o.tier === 'standard' && (await p.confirm(t('semanticQuestion'), semantic !== undefined))) {
    picks.semantic = semantic ?? semanticFor(picks.chat === OLLAMA_LLM);
    if (o.advanced) {
      const stores = VECTORSTORES.filter(v => o.lancedb || v.name !== LANCEDB);
      picks.semantic.embedding = (await p.choose(t('embeddingTitle'), EMBEDDINGS, picks.semantic.embedding)).name;
      picks.semantic.vectorstore = (await p.choose(t('vectorstoreTitle'), stores, picks.semantic.vectorstore)).name;
    }
  }
  return picks;
}

/** @lancedb/lancedb 带预编译件的平台（它 optionalDependencies 里的平台包）：别的平台装上也无法启动 */
const LANCEDB_PLATFORMS = new Set(['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']);

export function lancedbSupported(os: string, cpu: string): boolean {
  return LANCEDB_PLATFORMS.has(`${os}-${cpu}`);
}

/** 要装的插件：档的基础集加所选，再带上伴生包。lancedb 为 false 时 full 档也不装 LanceDB */
export function pluginSet(plan: Plan, lancedb: boolean): Set<string> {
  const set = new Set<string>();
  if (plan.tier === 'full') {
    const options = [CHAT_MODELS, PLATFORMS, MEMORY_BACKENDS, EMBEDDINGS, VECTORSTORES].flat().map(o => o.name);
    for (const name of [...MINIMAL_BASE, ...STANDARD_EXTRA, SEMANTIC_MEMORY, ...options]) set.add(name);
    for (const name of plan.catalog ?? STATIC_OTHERS) set.add(name);
    if (!lancedb) set.delete(LANCEDB);
  } else if (plan.tier !== 'bare') {
    const { picks } = plan;
    for (const name of [...MINIMAL_BASE, picks.chat, ...picks.platforms, picks.memory]) set.add(name);
    if (plan.tier === 'standard') {
      for (const name of STANDARD_EXTRA) set.add(name);
      if (picks.semantic) for (const name of [SEMANTIC_MEMORY, ...Object.values(picks.semantic)]) set.add(name);
    }
  }
  // 选了 WebUI 后端就自动带上前端 + 安装引擎：
  // - webui-client：webui-server 仅托管前端静态资源，自身不含；缺它会 404
  //   「请安装 webui-client 插件」。它非运行时插件（无 apply），装上即被自动发现挂载。
  // - package-manager：为市场页提供安装服务，webui-server 只声明可选的服务依赖。
  if (set.has(WEBUI)) {
    set.add('@aalis/plugin-webui-client');
    set.add('@aalis/plugin-package-manager');
  }
  return set;
}

// ── Ollama ──────────────────────────────────────────────

/** 没设 OLLAMA_HOST 时探的地址 */
const OLLAMA_DEFAULT = 'http://127.0.0.1:11434';

/**
 * OLLAMA_HOST（Ollama 自己的地址变量）→ 完整地址；没设返回 undefined，协议不是 http、https 或拼不成地址时抛错写明怎么改。
 * 解析照 Ollama 的：两端的空白与引号去掉；不写协议按 http、默认端口 11434（只写 `ollama.com` 的是 https 的 ollama.com:443），
 * 写了小写的 http:// 或 https:// 的默认端口是 80、443（大写的协议名照样认，默认端口仍是 11434）；第一个 `/` 之前是主机与
 * 端口，之后是路径；主机与端口拆不开时整串是主机（去掉两端方括号后是 IP 的按 IP）、用默认端口；主机为空的连本机；端口不是
 * 0 至 65535 的整数时用默认端口。
 */
export function ollamaHost(raw: string | undefined): string | undefined {
  const value = raw
    ?.trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!value) return undefined;
  const cut = value.indexOf('://');
  let scheme = 'http';
  let rest = value;
  let defaultPort = '11434';
  if (cut >= 0) {
    scheme = value.slice(0, cut);
    rest = value.slice(cut + 3);
    if (scheme === 'http') defaultPort = '80';
    if (scheme === 'https') defaultPort = '443';
  } else if (value === 'ollama.com') {
    scheme = 'https';
    rest = 'ollama.com:443';
  }
  const slash = rest.indexOf('/');
  const hostport = slash < 0 ? rest : rest.slice(0, slash);
  // 拆主机与端口：最后一个冒号之后是端口；主机带方括号时括号里可以有冒号，不带时不能有；别处不能有方括号
  const split = /^(?:\[([^[\]]*)\]|([^:[\]]*)):([^:[\]]*)$/.exec(hostport);
  const bare = hostport.replace(/^[[\]]+|[[\]]+$/g, '');
  const host = (split ? (split[1] ?? split[2]) : isIP(bare) ? bare : hostport) || '127.0.0.1';
  const port = split?.[3] ?? '';
  const valid = /^[+-]?\d+$/.test(port) && Number(port) >= 0 && Number(port) <= 65535;
  const url = URL.parse(
    `${scheme}://${host.includes(':') ? `[${host}]` : host}:${valid ? port : defaultPort}${slash < 0 ? '' : rest.slice(slash)}`,
  );
  if (!url || !/^https?$/i.test(scheme)) throw new TextError(t('badOllamaHost', { value }));
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function requestSignal(ms: number, cancel?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return cancel ? AbortSignal.any([timeout, cancel]) : timeout;
}

interface OllamaProbe {
  base: string;
  /** 已拉的模型名，如 qwen3:8b */
  models: string[];
  /** 其中有对话模型 */
  chat: boolean;
}

/**
 * 探一下 Ollama：请求 /api/tags，1 秒拿不到像样的回应就当没有；同一个 1 秒里再逐个查 /api/show 报的能力。有没有对话模型与
 * Ollama 对话模型插件同一判据：能力里没有 completion 的（嵌入模型）不算，查不到能力的照对话模型算
 */
export async function probeOllama(base: string, cancel?: AbortSignal): Promise<OllamaProbe | null> {
  const signal = requestSignal(1000, cancel);
  try {
    const r = await fetch(`${base}/api/tags`, { signal });
    if (!r.ok) return null;
    const body = (await r.json()) as { models?: unknown };
    if (!Array.isArray(body.models)) return null;
    const models = body.models.map(m => (m as { name?: unknown }).name).filter(n => typeof n === 'string');
    const capabilities = await Promise.all(models.map(model => ollamaCapabilities(base, model, signal)));
    return { base, models, chat: capabilities.some(caps => !caps?.length || caps.includes('completion')) };
  } catch {
    return null;
  }
}

/** 一个模型在 /api/show 里报的能力；查不到时为 undefined */
async function ollamaCapabilities(base: string, model: string, signal: AbortSignal): Promise<unknown[] | undefined> {
  try {
    const r = await fetch(`${base}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      signal,
    });
    if (!r.ok) return undefined;
    const body = (await r.json()) as { capabilities?: unknown };
    return Array.isArray(body.capabilities) ? body.capabilities : undefined;
  } catch {
    return undefined;
  }
}

/** 用到 Ollama 时启动前要拉的模型（命令带说明）：探不到时不知道里面有什么，照样提示 */
export function ollamaSteps(picks: Picks, probe: OllamaProbe | null): TextRef[] {
  const models = probe?.models ?? [];
  const steps: TextRef[] = [];
  if (picks.chat === OLLAMA_LLM && !probe?.chat) steps.push(t('pullChat'));
  if (
    picks.semantic?.embedding === OLLAMA_EMBEDDING &&
    !models.some(m => m === OLLAMA_EMBEDDING_MODEL || m.startsWith(`${OLLAMA_EMBEDDING_MODEL}:`))
  ) {
    steps.push(t('pullEmbedding', { model: OLLAMA_EMBEDDING_MODEL }));
  }
  return steps;
}

// ── live 插件目录（full 档枚举） ────────────
//
// 搜索走官方源（keyword:aalis-plugin，同市场页约定）；npm 镜像（淘宝等）多不支持
// search API，故这里固定官方源、可 --registry 覆盖。生成项目的 npm install 仍用
// 用户自己的 npm 配置（与此解耦）。离线/失败回退到静态 STATIC_OTHERS。
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const registryBase = (registry: string) => registry.replace(/\/+$/, '') || DEFAULT_REGISTRY;
const AALIS_KEYWORD = 'aalis-plugin';

/**
 * 装进依赖、但不是「可加载插件」的伴生包。
 *
 * webui-client 带的是 `aalis-interface` 关键词（纯前端静态资源，无 apply），
 * 加载器不加载静态资源包，插件计数也排除它。
 */
const NON_PLUGIN_COMPANIONS = new Set(['@aalis/plugin-webui-client']);

/** 依赖集里真正会被加载器发现的插件数 */
export function countPlugins(enabled: Iterable<string>): number {
  let n = 0;
  for (const pkg of enabled) if (!NON_PLUGIN_COMPANIONS.has(pkg)) n++;
  return n;
}

// 离线回退：已发布、但不在基础集与各问选项里的其他官方插件。
const STATIC_OTHERS = [
  'asr-openai',
  'asr-whisper-cpp',
  'draw',
  'image-generation',
  'image-sender',
  'llm-openai-account',
  'maimai',
  'mcp-server',
  'office',
  'okx-trading',
  'publish-cloudflare',
  'publish-review',
  'tool-browser',
  'tool-math',
  'tool-onebot',
  'trigger-laya',
  'usage-stats',
  'websearch-serper',
].map(s => `@aalis/plugin-${s}`);

/** 检索结果里的一个包 */
interface Found {
  package: { name: string; keywords?: string[] };
}

function namesWithKeyword(objects: Found[], keyword: string): string[] {
  return objects.filter(o => o.package.keywords?.includes(keyword)).map(o => o.package.name);
}

/** full 档只枚举官方功能插件，系统沙箱随模板安装。 */
export function toPluginCatalog(objects: Found[]): string[] {
  return namesWithKeyword(objects, AALIS_KEYWORD).filter(
    name => name.startsWith('@aalis/') && !/^@aalis\/plugin-(code-)?sandbox-/.test(name),
  );
}

// ── 输入校验（纯函数，便于单测；交互层在出错时重问而非静默吞）──────────

/**
 * 解析「序号选择」输入：兼容逗号或空格分隔（"1,2" / "1, 2" / "1 2" 等价）。
 * 严格校验——任何非纯数字 token、越界、重复、或 exclusive 多选都返回 ok:false + 可读错误，
 * 由调用方重问；不做 parseInt 宽容 + filter 静默丢弃坏输入。
 * 空串视为 ok:[]（「空=默认/不选」的语义由调用方决定）。
 */
export function parseIndexSelection(
  raw: string,
  count: number,
  mode: 'multi' | 'exclusive',
): { ok: true; indices: number[] } | { ok: false; error: TextRef } {
  const tokens = raw.match(/[^\s,]+/g) ?? (raw.trim() ? [raw] : []);
  const indices: number[] = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return { ok: false, error: t('badToken', { token }) };
    const n = Number.parseInt(token, 10);
    if (n < 1 || n > count) return { ok: false, error: t('outOfRange', { n, count }) };
    if (indices.includes(n)) return { ok: false, error: t('duplicate', { n }) };
    indices.push(n);
  }
  if (mode === 'exclusive' && indices.length > 1) return { ok: false, error: t('singleChoice') };
  return { ok: true, indices };
}

/** 解析 yes/no 输入：空=默认；y/yes/true/1=真；n/no/false/0=假；其余=null（调用方重问）。与 create-aalis-plugin 的一致 */
export function parseYesNo(ans: string, def: boolean): boolean | null {
  const a = ans.trim().toLowerCase();
  if (a === '') return def;
  if (['y', 'yes', 'true', '1'].includes(a)) return true;
  if (['n', 'no', 'false', '0'].includes(a)) return false;
  return null;
}

type ValidationResult = { ok: true } | { ok: false; error: TextRef };

/**
 * 校验是否为合法 npm 包名（生成项目/插件的 package.json `name`）。覆盖 npm 核心规则的常见子集：
 * 全小写、≤214 字符、无空格、不以 . 或 _ 开头、仅 url-safe 字符、可选 @scope/ 前缀。
 * 只用宽松正则（放行 MyBot / 全点名等）或只查非空不够，会生成无法 install/publish 的名字。
 */
export function validateNpmName(name: string): ValidationResult {
  if (!name) return { ok: false, error: t('nameEmpty') };
  if (name.length > 214) return { ok: false, error: t('nameTooLong') };
  if (/\s/.test(name)) return { ok: false, error: t('nameSpace') };
  if (name !== name.toLowerCase()) return { ok: false, error: t('nameUppercase') };
  if (name === 'node_modules' || name === 'favicon.ico') return { ok: false, error: t('reservedName') };
  let pkg = name;
  if (name.startsWith('@')) {
    const m = name.match(/^@([^/]+)\/(.+)$/);
    if (!m) return { ok: false, error: t('scopeFormat') };
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(m[1])) return { ok: false, error: t('scopeInvalid', { scope: m[1] }) };
    pkg = m[2];
  }
  if (/^[._]/.test(pkg)) return { ok: false, error: t('nameLeadingDot') };
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(pkg)) return { ok: false, error: t('nameChars') };
  return { ok: true };
}

/** 最低 Node 版本：从这一版起，默认记忆后端用的 node:sqlite 不再打印实验特性警告。生成的项目同样写进 engines。 */
const MIN_NODE = '24.15.0';

/** 当前 Node（`process.version`，如 v24.15.0）够不够新；不够时写明需要的版本、当前版本与文档站升级一节的地址。 */
export function checkNodeVersion(current: string): ValidationResult {
  if (compareVersions(current.slice(1), MIN_NODE)! >= 0) return { ok: true };
  return {
    ok: false,
    error: textLines([
      t('nodeTooOld', { need: MIN_NODE, current }),
      t('upgradeNode', { url: `${DOCS}/guide/first-run#upgrade-node` }),
    ]),
  };
}

// ── 终端提问 ──────────────────────────────────────────────

/** 终端提问：坏输入说明原因后重问，不静默接受。提问、选项与提示按 language 显示 */
export interface Prompter {
  /** 从第一问持续到答案收齐，包含问题之间的检索 */
  readonly signal?: AbortSignal;
  /** 显示语言：选完安装界面的语言后改成那一种 */
  language: UiLanguage;
  text(question: Shown, def: string, validate: (value: string) => ValidationResult): Promise<string>;
  /** 单选：回车取 def */
  choose<T extends Option>(title: Shown, options: readonly T[], def: string): Promise<T>;
  /** 多选，返回所选的 name：回车取 defs */
  chooseMany(title: Shown, options: readonly Option[], defs: readonly string[]): Promise<string[]>;
  /** 排序，返回全部 name：输入的序号排在前面，没输入的照原顺序接在后面（只排序不删除）；回车照原顺序 */
  order(title: Shown, options: readonly Option[]): Promise<string[]>;
  confirm(question: Shown, def: boolean): Promise<boolean>;
  close(): void;
}

export function createPrompter(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  language: UiLanguage,
): Prompter {
  // 按终端模式读键（交互只在 stdin 是终端时进来）：输出被重定向时 Ctrl+C 也由提问收下，见 main 的已取消
  const rl = createInterface({ input, output, terminal: true });
  const controller = new AbortController();
  const { signal } = controller;
  rl.on('SIGINT', () => controller.abort());
  const show = (text: Shown) => shown(text, prompter.language);
  const say = (line: Shown) => output.write(`${show(line)}\n`);
  const ask = async (question: Shown) => {
    const answer = await rl.question(show(question), { signal });
    // 回车和 Ctrl+C 可以在同一批输入里到达
    signal.throwIfAborted();
    return answer.trim();
  };
  const warn = (error: TextRef) => say(t('warning', { error }));

  /** 列出选项，按序号读一组；坏输入说明原因后重问 */
  async function pick<T extends Option>(
    title: Shown,
    options: readonly T[],
    mode: 'multi' | 'exclusive',
    prompt: Shown,
  ): Promise<T[] | undefined> {
    say(`\n${show(t('optionsTitle', { title }))}`);
    for (const [i, o] of options.entries()) say(`  ${i + 1}. ${show(o.label)}`);
    while (true) {
      const raw = await ask(prompt);
      if (raw === '') return undefined;
      const r = parseIndexSelection(raw, options.length, mode);
      if (r.ok) return r.indices.map(i => options[i - 1]);
      warn(r.error);
    }
  }

  async function select<T extends Option>(
    title: Shown,
    options: readonly T[],
    mode: 'multi' | 'exclusive',
    defs: readonly string[],
  ): Promise<T[]> {
    const defaults = options.filter(o => defs.includes(o.name));
    const shownDefaults = defaults.map(o => options.indexOf(o) + 1).join(',');
    const prompt = t(mode === 'exclusive' ? 'chooseOne' : 'chooseMany', { shown: shownDefaults });
    return (await pick(title, options, mode, prompt)) ?? defaults;
  }

  const prompter: Prompter = {
    signal,
    language,
    async text(question, def, validate) {
      while (true) {
        const value = (await ask(`${show(question)} (${def}): `)) || def;
        const r = validate(value);
        if (r.ok) return value;
        warn(r.error);
      }
    },
    choose: async (title, options, def) => (await select(title, options, 'exclusive', [def]))[0],
    chooseMany: async (title, options, defs) => (await select(title, options, 'multi', defs)).map(o => o.name),
    async order(title, options) {
      const first = (await pick(title, options, 'multi', t('orderPrompt'))) ?? [];
      return [...first, ...options.filter(o => !first.includes(o))].map(o => o.name);
    },
    async confirm(question, def) {
      while (true) {
        const r = parseYesNo(await ask(`${show(question)} (${def ? 'Y/n' : 'y/N'}): `), def);
        if (r !== null) return r;
        warn(t('yesOrNo'));
      }
    },
    close: () => rl.close(),
  };
  return prompter;
}

// ── 版本 ──────────────────────────────────────────────────

/** 按关键词检索源上的包；失败返回 null */
async function search(registry: string, keyword: string, cancel?: AbortSignal): Promise<Found[] | null> {
  try {
    const base = registryBase(registry);
    const size = 100;
    const url = `${base}/-/v1/search?text=${encodeURIComponent(`keywords:${keyword}`)}&size=${size}`;
    const signal = requestSignal(8000, cancel);
    const found = new Map<string, Found>();
    let offset = 0;
    let total: number | undefined;
    for (;;) {
      const before = found.size;
      const r = await fetch(`${url}&from=${offset}`, { signal });
      if (!r.ok) return null;
      const page = (await r.json()) as { objects?: unknown; total?: number } | null;
      if (!Array.isArray(page?.objects)) return null;
      for (const entry of page.objects) {
        const pkg = entry?.package;
        if (typeof pkg?.name !== 'string' || !validateNpmName(pkg.name).ok) return null;
        if (
          pkg.keywords !== undefined &&
          (!Array.isArray(pkg.keywords) || !pkg.keywords.every((word: unknown) => typeof word === 'string'))
        )
          return null;
        found.set(pkg.name, entry);
      }
      if (page.total !== undefined) {
        if (!Number.isSafeInteger(page.total) || page.total < found.size) return null;
        total = page.total;
      }
      // 页间可能重叠：按原始条数翻页，按不同包名计数。没给总数时以不足一页为末页。
      if (total === undefined ? page.objects.length < size : found.size === total) return [...found.values()];
      if (found.size === before) return null;
      offset += page.objects.length;
    }
  } catch {
    return null;
  }
}

/** 实时查 npm 的 aalis-plugin 目录；失败返回 null（调用方回退静态表）。 */
async function fetchCatalog(registry: string, cancel?: AbortSignal): Promise<string[] | null> {
  const objects = await search(registry, AALIS_KEYWORD, cancel);
  return objects && toPluginCatalog(objects);
}

/**
 * 按语言找语言包：关键词 aalis-lang-<小写标签>，先按完整标签、再按基础语言（ja-JP 先找 aalis-lang-ja-jp，再找 aalis-lang-ja），
 * 只收确实带这个关键词的包。回找到的包名与关键词对应的语言，没找到时包名为空；检索失败回 null
 */
async function findLanguagePacks(
  registry: string,
  tag: string,
  cancel?: AbortSignal,
): Promise<{ language: string; names: string[] } | null> {
  const base = new Intl.Locale(tag).language;
  for (const language of tag === base ? [tag] : [tag, base]) {
    const keyword = `aalis-lang-${language.toLowerCase()}`;
    const found = await search(registry, keyword, cancel);
    if (!found) return null;
    const names = namesWithKeyword(found, keyword);
    if (names.length > 0) return { language, names };
  }
  return { language: tag, names: [] };
}

/** 没找到语言包时的提示：检索失败写连不上；源是官方源时只说没有，别的源另提示它可能不支持检索 */
export function packSearchMiss(registry: string, failed: boolean, language: { name: string; tag: string }): TextRef {
  if (failed) return t('packSearchFailed', { registry, ...language });
  const official = registryBase(registry) === DEFAULT_REGISTRY;
  return t(official ? 'packSearchEmpty' : 'packSearchEmptyMirror', { registry, ...language });
}

/**
 * 源上的版本号写法：主.次.修订，可带 `-` 加点分的预发布号（如 0.24.0-beta.2）。npm 发布时把版本号规整成这样（去掉构建号），
 * 别的写法（带构建号、前缀 v、范围）不认
 */
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * 查 {registry}/{pkg}/{tag}，即这个标签指向的版本；源上没有这个标签（回 404）时返回 null。查询本身失败时抛错：连不上、超时、
 * 回别的非 2xx，或回的内容不合格式（不是 JSON、版本号认不出写法，见 VERSION）
 */
async function fetchTagVersion(registry: string, pkg: string, tag: string): Promise<string | null> {
  const base = registryBase(registry);
  const r = await fetch(`${base}/${pkg}/${tag}`, { signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()) as { version?: unknown };
  if (typeof j.version !== 'string' || j.version.length > 256) throw new Error('no version string');
  const match = VERSION.exec(j.version);
  if (
    !match ||
    [match[1], match[2], match[3], ...(match[4]?.split('.') ?? [])].some(
      part => /^\d+$/.test(part) && (/^0\d/.test(part) || !Number.isSafeInteger(Number(part))),
    )
  )
    throw new Error(`unrecognized version ${j.version}`);
  return j.version;
}

/** `--channel` 的取值，从成熟的排起：预发布的成熟度是 alpha < beta < rc，都低于正式版 */
const CHANNELS = ['rc', 'beta', 'alpha'] as const;
type Channel = (typeof CHANNELS)[number];

/** `--channel` 的值，与 `--tier` 一样不分大小写：没给时为 undefined，认不出时抛出写明可选值的错误 */
export function parseChannel(value: string | undefined): Channel | undefined {
  if (value === undefined) return undefined;
  const channel = CHANNELS.find(name => name === value.toLowerCase());
  if (!channel) throw new TextError(t('unknownChannel', { channel: value }));
  return channel;
}

/**
 * 逐包解析写入生成项目 package.json 的版本范围：一律实时查源上的标签（{registry}/{pkg}/<标签>）。检索结果只用来列出有哪些插件，
 * 它带的版本来自搜索索引，发布后可能还是旧的，写进 `^<旧版>` 会把项目锁在旧次版本上。
 * 没给渠道时只查 latest 标签，取它指的那一版：发布者挂在 latest 上的，就是给不选渠道的人装的。给了渠道时另查成熟度不低于它的
 * 那几个标签，在 latest 与这几个标签指的版本里只取成熟度不低于它的（latest 指着更不成熟的版本时也不取），取按 semver 最高的那个；
 * 成熟度按 versionMaturity 判：看预发布号的第一段（不分大小写），正式版最高，第一段不是 rc、beta、alpha 的认不出、不取。
 * 源上没有的标签算没取到。有一个标签查询本身失败（见 fetchTagVersion）的包不按查到的部分选：只查到旧的 rc 标签时写进它，
 * 会把项目锁在旧版本上。都取不到与查询失败的包回退 `'latest'`（npm install 时再取最新）。取到的是正式版时写成 `^<版本>`（0.x
 * caret 锁次版本，每包各取自身最新）；是预发布版时写确切的版本号，npm install 装的就是选中的这一版：caret 在同一主次修订号上
 * 还收预发布号按 ASCII 序不低于它的别的预发布版（`^0.24.0-RC.1` 收 `0.24.0-beta.3`，`^0.24.0-beta.2` 收 `0.24.0-next.5`）。
 */
export async function resolveDepRanges(
  registry: string,
  names: readonly string[],
  channel?: Channel,
): Promise<Map<string, string>> {
  const accepted: readonly string[] = channel ? CHANNELS.slice(0, CHANNELS.indexOf(channel) + 1) : [];
  const ripe = (version: string) => {
    const maturity = versionMaturity(version);
    return maturity === 'stable' || accepted.some(tag => tag === maturity);
  };
  const tags = ['latest', ...accepted];
  const ranges = await Promise.all(
    [...new Set(names)].map(async name => {
      // 有一个标签查询失败时当作都没取到，同样回退 latest
      const found = await Promise.all(tags.map(tag => fetchTagVersion(registry, name, tag))).catch(
        (): (string | null)[] => [],
      );
      const highest = found
        .filter((v): v is string => v !== null && (!channel || ripe(v)))
        .sort((a, b) => compareVersions(a, b)!) // fetchTagVersion 只接受可比较的版本号
        .at(-1);
      if (!highest) return [name, 'latest'] as const;
      return [name, versionMaturity(highest) === 'stable' ? `^${highest}` : highest] as const;
    }),
  );
  return new Map(ranges);
}

// ── 生成的文件 ──────────────────────────────────────────────

const DOCS = 'https://aalis.acenyan.com';
const FIRST_RUN_URL = `${DOCS}/guide/first-run`;
const TROUBLESHOOTING_URL = `${DOCS}/guide/troubleshooting`;
const TERMINAL_URL = `${DOCS}/guide/terminal`;
/** webui-server 的默认监听地址与端口 */
const WEBUI_URL = 'http://127.0.0.1:3000';

/** 生成的文件里按安装界面的语言写的说明（普通字符串，不经字典：生成的文件没有读者语言一说） */
interface Copy {
  /** package.json 的 description */
  description(projectName: string): string;
  /** 入口 index.mjs 的注释 */
  entry: string;
  /** 配置里没有插件段时 plugins 上方的注释 */
  config: string;
  readme(o: { projectName: string; hasWebui: boolean; plugins: number }): string;
}

const COPY: Record<UiLanguage, Copy> = {
  'zh-CN': {
    description: projectName => `${projectName} —— 基于 Aalis 的 AI 助手`,
    entry: `// 从本目录的 node_modules 加载已装的 @aalis 插件。数据目录（配置、密钥、数据、日志）缺省是本目录下的 data/，
// 用 npm start -- --profile <名> 另开的实例在 data-<名>/；设 AALIS_DATA 或用 npm start -- --data <目录> 可换到别处
// （npm 要在 -- 之后才把参数传给脚本）。默认开启控制台彩色日志 + data/logs/latest.log 文件日志（无 TTY 时自动关闭染色）。`,
    config:
      '# 启用的插件用默认配置启动；需要密钥/地址的在下方 plugins 段填写（密钥在启动时移进同目录的 secrets.yaml，本处换成引用；data/ 已在 .gitignore 里，不入库）。',
    readme: ({ projectName, hasWebui, plugins }) => `# ${projectName}

基于 [Aalis](${DOCS}) 的 AI 助手项目，由 create-aalis 生成。

## 启动

\`\`\`bash
npm install        # 生成时跳过了安装的话
npm start
\`\`\`

- 第一次运行要做什么：${FIRST_RUN_URL}
- 安装或启动失败：${TROUBLESHOOTING_URL}
${hasWebui ? `- 在终端里聊天：实例跑着时，另开一个终端运行 \`npm run aalis\`（用法见 ${TERMINAL_URL}）\n` : ''}
## 配置

- 数据目录是 \`data/\`：配置、密钥、数据与日志都在里面（已在 \`.gitignore\` 里，不会入库）。设 \`AALIS_DATA\` 或用 \`npm start -- --data <目录>\` 可换到别处。
- 在同一个项目里另开一个实例：\`npm start -- --profile <名>\`（第一次加 \`--init\`），它的数据目录是 \`data-<名>/\`。
- 编辑 \`data/aalis.config.yaml\` 调整插件与参数。
- 密钥/令牌：填进 \`data/aalis.config.yaml\` 里该插件的段${hasWebui ? '，或启动后在 WebUI 插件区打开该插件填写' : ''}。启动时它们会被移进 \`data/secrets.yaml\`（0600），配置文件里换成引用；备份数据目录时连同 \`secrets.yaml\` 一起备份。
${hasWebui ? `- WebUI 管理界面默认 ${WEBUI_URL} 。\n` : ''}
## 装更多插件

\`\`\`bash
npm install @aalis/plugin-<name>
\`\`\`

装好后重启实例${hasWebui ? '，或在 WebUI 插件区点「重新扫描」' : ''}，新插件才会加载。${hasWebui ? '也可以在 WebUI 的插件市场里搜索安装。' : ''}

> 启用集：${plugins} 个插件。完整生态见 npm 上的 \`aalis-plugin\` 关键词。
`,
  },
  en: {
    description: projectName => `${projectName} — an AI assistant based on Aalis`,
    entry: `// Loads the installed @aalis plugins from this directory's node_modules. The data directory (config, secrets, data, logs)
// defaults to data/ here, and an instance started with npm start -- --profile <name> uses data-<name>/; set AALIS_DATA or
// use npm start -- --data <directory> to move it (npm passes arguments to the script only after --).
// Colored console logs and the data/logs/latest.log file log are on by default (coloring turns off without a TTY).`,
    config:
      '# Enabled plugins start with their default configuration; fill in keys and addresses in the plugins section below (on start, keys move into secrets.yaml in this directory and are replaced by references here; data/ is in .gitignore and not committed).',
    readme: ({ projectName, hasWebui, plugins }) => `# ${projectName}

An AI assistant project based on [Aalis](${DOCS}), generated by create-aalis.

## Start

\`\`\`bash
npm install        # if installing was skipped when generating
npm start
\`\`\`

- What to do on the first run: ${FIRST_RUN_URL}
- If it fails to install or start: ${TROUBLESHOOTING_URL}
${hasWebui ? `- Chat in the terminal: while the instance is running, run \`npm run aalis\` in another terminal (usage: ${TERMINAL_URL})\n` : ''}
## Configuration

- The data directory is \`data/\`: configuration, secrets, data and logs all live there (it is in \`.gitignore\` and not committed). Set \`AALIS_DATA\` or use \`npm start -- --data <directory>\` to move it elsewhere.
- To run another instance in the same project: \`npm start -- --profile <name>\` (add \`--init\` the first time); its data directory is \`data-<name>/\`.
- Edit \`data/aalis.config.yaml\` to adjust plugins and settings.
- Keys and tokens: fill them into the plugin's section in \`data/aalis.config.yaml\`${hasWebui ? ', or open the plugin in the WebUI plugin area after starting' : ''}. On start they are moved into \`data/secrets.yaml\` (0600) and replaced by references in the config file; back up \`secrets.yaml\` together with the data directory.
${hasWebui ? `- The WebUI admin console is at ${WEBUI_URL} by default.\n` : ''}
## More plugins

\`\`\`bash
npm install @aalis/plugin-<name>
\`\`\`

New plugins load after you restart the instance${hasWebui ? ' or use Rescan plugin folders in the WebUI plugin area' : ''}.${hasWebui ? ' You can also search for and install them in the WebUI plugin market.' : ''}

> Enabled plugins: ${plugins}. See the \`aalis-plugin\` keyword on npm for the whole ecosystem.
`,
  },
};

/** 终端客户端经 WebUI 服务连上实例：装了 WebUI 服务的项目才带它（依赖，与调它的 aalis 命令的 npm run aalis） */
const CLIENT = '@aalis/cli';

/** 写进 package.json 的依赖：内核、runtime、所选插件，装了 WebUI 服务的再加终端客户端 */
export function dependencyNames(enabled: Set<string>): string[] {
  return ['@aalis/core', '@aalis/runtime', ...[...enabled].sort(), ...(enabled.has(WEBUI) ? [CLIENT] : [])];
}

export function renderPackageJson(projectName: string, versions: Map<string, string>, ui: UiLanguage): string {
  return `${JSON.stringify(
    {
      name: projectName,
      version: '0.1.0',
      private: true,
      type: 'module',
      description: COPY[ui].description(projectName),
      engines: { node: `>=${MIN_NODE}` },
      scripts: {
        start: 'node index.mjs',
        ...(versions.has(WEBUI) ? { aalis: 'aalis' } : {}),
      },
      dependencies: Object.fromEntries(versions),
    },
    null,
    2,
  )}\n`;
}

/** 入口：注释跟安装界面的语言，启动报错与仓库根的入口同一句英文 */
export function renderEntry(ui: UiLanguage): string {
  return `import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '@aalis/runtime';

${COPY[ui].entry}
const here = dirname(fileURLToPath(import.meta.url));
start({ name: 'Aalis', appDir: here }).catch(err => {
  console.error('Aalis failed to start:', err);
  process.exit(1);
});
`;
}

/** Ollama 的两个插件：设了 OLLAMA_HOST 时写上它的 baseUrl */
const OLLAMA_PLUGINS = new Set([OLLAMA_LLM, OLLAMA_EMBEDDING]);

/** 写进配置的插件段：要密钥的插件留空项，设了 OLLAMA_HOST 时 Ollama 插件写上它 */
export function pluginSettings(enabled: Set<string>, ollama?: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const name of [...enabled].sort()) {
    const stub = KNOWN_CONFIG[name]?.map(key => [key, '']) ?? [];
    const host = ollama !== undefined && OLLAMA_PLUGINS.has(name) ? [['baseUrl', ollama]] : [];
    if (stub.length + host.length > 0) out[name] = Object.fromEntries([...stub, ...host]);
  }
  return out;
}

/**
 * 配置文档：插件段（pluginSettings 的结果），给了语言列表时另写 plugin-i18n 的 language（调用方只在这批插件里有它时给）；
 * 没有插件段时的注释跟安装界面的语言
 */
export function renderConfig(
  settings: Record<string, Record<string, string>>,
  ui: UiLanguage,
  languages?: readonly string[],
): string {
  const plugins: Record<string, Record<string, string | readonly string[]>> = languages
    ? { ...settings, [I18N]: { language: languages } }
    : settings;
  const lines = ['logLevel: info'];
  const configured = Object.keys(plugins);
  if (configured.length > 0) {
    lines.push('plugins:');
    for (const name of configured) {
      lines.push(`  "${name}":`);
      // 值写成 JSON（字符串与字符串数组），同时也是合法的 YAML 双引号串与流式序列：引号、反斜杠、冒号与 # 原样读回
      for (const [key, value] of Object.entries(plugins[name])) lines.push(`    ${key}: ${JSON.stringify(value)}`);
    }
  } else {
    lines.push(COPY[ui].config, 'plugins: {}');
  }
  lines.push('disabledPlugins: []');
  return `${lines.join('\n')}\n`;
}

export function renderReadme(projectName: string, enabled: Set<string>, ui: UiLanguage): string {
  return COPY[ui].readme({ projectName, hasWebui: enabled.has(WEBUI), plugins: countPlugins(enabled) });
}

/** 结尾的「下一步」：进目录、Ollama 要拉的模型、启动，再点名要密钥的插件还要填的键与去哪填 */
export function renderNextSteps(o: {
  dir: string;
  installed: boolean;
  enabled: Set<string>;
  /** ollamaSteps 算出的命令 */
  ollama: TextRef[];
  tier: Tier;
}): TextRef {
  const hasWebui = o.enabled.has(WEBUI);
  const lines: Shown[] = [
    t('nextSteps'),
    `  cd ${o.dir}${o.installed ? '' : ' && npm install'}`,
    ...o.ollama.map(step => t('indented', { line: step })),
    '  npm start',
  ];
  const unfilled = [...o.enabled]
    .sort()
    .flatMap(name => (KNOWN_CONFIG[name] ?? []).map(key => t('unfilledKey', { plugin: name, key })));
  if (unfilled.length > 0) {
    lines.push('', t('unfilledKeys'), ...unfilled, t(hasWebui ? 'keyWhereWebui' : 'keyWhere'));
  }
  // full 档另装了不少要手配的插件（OneBot 的连接、MongoDB 的 uri 等），上面点名的不是全部
  if (o.tier === 'full') lines.push('', t('fullOthers'));
  lines.push('', t('firstRun', { url: FIRST_RUN_URL }));
  if (o.tier !== 'full') lines.push(t(hasWebui ? 'morePluginsWebui' : 'morePlugins'));
  return textLines([...lines, '']);
}

// ── npm install ───────────────────────────────────────────

/**
 * npm install 失败的几类原因：按 npm 的报错认，第一行是原因，其余是修法。浏览器下载与原生编译先于网络认：它们的输出里也可能
 * 带网络错误码，但修法不同
 */
const INSTALL_FAILURES: Array<{
  match: RegExp;
  explain(stderr: string, found: RegExpExecArray): TextRef[];
}> = [
  {
    match: /\bENOSPC\b/,
    explain: () => [t('diskReason'), t('diskFix')],
  },
  {
    match: /\bEACCES\b/,
    explain: () => [t('permissionReason'), t('permissionFix'), t('permissionExample')],
  },
  {
    match: /\bEBADPLATFORM\b/,
    explain: stderr => {
      const pkg = /Unsupported platform for (\S+?)@\d/.exec(stderr)?.[1];
      if (!pkg) return [t('platformReasonUnknown'), t('platformFixUnknown')];
      return [t('platformReason', { pkg }), t('platformFix', { pkg })];
    },
  },
  {
    // peer 警告也可能带 ERESOLVE，只有失败码能确认冲突
    match: /^npm (?:error|ERR!) code ERESOLVE$/m,
    explain: () => [t('peerReason'), t('peerFix')],
  },
  {
    match: /Failed to set up (?:chrome|chrome-headless-shell|firefox)\b|node_modules[\\/]puppeteer\s*$/m,
    explain: () => [t('browserReason'), t('browserMirror'), t('browserSkip')],
  },
  {
    match: /gyp ERR!|node-gyp|prebuild-install/,
    explain: stderr => {
      const pkg = /^npm (?:error|ERR!) path \S*node_modules[\\/]((?:@[^\\/\s]+[\\/])?[^\\/\s]+)\s*$/m.exec(stderr)?.[1];
      if (!pkg) return [t('nativeReasonUnknown'), t('nativeTools'), t('nativeReplaceUnknown')];
      return [t('nativeReason', { pkg }), t('nativeTools'), t('nativeReplace', { pkg })];
    },
  },
  {
    match: /\b(E404|ETARGET)\b/,
    explain: (_stderr, [, code]) => [t('missingReason', { code }), t('missingFix')],
  },
  {
    match: /\b(ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN)\b/,
    explain: (_stderr, [, code]) => [t('networkReason', { code }), t('networkFix')],
  },
];

/** 安装失败时说明原因和修法，认不出的错误指向 npm 的报错。都给出重试命令，有日志位置时附上。 */
export function describeInstallFailure(failure: string | Error, dir: string): TextRef {
  let explanation: TextRef[] | undefined;
  let log: string | undefined;
  if (typeof failure === 'string') {
    for (const rule of INSTALL_FAILURES) {
      const found = rule.match.exec(failure);
      if (!found) continue;
      explanation = rule.explain(failure, found);
      break;
    }
    log = /A complete log of this run can be found in:\s*(\S+)/.exec(failure)?.[1];
  } else {
    explanation = [t('startFailed', { error: failure.message })];
  }
  const [reason, ...fixes] = explanation ?? [t('unknownReason')];
  return textLines([
    t('installFailed', { reason }),
    ...fixes,
    t('retry', { dir }),
    ...(log ? [t('npmLog', { log })] : []),
    t('troubleshooting', { url: TROUBLESHOOTING_URL }),
  ]);
}

/** 失败时留下的 stderr 末尾长度：npm 的报错在最后，前面多是告警 */
const STDERR_TAIL = 32 * 1024;

/** 装依赖：npm 的输出照常显示在终端，stderr 另留末尾一段，失败时据此认原因 */
export async function npmInstall(dir: string): Promise<TextRef | undefined> {
  const failure = await new Promise<string | undefined>((done, fail) => {
    const child = spawn('npm', ['install'], {
      cwd: resolve(dir),
      stdio: ['inherit', 'inherit', 'pipe'],
      shell: process.platform === 'win32',
    });
    let tail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr.write(chunk);
      tail = (tail + chunk).slice(-STDERR_TAIL);
    });
    child.on('error', fail);
    child.on('close', code => done(code === 0 ? undefined : tail));
  }).catch((err: Error) => err);
  return failure === undefined ? undefined : describeInstallFailure(failure, dir);
}

// ── 主流程 ──────────────────────────────────────────────────

function argValue(flag: string): string | undefined {
  // 兼容两种写法：`--tier minimal` 与 `--tier=minimal`。后者若不认，TTY 下会静默掉回交互向导、
  // 非 TTY 下则撞上「检测到非交互式环境」退出——报错指向 TTY，把人往错误方向引。
  // 同一个参数写了多次时取命令行里最后一次，不论哪种写法：预置的参数后面追加的那次才是本次要的
  for (let i = argv.length - 1; i >= 0; i--) {
    if (argv[i] === flag) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

/** 带取值的 flag：紧随其后的一个 token 是它的值，不得再当位置参数。 */
const VALUE_FLAGS = new Set(['--tier', '--registry', '--lang', '--channel']);
const YES_FLAGS = ['--yes', '-y'];
const SWITCHES = new Set([...YES_FLAGS, '--advanced', '--force', '--no-install']);

/**
 * 取位置参数：跳过已知选项及其取值，遇到未知选项就报错。
 * `--tier full my-bot` 的位置参数只有 `my-bot`——否则 `full` 会被当项目名
 * （生成名为 full 的目录、静默丢弃用户传的名字），而 `--registry <url> my-bot`
 * 会拿 url 去校验包名并报「非法项目名」。
 */
export function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (SWITCHES.has(arg)) continue;
    if (!arg.startsWith('-')) out.push(arg);
    else {
      const flag = arg.split('=', 1)[0];
      if (!VALUE_FLAGS.has(flag)) throw new TextError(t('unknownOption', { flag }));
      const value = arg === flag ? args[++i] : arg.slice(flag.length + 1);
      if (!value?.trim() || value.startsWith('-')) throw new TextError(t('missingValue', { flag }));
    }
  }
  return out;
}

function fail(message: string): never {
  console.error(message);
  exit(1);
}

// 非交互终端（管道 / 某些 IDE 终端 / CI）下进交互模式会在 readline 遇 EOF 时静默空退
// （exit 0、无项目、无报错）。提前拦截并给可操作指引，避免「看着像用不了」。
const NON_TTY_GUIDE = textLines(['', t('nonTty'), t('nonTtyYes'), t('nonTtyTier'), t('nonTtyKeys'), '']);

/** 选语言包时不装的那一项 */
const NO_PACK = '';

function checkTargetDir(dir: string, ui: UiLanguage, force?: boolean): void {
  if (!force && existsSync(dir) && readdirSync(dir).length > 0) {
    throw Object.assign(new Error(shown(t('dirNotEmpty', { dir }), ui)), { code: 'EEXIST' });
  }
}

/** 提问得到的答案 */
interface Answers {
  force?: boolean;
  projectName: string;
  plan: Plan;
  /** 要装的插件：档与所选，加上一起装的语言包 */
  enabled: Set<string>;
  /** Ollama 的探测结果：minimal 与 standard 档探过，其余档为 null */
  probe: OllamaProbe | null;
  /** 安装界面的语言：终端与生成的文件按它写 */
  ui: UiLanguage;
  /** 写进 plugin-i18n 配置的语言列表；这批插件里没有它时没有 */
  languages?: string[];
}

/**
 * 逐项定下装什么：安装界面的语言（没给 --lang 时第一问）、项目名、档与各档的所选；这批插件里有 plugin-i18n 时，没给 --lang 而
 * 系统语言没有插件提供的，交互模式去源上找语言包、非交互只提示，最后排语言列表（给了 --lang 时照它写）。没有终端提问时一律取默认
 */
export async function collect(
  prompter: Prompter | undefined,
  o: {
    name?: string;
    tier?: Tier;
    advanced: boolean;
    force: boolean;
    host?: string;
    lancedb: boolean;
    /** 识别到的系统语言（systemLanguage） */
    system: string;
    /** --lang 给的语言列表 */
    languages?: readonly string[];
    registry: string;
  },
): Promise<Answers> {
  const signal = prompter?.signal;
  let ui = uiLanguage(o.system, o.languages);
  const show = (text: Shown) => shown(text, ui);
  console.log(`\n${show(t('header'))}\n`);
  if (prompter && !o.languages) {
    const options = UI_LANGUAGES.map(tag => ({ name: tag, label: selfName(tag) }));
    ui = (await prompter.choose(t('uiLanguageTitle'), options, ui)).name;
    prompter.language = ui;
  }
  const projectName =
    o.name ?? (prompter ? await prompter.text(t('projectName'), 'my-aalis-bot', validateNpmName) : 'my-aalis-bot');
  checkTargetDir(resolve(cwd(), projectName), ui, o.force);
  if (prompter && !o.advanced) console.log(show(t('advancedHint')));
  const tier =
    o.tier ??
    (prompter && o.advanced ? (await prompter.choose(t('tierTitle'), TIER_OPTIONS, 'standard')).name : 'standard');

  let plan: Plan = { tier: 'bare' };
  let probe: OllamaProbe | null = null;
  if (tier === 'full') {
    // 插件目录：只有 full 档用它枚举全部官方插件，其余各档的插件是固定的
    const official = await fetchCatalog(o.registry, signal);
    signal?.throwIfAborted();
    if (!official) console.warn(show(t('catalogOffline')));
    // 镜像源多不支持检索，却照样回 200 与空结果：不提示的话 full 档会悄悄少装
    else if (official.length === 0) console.warn(show(t('catalogEmpty', { registry: o.registry })));
    plan = { tier, catalog: official };
  } else if (tier !== 'bare') {
    probe = await probeOllama(o.host ?? OLLAMA_DEFAULT, signal);
    signal?.throwIfAborted();
    if (probe) console.log(show(t(probe.chat ? 'ollamaFound' : 'ollamaFoundNoChat', { base: probe.base })));
    const ollama = probe !== null;
    const picks = prompter
      ? await askPicks(prompter, { tier, advanced: o.advanced, ollama, lancedb: o.lancedb })
      : defaultPicks(tier, ollama);
    plan = { tier, picks };
  }
  const enabled = pluginSet(plan, o.lancedb);
  const answers = { projectName, plan, enabled, probe, ui, force: o.force };
  if (!enabled.has(I18N)) return answers;

  // 没给 --lang、系统语言又没有插件提供时：交互模式按关键词找语言包，问是否一起装；非交互不检索，只提示
  if (o.languages) return { ...answers, languages: [...o.languages] };
  const provided = [...FIRST_PARTY_LANGUAGES];
  let at = matchLanguage([o.system], provided);
  const language = { name: selfName(o.system), tag: o.system };
  if (at === undefined) {
    if (prompter) {
      const found = await findLanguagePacks(o.registry, o.system, signal);
      signal?.throwIfAborted();
      if (!found || found.names.length === 0) {
        console.warn(show(packSearchMiss(o.registry, !found, language)));
      } else {
        const options = [...found.names.map(name => ({ name, label: name })), { name: NO_PACK, label: t('packSkip') }];
        const pack = (await prompter.choose(t('packTitle', language), options, NO_PACK)).name;
        if (pack !== NO_PACK) {
          enabled.add(pack);
          provided.push(found.language);
          at = matchLanguage([o.system], provided);
        }
      }
    }
    if (at === undefined) console.warn(show(t('languageUnprovided', language)));
  }
  // 默认的语言列表：系统语言有插件提供时排第一（写成提供它的那种，如 zh-TW 写 zh-CN），其后是安装界面的语言与其余
  const defaults = [...new Set([...(at === undefined ? [] : [provided[at]]), ui, ...provided])];
  const languages = prompter ? await orderLanguages(prompter, defaults) : defaults;
  return { ...answers, languages };
}

/** 排语言列表：列出各语言的自称，排好后显示整条链再确认，不确认就重排 */
async function orderLanguages(p: Prompter, defaults: readonly string[]): Promise<string[]> {
  const options = defaults.map(tag => ({ name: tag, label: selfName(tag) }));
  while (true) {
    const order = await p.order(t('languagesTitle'), options);
    if (await p.confirm(t('languageChain', { chain: order.map(tag => selfName(tag)).join(' → ') }), true)) return order;
  }
}

/**
 * 写出项目：package.json、入口（含 WebUI 服务时用 npm 脚本调用 aalis 命令）、数据目录（配置与空的密钥文件）、.gitignore 与 README。生成物的语言只取 answers.ui（第一问选的
 * 安装界面语言），不看识别到的系统语言。按依赖的次序交回版本写成 latest 的包（都取不到或查询失败的，见 resolveDepRanges）
 */
export async function writeProject(
  answers: Answers,
  o: { dir: string; registry: string; host?: string; channel?: Channel },
): Promise<string[]> {
  const { projectName, enabled, ui } = answers;
  const versions = await resolveDepRanges(o.registry, dependencyNames(enabled), o.channel);
  checkTargetDir(o.dir, ui, answers.force);
  mkdirSync(o.dir, { recursive: true });
  const flag = answers.force ? 'w' : 'wx';
  writeFileSync(resolve(o.dir, 'package.json'), renderPackageJson(projectName, versions, ui), { flag });
  writeFileSync(resolve(o.dir, 'index.mjs'), renderEntry(ui), { flag });
  // 数据目录：配置文件存在即算初始化过（runtime 的判据）。目录与两个文件都收紧权限：mode 只对新建的生效，已有的另外改
  const homeDir = resolve(o.dir, 'data');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  chmodSync(homeDir, 0o700);
  const config = renderConfig(pluginSettings(enabled, o.host), ui, answers.languages);
  for (const [name, text] of [
    ['secrets.yaml', ''],
    ['aalis.config.yaml', config],
  ]) {
    const path = resolve(homeDir, name);
    writeFileSync(path, text, { flag, mode: 0o600 });
    chmodSync(path, 0o600);
  }
  // 配置和密钥都在数据目录里，只忽略项目根下的 data/ 和 data-<名>/。
  writeFileSync(resolve(o.dir, '.gitignore'), 'node_modules/\n/data/\n/data-*/\n*.log\ndist/\n', { flag });
  writeFileSync(resolve(o.dir, 'README.md'), renderReadme(projectName, enabled, ui), { flag });
  return [...versions].filter(([, range]) => range === 'latest').map(([name]) => name);
}

async function main(): Promise<void> {
  const args = argv.slice(2);
  // 建项目时识别一次系统语言：安装界面的语言、默认的语言列表与找语言包都按它
  const system = systemLanguage();
  const langFlag = argValue('--lang');
  const parsed = langFlag === undefined ? undefined : parseLanguages(langFlag);
  const languages = parsed?.ok ? parsed.languages : undefined;
  const ui = uiLanguage(system, languages);
  const show = (text: Shown) => shown(text, ui);

  const node = checkNodeVersion(version);
  if (!node.ok) fail(show(node.error));
  let name: string | undefined;
  try {
    name = positionalArgs(args)[0];
  } catch (err) {
    fail(show(textOf(err)));
  }
  if (parsed && !parsed.ok) fail(show(parsed.error));
  const tierFlag = argValue('--tier');
  const interactive = tierFlag === undefined && !YES_FLAGS.some(flag => args.includes(flag));
  const registry = argValue('--registry') ?? DEFAULT_REGISTRY;
  if (interactive && !stdin.isTTY) fail(show(NON_TTY_GUIDE));
  if (name !== undefined) {
    const r = validateNpmName(name);
    if (!r.ok) fail(show(t('badProjectName', { name, error: r.error })));
  }
  const tier =
    tierFlag === undefined ? undefined : TIER_OPTIONS.find(option => option.name === tierFlag.toLowerCase())?.name;
  if (tierFlag !== undefined && tier === undefined) fail(show(t('unknownTier', { tier: tierFlag })));
  let host: string | undefined;
  let channel: Channel | undefined;
  try {
    host = ollamaHost(env.OLLAMA_HOST);
    channel = parseChannel(argValue('--channel'));
  } catch (err) {
    fail(show(textOf(err)));
  }
  const lancedb = lancedbSupported(platform, arch);

  // 问完就关掉终端提问：装依赖期间 Ctrl+C 要照常能中止 npm
  const prompter = interactive ? createPrompter(stdin, stdout, ui) : undefined;
  let answers: Answers;
  try {
    answers = await collect(prompter, {
      name,
      tier,
      advanced: args.includes('--advanced'),
      force: args.includes('--force'),
      host,
      lancedb,
      system,
      languages,
      registry,
    });
  } catch (err) {
    // 收齐答案前按 Ctrl+C：结束提问，不写文件
    if ((err as Error).name !== 'AbortError') throw err;
    console.error(`\n${shown(t('cancelled'), prompter?.language ?? ui)}`);
    process.exitCode = 130;
    return;
  } finally {
    prompter?.close();
  }
  const { projectName, plan, enabled } = answers;
  const say = (text: Shown) => shown(text, answers.ui);

  const targetDir = resolve(cwd(), projectName);
  const latest = await writeProject(answers, { dir: targetDir, registry, host, channel });
  console.log(`\n${say(t('generated', { dir: targetDir, count: countPlugins(enabled) }))}`);
  if (channel && latest.length > 0) console.log(say(t('channelFallback', { channel, names: latest })));

  const install = !args.includes('--no-install');
  if (install) {
    console.log(`\n${say(t('installing'))}\n`);
    const failure = await npmInstall(projectName);
    if (failure) fail(`\n${say(failure)}`);
  }
  const ollama = plan.tier === 'minimal' || plan.tier === 'standard' ? ollamaSteps(plan.picks, answers.probe) : [];
  console.log(`\n${say(renderNextSteps({ dir: projectName, installed: install, enabled, ollama, tier: plan.tier }))}`);
}

// 仅在作为 CLI 直接执行时运行 main；被 import（单测纯函数）时不自动跑。
// 用 realpath 比较两侧：`npm create aalis` 经 .bin 软链调用时 argv[1] 是软链路径，
// 直接比 import.meta.url 会不相等，main() 就静默不跑。
let isCliEntry = false;
try {
  isCliEntry = !!argv[1] && realpathSync(argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  /* 非文件入口（REPL/eval 等）：保持 false，不自动运行 */
}
if (isCliEntry) {
  main().catch(err => {
    console.error(err?.code === 'EEXIST' ? err.message : err);
    exit(1);
  });
}
