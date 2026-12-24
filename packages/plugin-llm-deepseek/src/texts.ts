// 本插件自己的原文字典：配置项，与端点不收思考字段时接在报错末尾的那句（其余报错在 @aalis/util-openai-compat）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  thinkingRejected:
    '如果是因为思考字段被拒（这次按档位「{level}」发了）：模型 {model} 不收这个字段时，在单模型能力覆盖里给它写不含 thinking 的能力；只是不认这个值时，改思考档位',
  apiKeyDescription: 'DeepSeek API 密钥',
  baseUrlLabel: 'API 地址',
  baseUrlDescription: 'API 端点完整前缀（官方无版本段）；插件只在其后拼 /chat/completions 与 /models',
  customModelsLabel: '自定义模型',
  customModelsDescription:
    '手动添加的模型名称（每行一个或逗号分隔）。用于补充自动发现列表中未出现的模型。与自动发现重复时会提示去重。',
  discoverModelsLabel: '自动发现模型',
  discoverModelsDescription: '启动时向服务查询可用模型。服务不提供模型列表时关闭，这时只用自定义模型，且必须填写。',
  modelCapabilitiesLabel: '单模型能力覆盖',
  modelCapabilitiesDescription:
    '逐个模型指定能力。没写的模型能力为 chat、tool_calling、streaming、thinking，写了的为这里写的；都另加上适配器默认能力。没有 tool_calling 的不给工具，没有 streaming 的不走流式。不收思考字段的模型写成不含 thinking 的，就不发思考字段；能看图的模型要写上 vision。\n格式：<modelId>: <cap1>,<cap2>,...，每行一条。如：deepseek-flash: chat,tool_calling,streaming,thinking,vision\n可用能力：chat / tool_calling / vision / streaming / thinking 等。',
  providerCapabilitiesLabel: '适配器默认能力',
  providerCapabilitiesDescription: '给所有模型额外加上的能力，逗号分隔。例：chat,tool_calling,streaming',
  timeoutLabel: '停顿超时（秒）',
  timeoutDescription:
    '多久收不到新的生成内容算超时，持续输出（含思考）不算；不流式的请求要在这段时间内收到完整回复。0 为不限。',
  temperatureLabel: '温度',
  temperatureDescription: '0-2，越高越随机',
  maxTokensLabel: '最大 Token',
  maxTokensDescription:
    '单次回复最大生成 token 数，会思考的模型把思考也算在内；至多用上下文长度的四分之一。所接端点的上限更低时要填小。须为正整数，否则实例转为出错',
  contextLengthLabel: '上下文长度',
  contextLengthDescription: '模型上下文窗口大小。所接端点的窗口更小时要填小',
  strictToolCallsLabel: 'Strict 工具调用',
  strictToolCallsDescription: '开启后所有工具定义都用 strict 模式，模型给的参数严格符合 JSON Schema。',
  forceJsonOutputLabel: '强制 JSON 输出',
  forceJsonOutputDescription:
    '开启后不带工具的请求要求模型输出 JSON，配合角色卡的输出格式使用。系统提示里须含 json 字样。',
  thinkingLevelsLabel: '思考档位',
  thinkingLevelsDescription:
    '逗号分隔，由浅到深，写的是发给 DeepSeek 的值：off 关闭思考；on 开启思考、不指定强度；其余值开启思考，并作为 reasoning_effort 发（官方认 low、high、max）。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带思考字段。',
  thinkingDefaultLabel: '默认档位',
  thinkingDefaultDescription:
    '会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  thinkingBackgroundLabel: '后台调用档位',
  thinkingBackgroundDescription:
    '摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-llm-deepseek', language: 'zh-CN', source: SOURCE, locales: { en } });
