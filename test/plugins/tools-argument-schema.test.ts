import { App } from '@aalis/core';
import { afterEach, describe, expect, it } from 'vitest';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 执行器在过守卫与调处理函数之前，把参数对着工具的参数表核一遍：处理函数收到的值合得上 type、enum、items，以及各层的
// properties 与 required。

const apps: App[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.stop()));
});

/** 登记一个参数表是 parameters 的工具，交回「用这些参数调一次」：放行时是 'ok'，拒绝时是错误文字 */
async function tool(
  parameters: { properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean },
  policy: { level: number; confirm: boolean } = { level: 0, confirm: false },
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  provideEvents(app);
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  const { tools } = app.bind({ tools: toolsService });
  const received: Record<string, unknown>[] = [];
  let judged = 0;
  tools.use.setExecutionGuard(async () => {
    judged++;
    return { ok: true };
  });
  tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'probe', description: '探针', parameters: { type: 'object', ...parameters } },
    },
    policy,
    handler: async args => {
      received.push(args);
      return 'ok';
    },
  });
  const call = async (args: Record<string, unknown>): Promise<string> => {
    const { content } = await tools.use.execute('probe', args, toolRequest({ sessionId: 's', platform: 'test' }));
    return content === 'ok' ? content : JSON.parse(content).error;
  };
  return { call, received, judged: () => judged };
}

const one = async (schema: unknown, value: unknown) => (await tool({ properties: { x: schema } })).call({ x: value });

describe('参数对着参数表核类型', () => {
  it.each([
    ['string', 'a', 5],
    ['number', 1.5, '5'],
    ['integer', 5.0, 5.5],
    ['boolean', false, 'true'],
    ['object', {}, []],
    ['array', [], {}],
    ['null', null, 0],
  ])('%s：合得上的放行，别的拒绝，不代为转换', async (type, good, bad) => {
    expect(await one({ type }, good)).toBe('ok');
    expect(await one({ type }, bad)).toBe(`参数 "x" 要是 ${type}`);
  });

  it('type 是几个类型时合得上一个就放行', async () => {
    const schema = { type: ['string', 'null'] };
    expect(await one(schema, 'a')).toBe('ok');
    expect(await one(schema, null)).toBe('ok');
    expect(await one(schema, 5)).toBe('参数 "x" 要是 string 或 null');
  });

  it('参数表没写收 null 的，写成 null 拒绝，并说不用的可选参数不要写', async () => {
    expect(await one({ type: 'string' }, null)).toBe('参数 "x" 要是 string；不用的可选参数不要写');
    expect(await one({ enum: ['a'] }, null)).toBe('参数 "x" 只能是 "a"；不用的可选参数不要写');
  });

  it('enum 只收列出的值', async () => {
    const schema = { type: 'string', enum: ['a', 'b'] };
    expect(await one(schema, 'b')).toBe('ok');
    expect(await one(schema, 'c')).toBe('参数 "x" 只能是 "a"、"b"');
    expect(await one({ enum: [1, null] }, null)).toBe('ok');
  });

  it('数组逐项核，报第一个合不上的', async () => {
    const schema = { type: 'array', items: { type: 'array', items: { type: 'number' } } };
    expect(await one(schema, [[1], [2, 3]])).toBe('ok');
    expect(await one(schema, [[1], [2, '3', '4'], '5'])).toBe('参数 "x[1][1]" 要是 number');
  });

  it('嵌套对象核各层的 properties 与 required，没写进参数表的键不管', async () => {
    const schema = {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'integer' } }, required: ['id'] },
    };
    expect(await one(schema, [{ id: 'a', other: 1 }])).toBe('ok');
    expect(await one(schema, [{ id: 'a' }, { n: '1' }])).toBe('缺少必填参数 "x[1].id"；参数 "x[1].n" 要是 integer');
  });

  it('几处出入一次说全', async () => {
    const { call } = await tool({
      properties: { a: { type: 'string' }, b: { type: 'number' }, c: {} },
      required: ['c'],
      additionalProperties: false,
    });
    expect(await call({ a: 1, b: 'x', d: 1 })).toBe(
      '缺少必填参数 "c"；参数 "a" 要是 string；参数 "b" 要是 number；' +
        '包含未知参数 "d"。工具 probe 支持的参数: "a", "b", "c"',
    );
  });

  it('没写 additionalProperties: false 的，多出来的键照交给处理函数', async () => {
    const { call, received } = await tool({ properties: {} });
    expect(await call({ other: 1 })).toBe('ok');
    expect(received).toEqual([{ other: 1 }]);
  });

  it('关键字只管它那一类值：properties 与 required 不管数组，items 不管对象', async () => {
    const schema = { properties: { a: { type: 'string' } }, required: ['a'], items: { type: 'string' } };
    expect(await one(schema, ['b'])).toBe('ok');
    expect(await one(schema, { a: 'b', c: 1 })).toBe('ok');
    expect(await one(schema, 5)).toBe('ok');
  });

  it.each([
    ['不认识的类型词', { type: 'file' }, 5],
    ['几个类型里有不认识的', { type: ['string', 'file'] }, 5],
    ['按位次写的 items', { type: 'array', items: [{ type: 'string' }] }, [5]],
    ['enum 里有对象', { enum: [{ a: 1 }] }, { a: 1 }],
    ['写成布尔的一层', true, 5],
    ['nullable 不是这里认的关键字', { nullable: true }, null],
    ['没核的关键字', { type: 'string', maxLength: 1 }, 'ab'],
  ])('写法认不出的不拦：%s', async (_name, schema, value) => {
    expect(await one(schema, value)).toBe('ok');
  });

  it('值是 undefined 的当没写', async () => {
    const { call } = await tool({ properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a'] });
    expect(await call({ a: 'x', b: undefined })).toBe('ok');
    expect(await call({ a: undefined })).toBe('缺少必填参数 "a"');
  });

  it('合不上的在过守卫之前拒绝，处理函数收不到', async () => {
    const { call, received, judged } = await tool(
      { properties: { a: { type: 'number' } } },
      { level: 2, confirm: true },
    );
    expect(await call({ a: '5' })).toBe('参数 "a" 要是 number');
    expect(judged()).toBe(0);
    expect(received).toEqual([]);
    expect(await call({ a: 5 })).toBe('ok');
    expect(judged()).toBe(1);
    expect(received).toEqual([{ a: 5 }]);
  });
});
