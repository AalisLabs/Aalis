// 本包自己的原文字典：给人看的报错（经 agent 进会话、作插件失败原因）与没取到模型列表的提示。provider 是服务的叫法，由使用方给
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  hintAuth: '密钥无效或没有权限',
  hintPayment: '余额不足或需要付费',
  hintNotFound: '模型或地址不对',
  hintRateLimit: '请求过多或额度不足',
  hintUpstream: '上游服务故障',
  apiError: '{provider} API 错误 ({status})',
  apiErrorHint: '{provider} API 错误 ({status})：{hint}',
  upstreamMessage: '上游说明：{message}',
  seeLogs: '详情见日志',
  requestTimeout: '{provider} 请求超时：{seconds} 秒内没有收到新的生成内容，可在配置里调大 timeout',
  pluginClosed: '{provider} 插件已停用或重载，这次请求没有发出',
  pluginStopped: '{provider} 插件已停用或重载，这次请求中途停下',
  unreachable: '{provider} 连不上服务：检查 baseUrl 与网络，详情见日志',
  connectionLost: '{provider} 与模型服务的连接中途断开，详情见日志',
  notJson: '{provider} 应答不是 JSON ({status})；详情见日志',
  discoveryNotJson: '响应不是 JSON：{excerpt}',
  discoveryNotList: '响应不是模型列表（需要 data 数组，每项带字符串 id）：{excerpt}',
  discoveryFailed: '模型发现失败 {url}：{error}',
  emptyChoices: '{provider} 返回了空的 choices',
  emptyBody: '{provider} API 返回了空的响应体，无法进行流式读取',
  streamError: '{provider} 在应答流里报错',
  responseError: '{provider} 在应答里报错',
  brokenOff: '{provider} 没写完这次回复就停下了，服务商没说原因。过一会儿再试',
  outOfResources: '{provider} 没写完这次回复就停下了：服务商的推理资源不足。过一会儿再试',
  interrupted: '{provider} 没写完这次回复就停下了：生成被服务商打断。过一会儿再试',
  imagesUnavailable: '图片全部获取失败（共 {count} 张），拒绝降级为纯文本请求',
  toolNameClash:
    '发给 {provider} 的函数名只含字母、数字、_ 与 -，至多 {limit} 个字符，工具 {first} 与 {second} 发出去都是 {name}，模型的调用分不出是哪一个，这次请求没有发出；改掉其中一个工具的名字',
  apiKeyRequired: '使用 OpenAI 官方 API 时必填',
  customModelsRequired: '关闭 discoverModels 时必填',
  noModelsDiscoveryFailed:
    '取不到模型列表，没有可注册的模型：检查 apiKey、baseUrl 与网络后重载本插件，或在 customModels 里写明要用的模型。原因：{error}',
  noModels: '已连接 {baseUrl}，但未发现任何可用模型；可在 customModels 里写明要用的模型',
  modelListMissing: '还没取到模型列表',
  modelListReloading: '插件会在后台再取，取到就能用。原因：{error}',
  modelListStopped: '不再自动取，按原因处理后重载本插件。原因：{error}',
  refreshNoModels: '已连接 {baseUrl}，但模型列表是空的，已登记的模型条目保留；远端有了模型之后再刷新',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/util-openai-compat', language: 'zh-CN', source: SOURCE, locales: { en } });
