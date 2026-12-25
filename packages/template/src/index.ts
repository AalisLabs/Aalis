// ============================================================
// @aalis/template — 新 Aalis 项目的模板
//
// 跟着框架走的一切都在这里：可选的插件与默认答案、由答案算出装哪些插件、生成的全部文件与结尾的「下一步」。
// create-aalis 从源上下载本包、取默认导出，自己只管命令行、提问、查版本与写文件，所以项目布局变了只要发本包。
// 只依赖 @aalis/schema-i18n（选项说明的字典）与 @aalis/util-node-net-address（认监听地址是不是本机回环）。
// ============================================================
import { type GeneratedFile, MIN_NODE, type Project, renderFiles } from './files.js';
import { ollamaSteps, renderNextSteps } from './next-steps.js';
import {
  CHAT_MODELS,
  countPlugins,
  defaultPicks,
  dependencyNames,
  EMBEDDINGS,
  FIRST_PARTY_LANGUAGES,
  I18N,
  LANCEDB,
  lancedbSupported,
  MEMORY_BACKENDS,
  type Option,
  officialPlugins,
  type Picks,
  PLATFORMS,
  type Plan,
  pluginSet,
  semanticFor,
  TIER_OPTIONS,
  type Tier,
  VECTORSTORES,
  WEBUI,
} from './plugins.js';

export type { GeneratedFile, Project, UiLanguage } from './files.js';
export type { Option, Picks, Plan, Tier } from './plugins.js';

/** 脚手架与模板之间的约定。选项的 label 是文字对象，字典随本包登记 */
export interface Template {
  /** 格式号，指这个接口的形状：已发布的脚手架照旧形状读会出错时才加一，它只认自己的那个号 */
  format: 1;
  /** 生成的项目要的最低 Node 版本，如 24.15.0 */
  minNode: string;

  /** 模板档；没选时装 defaultTier */
  tiers: ReadonlyArray<Option & { name: Tier }>;
  defaultTier: Tier;
  chatModels: readonly Option[];
  platforms: readonly Option[];
  memoryBackends: readonly Option[];
  embeddings: readonly Option[];
  vectorstores: readonly Option[];
  /** 各问的默认答案；ollama 为探到了本机的 Ollama */
  defaultPicks(tier: 'minimal' | 'standard', ollama: boolean): Picks;
  /** 没探到 Ollama 又答「要」语义记忆时装的一组，随所选的对话模型 */
  semanticFor(chat: string): NonNullable<Picks['semantic']>;
  /** 向量库的选项里，只在 lancedbSupported 的平台列出的那一个 */
  lancedb: string;
  /** os 与 cpu 是 Node 的 process.platform 与 process.arch */
  lancedbSupported(os: string, cpu: string): boolean;

  /** full 档从源上检索到的插件名里，要装的官方插件 */
  officialPlugins(names: readonly string[]): string[];
  /** 要装的插件，带上一起装的伴生包 */
  pluginSet(plan: Plan, lancedb: boolean): Set<string>;
  /** 其中会被加载的插件数 */
  countPlugins(enabled: Iterable<string>): number;
  /** 写进项目依赖的全部包，照写入的次序 */
  dependencyNames(enabled: Set<string>): string[];
  /** WebUI 服务：--webui-host 只在要装的插件里有它时收 */
  webui: string;
  /** 按读者语言显示的插件：要装的插件里有它时才排 Aalis 的语言列表 */
  i18n: string;
  /** 第一方插件提供的语言 */
  languages: readonly string[];

  render(project: Project): GeneratedFile[];
  ollamaSteps: typeof ollamaSteps;
  nextSteps: typeof renderNextSteps;
}

const template: Template = {
  format: 1,
  minNode: MIN_NODE,
  tiers: TIER_OPTIONS,
  defaultTier: 'standard',
  chatModels: CHAT_MODELS,
  platforms: PLATFORMS,
  memoryBackends: MEMORY_BACKENDS,
  embeddings: EMBEDDINGS,
  vectorstores: VECTORSTORES,
  defaultPicks,
  semanticFor,
  lancedb: LANCEDB,
  lancedbSupported,
  officialPlugins,
  pluginSet,
  countPlugins,
  dependencyNames,
  webui: WEBUI,
  i18n: I18N,
  languages: FIRST_PARTY_LANGUAGES,
  render: renderFiles,
  ollamaSteps,
  nextSteps: renderNextSteps,
};

export default template;
