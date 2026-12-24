import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  chatModelPicker,
  entryIdOf,
  estimateMsgTokens,
  estimateTextTokens,
  fitPage,
  idleTimeout,
  largestFitting,
  MODEL_REF_TEXT,
  modelRefOf,
  type ReplyDelta,
  type ReplyText,
  reasoningSplitter,
  requestedThinking,
  splitReasoning,
  thinkingLevelsOf,
} from '../../packages/api-llm/src/index.js';
import { parseModelCapabilities } from '../../packages/api-llm/src/provider.js';
import { readFieldValue } from '../../packages/schema-config/src/index.js';
import { isTextError, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';

describe('chatModelPicker', () => {
  it('取能对话的模型；连着取不到时只在第一次调 onMissing，取到之后复位', () => {
    const chat = { id: 'zz-llm/chat', use: { id: 'chat', capabilities: ['chat'] } };
    const embed = { id: 'zz-llm/embed', use: { id: 'embed', capabilities: ['embedding'] } };
    let entries: unknown[] = [embed];
    let missing = 0;
    const pick = chatModelPicker({ list: () => entries as never }, () => missing++);
    expect([pick(), pick(), missing]).toEqual([undefined, undefined, 1]);
    entries = [embed, chat];
    expect(pick()).toBe(chat);
    entries = [];
    expect([pick(), missing]).toEqual([undefined, 2]);
  });
});

it('单模型能力忽略空行和注释，按逗号拆分并去掉空项', () => {
  expect([...parseModelCapabilities(' \n #m: chat\nm: chat, , vision,\n')]).toEqual([['m', ['chat', 'vision']]]);
});

describe('estimateTextTokens', () => {
  it('单个非中日韩字符也计入估算', () => {
    expect(estimateTextTokens('a')).toBe(1);
  });

  it('纯 ASCII：约 3.5 字符 / token', () => {
    const t = estimateTextTokens('hello world this is a test');
    // 26 字符 / 3.5 ≈ 8
    expect(t).toBeGreaterThanOrEqual(7);
    expect(t).toBeLessThanOrEqual(9);
  });

  it('纯 CJK：~1.5 token / 字符', () => {
    const t = estimateTextTokens('你好世界这是测试');
    // 8 字符 × 1.5 = 12
    expect(t).toBe(12);
  });

  it('数字、标点与别的文字：2 字符 / token', () => {
    expect(estimateTextTokens('1234567890')).toBe(5);
    expect(estimateTextTokens('{"":[],}')).toBe(4);
    expect(estimateTextTokens('Привет')).toBe(3);
  });

  it('混着的加起来，不足一个的一段进一', () => {
    // hello 与空格 6 个轻的、三个数字：(6 × 4 + 3 × 7) / 14 = 3.2
    expect(estimateTextTokens('hello 123')).toBe(4);
    // 前一段 2，两个字 3
    expect(estimateTextTokens('hello 你好')).toBe(5);
  });

  it('空字符串返回 0', () => {
    expect(estimateTextTokens('')).toBe(0);
  });
});

describe('estimateMsgTokens', () => {
  it('单条消息基线开销 4 tokens', () => {
    const msg: Message = { role: 'user', content: '' };
    expect(estimateMsgTokens(msg)).toBe(4);
  });
});

describe('idleTimeout', () => {
  it('pause 到 resume 之间不计时，resume 之后接着计、不从头计', async () => {
    const timer = idleTimeout(500);
    await sleep(200);
    timer.pause();
    await sleep(700);
    expect(timer.signal.aborted, '暂停期间也计了时').toBe(false);

    timer.resume();
    await sleep(450);
    expect(timer.signal.reason, 'resume 之后从头计了').toMatchObject({ name: 'TimeoutError' });
  });

  it('没暂停时调 resume 不起作用：仍只有一个计时，touch 照常重新计时', async () => {
    const timer = idleTimeout(500);
    timer.resume();
    timer.resume();
    await sleep(300);
    timer.touch();
    await sleep(350);
    expect(timer.signal.aborted, '多挂了一个计时').toBe(false);
  });

  it('已暂停时再调 pause 不起作用：剩下的时间只算第一次暂停时的', async () => {
    const timer = idleTimeout(500);
    await sleep(150);
    timer.pause();
    await sleep(300);
    timer.pause();
    timer.resume();
    await sleep(200);
    expect(timer.signal.aborted, '第二次暂停把暂停期间也扣掉了').toBe(false);
  });
});

describe('模型引用的文字写法', () => {
  it('条目 id 拆成提供者实例 id 与模型 id：跳过 npm scope，模型 id 里的斜杠留在模型里', () => {
    expect(modelRefOf('@aalis/plugin-llm-openai:main/gpt-4o')).toEqual({
      provider: '@aalis/plugin-llm-openai:main',
      model: 'gpt-4o',
    });
    expect(modelRefOf('<提供者>/<厂商>/<模型>')).toEqual({ provider: '<提供者>', model: '<厂商>/<模型>' });
    expect(modelRefOf('@scope/<提供者>/<厂商>/<模型>')).toEqual({
      provider: '@scope/<提供者>',
      model: '<厂商>/<模型>',
    });
  });

  it('拆不出非空的两段时为 undefined', () => {
    for (const text of ['', '<只有提供者>', '<提供者>/', '/<模型>', '@scope/<提供者>', '@scope//<模型>']) {
      expect(modelRefOf(text), text).toBeUndefined();
    }
  });

  it('写成文字就是条目 id，与 /model 列出的写法一致，读回来相同', () => {
    const ref = { provider: '@aalis/plugin-llm-openai:main', model: '<厂商>/<模型>' };
    expect(entryIdOf(ref)).toBe('@aalis/plugin-llm-openai:main/<厂商>/<模型>');
    expect(MODEL_REF_TEXT.fromText(MODEL_REF_TEXT.toText(ref))).toEqual(ref);
  });

  it('字段展开 MODEL_REF_TEXT：服务与模型都要是非空字符串', () => {
    const field = { type: 'llm-ref', label: '模型', ...MODEL_REF_TEXT } as const;
    expect(readFieldValue(field, { provider: '<服务>', model: '<模型>' })).toEqual({
      value: { provider: '<服务>', model: '<模型>' },
    });
    for (const value of ['x', { provider: 1, model: {} }, { provider: '<服务>' }, { provider: '', model: '<模型>' }]) {
      expect(readFieldValue(field, value), JSON.stringify(value)).toHaveProperty('invalid');
    }
  });
});

describe('thinkingLevelsOf', () => {
  it('逗号分隔、去首尾空白、空项不算，按写的次序；默认与后台照写', () => {
    expect(toSource(thinkingLevelsOf({ levels: ' off, low ,,high ', default: 'high', background: 'off' }))).toEqual({
      levels: [
        { id: 'off', label: '关' },
        { id: 'low', label: '低' },
        { id: 'high', label: '高' },
      ],
      default: 'high',
      background: 'off',
    });
  });

  it('认得的值取通用名字，off 与 none 都是关，别的照写；en 读者读英文', () => {
    const ids = ['off', 'none', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'turbo'];
    const levels = thinkingLevelsOf({ levels: ids.join(','), default: 'on', background: 'off' })?.levels ?? [];
    expect(levels.map(level => toSource(level.label))).toEqual([
      '关',
      '关',
      '开',
      '最低',
      '低',
      '中',
      '高',
      '很高',
      '最高',
      'turbo',
    ]);
    const english = levels.map(({ label }) => (typeof label === 'string' ? label : resolveText(label, ['en'])));
    expect(english).toEqual(['Off', 'Off', 'On', 'Minimal', 'Low', 'Medium', 'High', 'Extra high', 'Max', 'turbo']);
  });

  it('列表空着时为 undefined（模型不能调档），默认与后台不查', () => {
    expect(thinkingLevelsOf({ levels: ' , ', default: 'zz', background: '' })).toBeUndefined();
  });

  it('同一个值写两遍、默认或后台不在列表里：抛配置错误，消息写明是哪个值', () => {
    const cases = [
      [{ levels: 'off, high, off', default: 'high', background: 'off' }, '思考档位里「off」写了两遍'],
      [{ levels: 'off, high', default: 'max', background: 'off' }, '默认档位「max」不在思考档位（off, high）里'],
      [{ levels: 'off, high', default: 'high', background: 'low' }, '后台调用档位「low」不在思考档位（off, high）里'],
    ] as const;
    for (const [spec, message] of cases) {
      expect(() => thinkingLevelsOf(spec), message).toThrow(expect.objectContaining({ name: 'ConfigError', message }));
    }
  });
});

describe('requestedThinking', () => {
  const model = {
    id: 'zz-model',
    thinking: {
      levels: [
        { id: 'off', label: '关' },
        { id: 'on', label: '开' },
      ],
      default: 'on',
      background: 'off',
    },
  };

  it('带了按带的，没带按模型的默认档；模型不能调时没带为 undefined', () => {
    expect(requestedThinking(model, { think: 'off' })).toBe('off');
    expect(requestedThinking(model, {})).toBe('on');
    expect(requestedThinking({ id: 'zz-plain' }, {})).toBeUndefined();
  });

  it('带了模型没有的档位：抛给人看的错（api-llm 的字典），en 读者读到英文', () => {
    let thrown: unknown;
    try {
      requestedThinking(model, { think: 'max' });
    } catch (err) {
      thrown = err;
    }
    expect(isTextError(thrown) && resolveText(thrown.text, ['en'])).toBe('Model zz-model has no thinking level “max”');
  });
});

describe('思考内容的拆分', () => {
  /** 各段依次 push、最后 end，拼出整次回复的正文与思考 */
  function run(deltas: ReplyDelta[]): ReplyText {
    const split = reasoningSplitter();
    const parts = [...deltas.map(delta => split.push(delta)), split.end()];
    return { content: parts.map(p => p.content).join(''), reasoning: parts.map(p => p.reasoning).join('') };
  }

  it('只看正文：整段一次、逐字符流式与 splitReasoning 三种喂法结果相同', () => {
    const cases: Array<[string, string, ReplyText]> = [
      ['开头的一段算思考', '<think>x</think>答', { content: '答', reasoning: 'x' }],
      ['只有开标签（被输出上限截断）：开标签之后全是思考', '<think>想到一半', { content: '', reasoning: '想到一半' }],
      ['开标签前有空白：空白算正文，标签照认', '\n <think>x</think>答', { content: '\n 答', reasoning: 'x' }],
      [
        '正文已经开始后出现的照原样',
        '写法：<think>放推理</think>',
        { content: '写法：<think>放推理</think>', reasoning: '' },
      ],
      ['只有闭标签：不认', 'x</think>答', { content: 'x</think>答', reasoning: '' }],
      [
        '第二段 <think> 块是正文',
        '<think>a</think>答<think>b</think>',
        { content: '答<think>b</think>', reasoning: 'a' },
      ],
      ['结束时留着的开标签半截按正文', '<thi', { content: '<thi', reasoning: '' }],
      ['结束时思考里留着的闭标签半截按思考', '<think>想</th', { content: '', reasoning: '想</th' }],
      ['不是 <think> 的标签照原样', '<b>粗</b>', { content: '<b>粗</b>', reasoning: '' }],
      ['没有标签', '答', { content: '答', reasoning: '' }],
      ['没有正文', '', { content: '', reasoning: '' }],
    ];
    for (const [name, text, expected] of cases) {
      expect(splitReasoning({ content: text }), name).toEqual(expected);
      expect(run([{ content: text }]), name).toEqual(expected);
      expect(run([...text].map(content => ({ content }))), name).toEqual(expected);
    }
  });

  it('标签跨数据块：留到下一段再判', () => {
    expect(run([{ content: '<th' }, { content: 'ink>x</thi' }, { content: 'nk>答' }])).toEqual({
      content: '答',
      reasoning: 'x',
    });
  });

  it('没有正文的帧（工具调用）先到，之后的 <think> 仍算开头', () => {
    expect(run([{}, { content: '' }, { content: '<think>x</think>答' }])).toEqual({ content: '答', reasoning: 'x' });
  });

  it('思考字段与标签同时有：两者都算思考，字段的在前', () => {
    const expected = { content: '答', reasoning: '字段标签' };
    expect(splitReasoning({ content: '<think>标签</think>答', reasoning: '字段' })).toEqual(expected);
    expect(run([{ reasoning: '字段' }, ...[...'<think>标签</think>答'].map(content => ({ content }))])).toEqual(
      expected,
    );
  });

  it('不是字符串的字段当没有', () => {
    expect(splitReasoning({ content: null, reasoning: 42 })).toEqual({ content: '', reasoning: '' });
    expect(run([{ content: 7, reasoning: { text: 'x' } }, { content: '答' }])).toEqual({
      content: '答',
      reasoning: '',
    });
  });

  it('能定下的当段交出，只留可能是标签的半截', () => {
    const split = reasoningSplitter();
    expect(split.push({ content: '<think>想' })).toEqual({ content: '', reasoning: '想' });
    expect(split.push({ content: '法</thi' })).toEqual({ content: '', reasoning: '法' });
    expect(split.push({ content: 'nk>答' })).toEqual({ content: '答', reasoning: '' });
    expect(split.push({ content: '<thi' })).toEqual({ content: '<thi', reasoning: '' });
    expect(split.end()).toEqual({ content: '', reasoning: '' });
  });
});

it('largestFitting：文字照原文估、别的按 JSON 估，取放得下的最大一份；都放不下取最小的，不写上限取最大的', () => {
  // 每份四个引号：照原文两个 token，写成 JSON 要转义，多一倍
  expect(largestFitting(0, 9, n => '"'.repeat(4 * n), 10)).toHaveLength(20);
  expect(largestFitting(0, 9, n => ({ n, text: '字'.repeat(n) }), 16).n).toBe(5);
  expect(largestFitting(2, 9, n => '字'.repeat(n), 1)).toHaveLength(2);
  expect(largestFitting(0, 9, n => '字'.repeat(n))).toHaveLength(9);
});

it('fitPage：放得下时照 limit 给，放不下时给放得下的几条、至少一条；后面还有时写明下一页从哪起，超出末尾的是空的一页', () => {
  const list = ['甲', '乙', '丙', '丁', '戊'];
  const page = (offset: number, limit: number, maxTokens?: number) =>
    fitPage(list, { offset, limit, maxTokens }, (names, paging) => ({ ...paging, names }));
  const more = { matched: 5, limit: 2, offset: 1, returned: 2, has_more: true, next_offset: 3, names: ['乙', '丙'] };
  expect(JSON.parse(page(1, 2))).toStrictEqual(more);
  const last = { matched: 5, limit: 9, offset: 3, returned: 2, has_more: false, names: ['丁', '戊'] };
  expect(JSON.parse(page(3, 9))).toStrictEqual(last);
  // 三条正好放得下、四条放不下
  const three = estimateTextTokens(page(0, 3));
  expect(JSON.parse(page(0, 4, three))).toMatchObject({ returned: 3, next_offset: 3, names: ['甲', '乙', '丙'] });
  expect(JSON.parse(page(3, 5, 1))).toMatchObject({ returned: 1, next_offset: 4, names: ['丁'] });
  expect(JSON.parse(page(7, 5, 1))).toMatchObject({ returned: 0, has_more: false, names: [] });
});
