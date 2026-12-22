import { describe, expect, it } from 'vitest';
import { App, defineService, type KernelFailure, lifecycle, provide } from '../../packages/core/src/index.js';
import { failureWords } from '../../packages/core/src/kernel-failures.js';
import { isTextError, resolveText } from '../../packages/schema-i18n/src/index.js';
import { checkCodesDoc } from '../helpers/kernel-codes-doc.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 内核抛的错只有代号与数据，句子由 core 写：每个代号写成哪一句、英文界面上是哪一句。

type Failures = { [C in KernelFailure['code']]: [Omit<Extract<KernelFailure, { code: C }>, 'code'>, string, string][] };

const TWO_CORES = 'https://aalis.acenyan.com/guide/third-party-plugin#two-cores';

const SENTENCES = {
  'service-unavailable': [
    [
      { service: 's', consumer: 'p' },
      '服务 "s" 不可用（"p" 声明的依赖当前没有提供者）',
      'Service "s" is unavailable (nothing provides this dependency of "p" right now)',
    ],
    [
      { service: 's', consumer: 'p', provider: 'a' },
      '服务 "s" 不可用（"p" 钉住的 "a" 那条登记已失效，同一个 id 的现有登记要重新取句柄）',
      'Service "s" is unavailable (the registration of "a" that "p" holds on to is gone; get a new handle for the current one with the same id)',
    ],
    [
      { service: 's', consumer: 'p', provider: '' },
      '服务 "s" 不可用（"p" 钉住的 "" 那条登记已失效，同一个 id 的现有登记要重新取句柄）',
      'Service "s" is unavailable (the registration of "" that "p" holds on to is gone; get a new handle for the current one with the same id)',
    ],
  ],
  'exclusive-conflict': [
    [
      { service: 's' },
      '服务 "s" 为独占登记，不能添加另一个提供者',
      'Service "s" is registered exclusively, so another provider cannot be added',
    ],
  ],
  'provide-invalid-descriptor': [
    [
      {},
      'provide 的第一个参数不是服务描述符（应为 defineService 的结果）',
      'The first argument of provide is not a service descriptor (it must come from defineService)',
    ],
  ],
  'provide-empty-implementation': [
    [{ service: 's' }, 'provide 的实现不能为空', 'The implementation given to provide must not be empty'],
  ],
  'provide-invalid-priority': [
    [
      { service: 's', priority: Number.NaN },
      'provide 的 priority 必须是有限数字（收到 NaN）',
      'The priority given to provide must be a finite number (got NaN)',
    ],
  ],
  'service-name-empty': [[{}, '服务 name 不能为空', 'The service name must not be empty']],
  'builtin-unknown-identity': [
    [
      { service: 'lifecycle' },
      '内置服务 "lifecycle" 收到的身份不属于任何在册的激活',
      'The identity given to the built-in service "lifecycle" does not belong to any live activation',
    ],
  ],
  'plugin-uses-not-plain': [
    [
      { plugin: 'p' },
      '插件 "p" 的 uses 必须是纯对象（不能是数组或原始值）',
      'uses of plugin "p" must be a plain object (not an array or a primitive)',
    ],
  ],
  'plugin-uses-reserved-key': [
    [
      { plugin: 'p', key: '__proto__' },
      '插件 "p" 的 uses 不能有名为 __proto__ 的键',
      'uses of plugin "p" must not have a key named __proto__',
    ],
  ],
  'plugin-uses-invalid-descriptor': [
    [
      { plugin: 'p', key: 'x' },
      `插件 "p" 的 uses.x 不是服务描述符（应为 defineService 的结果）。进程里装了两份 @aalis/kernel 时另一份造的也不收，排查见 ${TWO_CORES}`,
      `uses.x of plugin "p" is not a service descriptor (it must come from defineService). When two copies of @aalis/kernel are installed, descriptors made by the other copy are rejected too; see ${TWO_CORES}`,
    ],
  ],
  'plugin-apply-not-function': [
    [{ plugin: 'p' }, '插件 "p" 的 apply 必须是函数', 'apply of plugin "p" must be a function'],
  ],
  'activation-closing': [
    [{ instance: 'p' }, '激活 "p" 正在关', 'Activation "p" is closing'],
    // 宿主根的登记位次是空串，它的激活叫 root
    [{ instance: '' }, '激活 "root" 正在关', 'Activation "root" is closing'],
  ],
} satisfies Failures;

describe('failureWords：内核抛的每个代号写成什么句子', () => {
  it.each(
    Object.entries(SENTENCES).flatMap(([code, samples]) =>
      samples.map(([data, source, english]) => ({ what: { code, ...data } as KernelFailure, source, english })),
    ),
  )('$what.code：$source', ({ what, source, english }) => {
    const { message, text, status } = failureWords(what);
    expect({ message, status }).toEqual({ message: source, status: 500 });
    expect(resolveText(text, ['en'])).toBe(english);
  });

  it('docs/core/kernel-codes.md 的表：代号与各自带的数据都对得上', () => {
    const data = Object.entries(SENTENCES).map(([code, samples]) => [
      code,
      samples.flatMap(([own]) => Object.keys(own)),
    ]);
    checkCodesDoc('抛错', Object.fromEntries(data));
  });
});

function thrownBy(run: () => unknown): Error & Record<string, unknown> {
  try {
    run();
  } catch (error) {
    return error as Error & Record<string, unknown>;
  }
  throw new Error('没有抛错');
}

describe('经 core 用内核时，抛出来的错误已经配好句子', () => {
  it('不靠 App：定义时抛的也有，message 是原文，界面按读者语言取', () => {
    const error = thrownBy(() => defineService(' '));
    expect(error.message).toBe('服务 name 不能为空');
    expect(error.code).toBe('service-name-empty');
    if (!isTextError(error)) throw new Error('没有挂文字对象');
    expect(resolveText(error.text, ['en'])).toBe('The service name must not be empty');
  });

  it('App 里抛的同样有；status 是 500：不是请求方写错了，HTTP 出口不当成 400', () => {
    const { provide: host } = new App({ logger: silentLogger() }).bind({ provide });
    const svc = defineService<object>('kf-core');
    host.use(svc, {}, { exclusive: true });
    const error = thrownBy(() => host.use(svc, {}));
    expect(error).toMatchObject({
      name: 'Error',
      message: '服务 "kf-core" 为独占登记，不能添加另一个提供者',
      code: 'exclusive-conflict',
      service: 'kf-core',
      status: 500,
    });
    expect(isTextError(error)).toBe(true);
    // 日志写的是调用栈，首行与普通错误一样
    expect(error.stack).toMatch(/^Error: 服务 "kf-core"/);
  });

  it('取消信号的原因同样有：仍是标准的 AbortError，另带文字对象与 status', async () => {
    const app = new App({ logger: silentLogger() });
    const { signal } = app.bind({ lifecycle }).lifecycle.use;
    await app.stop();
    expect(signal.reason).toBeInstanceOf(DOMException);
    expect(signal.reason).toMatchObject({ name: 'AbortError', message: '激活 "root" 正在关', status: 500 });
    if (!isTextError(signal.reason)) throw new Error('没有挂文字对象');
    expect(resolveText(signal.reason.text, ['en'])).toBe('Activation "root" is closing');
  });
});
