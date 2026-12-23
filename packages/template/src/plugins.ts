// 一个项目装哪些插件：各档与各问的选项、默认答案，以及由答案算出的插件集与依赖
import type { TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 模板档：bare 只有 core 与 runtime，full 为全部官方插件 */
export type Tier = 'bare' | 'minimal' | 'standard' | 'full';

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

/** 一个选项：插件包名（模板档的选项是档名）与终端里显示的说明 */
export interface Option {
  name: string;
  label: string | TextRef;
}

const DEEPSEEK = '@aalis/plugin-llm-deepseek';
export const OLLAMA_LLM = '@aalis/plugin-llm-ollama';
const OPENAI_EMBEDDING = '@aalis/plugin-embedding-openai';
export const OLLAMA_EMBEDDING = '@aalis/plugin-embedding-ollama';
const SQLITE = '@aalis/plugin-memory-sqlite';
const FLAT = '@aalis/plugin-vectorstore-flat';
export const LANCEDB = '@aalis/plugin-vectorstore-lancedb';
export const WEBUI = '@aalis/plugin-webui-server';
export const NETWORK = '@aalis/plugin-network';
/** 语义记忆：向量记忆加一个 embedding 提供者与一个向量库 */
const SEMANTIC_MEMORY = '@aalis/plugin-memory-vector';
/** 语义记忆用 Ollama Embedding 时的模型：那个插件的默认值 */
export const OLLAMA_EMBEDDING_MODEL = 'nomic-embed-text';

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

export const TIER_OPTIONS: Array<{ name: Tier; label: TextRef }> = [
  { name: 'bare', label: t('tierBare') },
  { name: 'minimal', label: t('tierMinimal') },
  { name: 'standard', label: t('tierStandard') },
  { name: 'full', label: t('tierFull') },
];

/** 第一方插件提供的语言：第一方字典都是原文 zh-CN、带 en */
export const FIRST_PARTY_LANGUAGES = ['zh-CN', 'en'];

/** 按读者语言显示的插件：这批插件里有它时才排语言列表、写它的配置段 */
export const I18N = '@aalis/plugin-i18n';

// 要密钥的插件与它的键：配置里写成空项，让改配置文件的人看得到填在哪，结尾的「下一步」点名它们。提问不问密钥，
// 由用户在 WebUI 或 data/aalis.config.yaml 里填（data/ 不入库，见 .gitignore），启动时宿主把密钥移进
// secrets.yaml、配置里换成引用。不走 `.env` + `${VAR}` 插值：配置文件本身已被 ignore，那一层纯属多余。
export const KNOWN_CONFIG: Record<string, string[]> = {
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
export type Plan =
  | { tier: 'bare' }
  | { tier: 'full'; catalog: string[] | null }
  | { tier: 'minimal' | 'standard'; picks: Picks };

/** 答「要」语义记忆时默认装哪一组：对话模型用 Ollama 的配 Ollama Embedding */
export const semanticFor = (chat: string) => ({
  embedding: chat === OLLAMA_LLM ? OLLAMA_EMBEDDING : OPENAI_EMBEDDING,
  vectorstore: FLAT,
});

/** 各问的默认答案（--yes、--tier 与回车）：探到 Ollama 时对话模型与语义记忆都用它，否则 DeepSeek、不装语义记忆 */
export function defaultPicks(tier: 'minimal' | 'standard', ollama: boolean): Picks {
  const picks: Picks = { chat: ollama ? OLLAMA_LLM : DEEPSEEK, platforms: [...DEFAULT_PLATFORMS], memory: SQLITE };
  if (tier === 'standard' && ollama) picks.semantic = semanticFor(picks.chat);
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

/** full 档只枚举官方功能插件，系统沙箱随模板安装。 */
export function officialPlugins(names: readonly string[]): string[] {
  return names.filter(name => name.startsWith('@aalis/') && !/^@aalis\/plugin-(code-)?sandbox-/.test(name));
}

/** 终端客户端经 WebUI 服务连上实例：装了 WebUI 服务的项目才带它（依赖，与调它的 aalis 命令的 npm run aalis） */
const CLIENT = '@aalis/cli';

/** 写进 package.json 的依赖：内核、runtime、所选插件，装了 WebUI 服务的再加终端客户端 */
export function dependencyNames(enabled: Set<string>): string[] {
  return ['@aalis/core', '@aalis/runtime', ...[...enabled].sort(), ...(enabled.has(WEBUI) ? [CLIENT] : [])];
}
