// 本包自己的原文字典：思考档位的通用名字，提供者思考档位配置的错误，请求带了模型没有的思考档位时的报错，模型引用不合形状
// 时的原因，取不到网址形式的图片时的原因，瞬时失败重试时报的进度，报错带上底层原因的写法
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  withCause: '{error} ← {detail}',
  incompleteStream: '模型应答流缺少结束标记或数据不完整',
  levelOff: '关',
  levelOn: '开',
  levelMinimal: '最低',
  levelLow: '低',
  levelMedium: '中',
  levelHigh: '高',
  levelXhigh: '很高',
  levelMax: '最高',
  levelRepeated: '思考档位里「{level}」写了两遍',
  defaultNotListed: '默认档位「{level}」不在思考档位（{levels}）里',
  backgroundNotListed: '后台调用档位「{level}」不在思考档位（{levels}）里',
  noSuchLevel: '模型 {model} 没有思考档位「{level}」',
  badModelRef: '要是带 provider 与 model 的对象，两项都是非空字符串',
  imageStatus: '取图片的应答是 {status}',
  imageEmpty: '图片应答正文为空',
  imageTooLarge: '图片超过 {max} 字节的上限',
  retryWaiting: '模型请求没成，{seconds} 秒后第 {n} 次重试',
  retryRecovered: '模型连接已恢复',
  retryFailed: '第 {n} 次重试没成',
  retryStopped: '重试已停下',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/api-llm', language: 'zh-CN', source: SOURCE, locales: { en } });
