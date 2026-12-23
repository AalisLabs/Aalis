// 模板的原文字典：选项的说明与结尾的「下一步」。生成的文件不经这里，按安装界面的语言写在 files.ts 的 COPY 里
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  tierBare: 'bare：只装 core 与 runtime（完全自定义的起点）',
  tierMinimal: 'minimal：最简对话实例（网关、Agent、权限、会话、对话模型、平台与记忆后端）',
  tierStandard: 'standard：常用的一套（minimal 加人设、记忆增强、工具、调度、技能、诊断等，可选语义记忆）',
  tierFull: 'full：全部已发布的官方插件（实时查 npm，含联网搜索）',
  localNoKey: '{name}（本机运行，零 key）',
  platformWebui: 'WebUI 管理界面',
  platformOnebot: 'OneBot（QQ 等）',
  memorySqlite: 'SQLite（本地文件，推荐）',
  memoryInMemory: '内存（重启丢失）',
  memoryMongodb: 'MongoDB（需外部服务）',
  memoryFiles: '明文文件（能直接打开、搜索与手改）',
  vectorstoreFlat: 'Flat（内置，零依赖）',
  vectorstoreLancedb: 'LanceDB（高性能）',
  pullChat: 'ollama pull <对话模型名>    # 先下载一个对话模型',
  pullEmbedding: 'ollama pull {model}    # 语义记忆用的 embedding 模型',
  nextSteps: '下一步：',
  indented: '  {line}',
  unfilledKeys: '还没填的密钥（填好之前对应的插件无法启动）：',
  unfilledKey: '  {plugin} 的 {key}',
  keyWhereWebui: '  填法：启动后在 WebUI 插件区打开该插件填写，或填进 data/aalis.config.yaml 里 plugins 下该插件的段',
  keyWhere: '  填法：填进 data/aalis.config.yaml 里 plugins 下该插件的段',
  fullOthers: '其余要填凭据、地址或路径的插件：启动后在 WebUI 的「需要处理」里标待配置或失败，照着去配置。',
  firstRun: '第一次运行：{url}',
  morePluginsWebui:
    '更多插件：启动后在 WebUI 的插件市场搜索安装；或 npm install @aalis/plugin-<名>，装好后重启实例或在插件区点「重新扫描」。',
  morePlugins: '更多插件：npm install @aalis/plugin-<名>，装好后重启实例才会加载。',
} as const;

export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/template', language: 'zh-CN', source: SOURCE, locales: { en } });
