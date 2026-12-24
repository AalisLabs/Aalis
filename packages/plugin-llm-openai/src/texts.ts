// 本插件自己的原文字典：配置项，与端点不收思考字段时接在报错末尾的那句（其余报错在 @aalis/util-openai-compat）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  thinkingRejected:
    '如果是因为思考字段被拒（这次按档位「{level}」发了）：模型 {model} 不收这个字段时，在单模型能力覆盖里给它写不含 thinking 的能力；只是不认这个值时，改思考档位，或换思考档位的写法',
  apiKeyDescription: 'OpenAI API 密钥（本地服务可留空）',
  baseUrlLabel: 'API 地址',
  baseUrlDescription:
    '写到版本段为止，如 https://api.openai.com/v1；插件在后面拼 /chat/completions 与 /models。也可填其他兼容服务的地址。',
  customModelsLabel: '自定义模型',
  customModelsDescription:
    '手动添加的模型名称（每行一个或逗号分隔）。用于补充自动发现列表中未出现的模型。与自动发现重复时会提示去重。',
  discoverModelsLabel: '自动发现模型',
  discoverModelsDescription:
    '启动时向服务查询可用模型，之后可在 WebUI 刷新。服务不提供模型列表时关闭，这时只用自定义模型（必填），也不能刷新。',
  modelCapabilitiesLabel: '单模型能力覆盖',
  modelCapabilitiesDescription:
    '逐个模型指定能力。没写的模型能力为 chat、tool_calling、streaming、thinking，写了的为这里写的；都另加上适配器默认能力。没有 tool_calling 的不给工具，没有 streaming 的不走流式。不收思考字段的模型写成不含 thinking 的，就不发思考字段；能看图的模型要写上 vision。\n格式：<modelId>: <cap1>,<cap2>,...，每行一条。如：gpt-4o: chat,tool_calling,streaming,vision\n可用能力：chat / tool_calling / vision / streaming / thinking 等。',
  providerCapabilitiesLabel: '适配器默认能力',
  providerCapabilitiesDescription: '给所有模型额外加上的能力，逗号分隔。例：chat,tool_calling,streaming',
  timeoutLabel: '停顿超时（秒）',
  timeoutDescription:
    '多久收不到新的生成内容算超时，持续输出不算；不流式的请求要在这段时间内收到完整回复。模型不输出思考内容或输入很长时宜调大。0 为不限。',
  temperatureLabel: '温度',
  temperatureDescription:
    '0-2，越高越随机。不填就不发温度，后台任务在请求里自带的温度也不发，一律按端点自己的默认；填了之后，自带温度的请求按它自带的发，其余按这里的。OpenAI 官方的推理模型只收默认温度，要空着。',
  maxTokensLabel: '最大 Token',
  maxTokensDescription:
    '单次回复最大生成 token 数，会思考的模型把思考也算在内；至多用上下文长度的四分之一。须为正整数，否则实例转为出错',
  maxTokensParamLabel: '输出上限的字段',
  maxTokensParamDescription:
    '「最大 Token」写进哪个字段。多数兼容端点认 max_tokens；OpenAI 官方的推理模型只认 max_completion_tokens。',
  contextLengthLabel: '上下文长度',
  contextLengthDescription: '模型上下文窗口大小',
  thinkingParamLabel: '思考档位的写法',
  thinkingParamEffort: 'reasoning_effort：档位原样发（OpenAI 官方与多数兼容端点）',
  thinkingParamThinking:
    'thinking.type：off 关、on 开，其余值开启思考并作为 reasoning_effort 发（DeepSeek 风格的端点或中转）',
  thinkingParamDescription:
    '思考档位怎么写进请求。换写法时把思考档位、默认档位与后台调用档位一起改：thinking.type 写法常用 off, on，默认 on，后台 off。',
  thinkingLevelsLabel: '思考档位',
  thinkingLevelsDescription:
    '逗号分隔，由浅到深，写的是发给端点的值，按「思考档位的写法」写进请求。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带思考字段。',
  thinkingDefaultLabel: '默认档位',
  thinkingDefaultDescription:
    '会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  thinkingBackgroundLabel: '后台调用档位',
  thinkingBackgroundDescription:
    '摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-llm-openai', language: 'zh-CN', source: SOURCE, locales: { en } });
