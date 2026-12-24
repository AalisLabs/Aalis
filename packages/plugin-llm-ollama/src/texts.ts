// 本插件自己的原文字典：配置项与给人看的报错（经 agent 进会话、作插件失败原因）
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
  thinkingRejected:
    '这次请求按思考档位「{level}」发了思考字段：模型 {model} 不收思考字段时，在单模型能力覆盖里给它写不含 thinking 的能力；只是不认这个值时，改思考档位',
  baseUrlLabel: 'Ollama 地址',
  baseUrlDescription: '本地 Ollama 服务的 HTTP 地址',
  customModelsLabel: '自定义模型',
  customModelsDescription:
    '手动添加的模型名称（每行一个或逗号分隔）。用于补充自动发现列表中未出现的模型。与自动发现重复时会提示去重。',
  discoverModelsLabel: '自动发现模型',
  discoverModelsDescription:
    '启动时向 Ollama 查询已安装的模型，之后可在 WebUI 刷新。服务不提供模型列表时关闭，这时只用自定义模型（必填），也不能刷新。',
  modelCapabilitiesLabel: '单模型能力覆盖',
  modelCapabilitiesDescription:
    '逐个模型指定能力，优先于自动探测，能力为这里写的加上适配器默认能力。没写 tool_calling 的不给工具，没写 streaming 的不走流式。\n格式：<modelId>: <cap1>,<cap2>,...，每行一条。如：nemotron3:33b: chat,tool_calling,streaming,vision',
  providerCapabilitiesLabel: '适配器默认能力',
  providerCapabilitiesDescription:
    '探测不到能力的模型有 chat、tool_calling、streaming，这里写另加的；写了单模型能力覆盖的模型也加。逗号分隔，通常留空，填了可能给模型标上它没有的能力。例：vision',
  timeoutLabel: '停顿超时（秒）',
  timeoutDescription:
    '多久收不到新的生成内容算超时，持续输出（含思考）不算；不流式的请求要在这段时间内收到完整回复。模型大、上下文长或工具参数很长时宜调大。0 为不限。',
  temperatureLabel: '温度',
  temperatureDescription: '0-2，越高越随机',
  maxTokensLabel: '最大 Token',
  maxTokensDescription:
    '单次回复最大生成 token 数（num_predict），会思考的模型把思考也算在内；须为正整数，否则实例转为出错。与系统提示、工具、历史共用上下文窗口，占得越多，留给它们的越少',
  contextLengthLabel: '上下文长度',
  contextLengthDescription:
    '模型上下文窗口大小。插件仅在原生请求中发送 num_ctx，音频请求走兼容接口。窗口越大，模型载入时占的内存越多。内存不足时可调小窗口，回复上限需另调 maxTokens',
  keepAliveLabel: '模型保活时间',
  keepAliveDescription:
    '模型在显存中保留的时间，须带单位，如 5m、1h、1h30m；0 为立即卸载，负的时长（如 -1m）为一直留着。无单位的数（如 -1、3600）不收，写了实例转为出错',
  thinkingLevelsLabel: '思考档位',
  thinkingLevelsDescription:
    '逗号分隔，由浅到深，写的是发给 Ollama 的 think 的值：off、on 是关与开，其余值原样发（如 gpt-oss 的 low、medium、high）。只用于能力里有 thinking 的模型。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带 think。',
  thinkingDefaultLabel: '默认档位',
  thinkingDefaultDescription:
    '会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  thinkingBackgroundLabel: '后台调用档位',
  thinkingBackgroundDescription:
    '摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  requestTimeout: 'Ollama 请求超时：{seconds} 秒内没有收到新的生成内容，可在配置里调大 timeout',
  pluginClosed: 'Ollama 插件已停用或重载，这次请求没有发出',
  pluginStopped: 'Ollama 插件已停用或重载，这次请求中途停下',
  unreachable: 'Ollama 连不上服务：检查 baseUrl 与网络，详情见日志',
  connectionLost: 'Ollama 与模型服务的连接中途断开，详情见日志',
  notJson: 'Ollama 应答不是 JSON ({status})；详情见日志',
  discoveryNotJson: '响应不是 JSON：{excerpt}',
  discoveryNotList: '响应不是模型列表（需要 models 数组，每项带字符串 name）：{excerpt}',
  discoveryFailed: '模型发现失败 {url}：{error}',
  probeFailed: '没问到模型的能力 {url}，先按默认能力用：{error}',
  emptyBody: 'Ollama API 返回了空的响应体，无法进行流式读取',
  streamError: 'Ollama 在应答流里报错',
  responseError: 'Ollama 在应答里报错',
  imagesUnavailable: '图片全部获取失败（共 {count} 张），拒绝降级为纯文本请求',
  audioDataUrlOnly: 'Ollama 兼容接口的音频只收 data:audio/<格式>;base64, 形式（插件不读本地路径与链接）',
  audioFormatUnsupported: 'Ollama 兼容接口不接受 {format} 音频',
  customModelsRequired: '关闭 discoverModels 时必填',
  noModelsDiscoveryFailed:
    '取不到 Ollama 的模型列表，没有可注册的模型：确认 Ollama 在运行、baseUrl 写对后重载本插件，或在 customModels 里写明要用的模型。原因：{error}',
  noModels:
    'Ollama 已连接 {baseUrl}，但未发现任何可用模型；先用 ollama pull 下载模型，或在 customModels 里写明要用的模型',
  noChatModels:
    'Ollama 已连接 {baseUrl}，但没有可用的对话模型：{models} 都没有报告对话能力（如嵌入模型）；先用 ollama pull 下载对话模型',
  refreshNoModels:
    'Ollama 已连接 {baseUrl}，但模型列表里没有对话模型，已登记的模型条目保留；用 ollama pull 下载对话模型之后再刷新',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-llm-ollama', language: 'zh-CN', source: SOURCE, locales: { en } });
