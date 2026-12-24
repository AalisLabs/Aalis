// 本插件自己的原文字典：配置项与给人看的报错（经 agent 进会话、作插件失败原因）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  hintAuth: '密钥无效或没有权限',
  hintPayment: '余额不足或需要付费',
  hintNotFound: '模型或地址不对',
  hintRateLimit: '请求过多或额度不足',
  hintUpstream: '上游服务故障',
  apiError: 'Anthropic API 错误 ({status})',
  apiErrorHint: 'Anthropic API 错误 ({status})：{hint}',
  streamError: 'Anthropic 回复途中报错 ({type})',
  schemaFailed: 'Anthropic 没写成这次回复：工具参数不合规定的格式，整次作废。再试一次；常这样就换一个模型',
  upstreamMessage: '上游说明：{message}',
  seeLogs: '详情见日志',
  thinkingRejected:
    '如果是因为思考字段被拒（这次按档位「{level}」发了）：模型 {model} 不收这个字段时，在单模型能力覆盖里给它写不含 thinking 的能力；只是不认这个值时，改思考档位',
  apiKeyDescription: 'Anthropic API 密钥',
  baseUrlLabel: 'API 地址',
  baseUrlDescription:
    '服务地址，不带版本段；插件在其后拼 /v1/messages 与 /v1/models/<模型>。经中转服务时写中转服务的地址（它要认 Authorization: Bearer 形式的密钥）',
  modelsLabel: '模型',
  modelsDescription: '要用的模型 id，每行一个或逗号分隔',
  modelCapabilitiesLabel: '单模型能力覆盖',
  modelCapabilitiesDescription:
    '逐个模型指定能力，写了的以这里为准；没写的按 Models API 的报告（看图、思考），取不到报告时为 chat、tool_calling、streaming、thinking。没有 tool_calling 的不给工具，没有 streaming 的收齐整段才显示。能力里没有 thinking 时，插件不发 thinking、output_config.effort 和思考控制 beta（thinking-binding-controls-2026-08-01）。服务端自行决定是否思考和思考深度。能看图的模型要写上 vision。\n格式：<modelId>: <cap1>,<cap2>,...，每行一条。如：claude-opus-5-5: chat,tool_calling,streaming,vision,thinking\n可用能力：chat / tool_calling / vision / streaming / thinking 等。',
  timeoutLabel: '停顿超时（秒）',
  timeoutDescription: '多久收不到新的生成内容算超时，持续输出（含思考）不算；chat 也按这个计。0 为不限。',
  maxTokensLabel: '最大 Token',
  maxTokensDescription: 'Models API 没报模型的输出上限时，单次回复最多生成的 token 数；须为正整数，否则实例转为出错',
  contextLengthLabel: '上下文长度',
  contextLengthDescription: 'Models API 没报模型的上下文窗口时用这个值',
  thinkingLevelsLabel: '思考档位',
  thinkingLevelsDescription:
    '逗号分隔，由浅到深，写的是发给模型服务的思考强度（output_config.effort，官方认 low、medium、high、xhigh、max，各模型支持的不同）。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带思考强度。',
  thinkingDefaultLabel: '默认档位',
  thinkingDefaultDescription:
    '会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  thinkingBackgroundLabel: '后台调用档位',
  thinkingBackgroundDescription:
    '摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  fallbacksLabel: '服务端回退',
  fallbacksDescription:
    '模型因安全策略拒答时，由服务端换缺省的备用模型接着答（请求带 fallbacks: "default"）。只用在模型服务报了有备用模型的模型上；中转服务多半不报，经它的请求就不带。请求仍因 fallbacks 被拒（回 400）的，关掉这一项。',
  eagerToolInputLabel: '工具参数边生成边发',
  eagerToolInputDescription:
    '工具参数边生成边发回（工具定义带 eager_input_streaming），长参数（如写文件的内容）不会整段生成完才到，停顿超时不会误判、工具卡的进度也在动。中转服务可能不认这个字段而回 400，那时关掉。',
  requestTimeout: 'Anthropic 请求超时：{seconds} 秒内没有收到新的生成内容，可在配置里调大 timeout',
  pluginClosed: 'Anthropic 插件已停用或重载，这次请求没有发出',
  pluginStopped: 'Anthropic 插件已停用或重载，这次请求中途停下',
  unreachable: 'Anthropic 连不上服务：检查 baseUrl 与网络，详情见日志',
  connectionLost: 'Anthropic 与模型服务的连接中途断开，详情见日志',
  imagesUnavailable: '图片全部获取失败（共 {count} 张），拒绝降级为纯文本请求',
  toolNameClash:
    '发给 Anthropic 的函数名只含字母、数字、_ 与 -，至多 {limit} 个字符，工具 {first} 与 {second} 发出去都是 {name}，模型的调用分不出是哪一个，这次请求没有发出；改掉其中一个工具的名字',
  modelsRequired: '至少写一个模型',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-llm-anthropic', language: 'zh-CN', source: SOURCE, locales: { en } });
