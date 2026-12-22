import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  type KernelFailure,
  lifecycle,
  optional,
  provide,
  services,
  setFailureWords,
} from '../../packages/kernel/src/index.js';

// 内核抛的错只有代号与数据，不写句子：带出内核的那一层在装载时给一个写句子的函数，造错误的当时就配上。

const svc = defineService<{ ping(): string }>('kf-svc');
const impl = { ping: () => 'pong' };
type Failures = { [C in KernelFailure['code']]: [Omit<Extract<KernelFailure, { code: C }>, 'code'>, () => unknown] };

/** 新开一个内核，取它根激活上的几样能力 */
const root = () => new Kernel({ report() {} }).bind({ provide, services, svc: optional(svc) });

/** 类型上写不出来的插件定义 */
const define = (definition: Record<string, unknown>) =>
  definePlugin(definition as unknown as Parameters<typeof definePlugin>[0]);
const apply = () => {};

/** 每个代号带的数据，与抛出它的一次调用 */
const FAILURES: Failures = {
  'service-unavailable': [{ service: 'kf-svc', consumer: 'root', provider: undefined }, () => root().svc.use.ping()],
  'exclusive-conflict': [
    { service: 'kf-svc' },
    () => {
      const { provide } = root();
      provide.use(svc, impl, { exclusive: true });
      provide.use(svc, impl, { entryId: 'b' });
    },
  ],
  'provide-invalid-descriptor': [{}, () => root().provide.use({ name: ' ' } as typeof svc, impl)],
  'provide-empty-implementation': [{ service: 'kf-svc' }, () => root().provide.use(svc, null as never)],
  'provide-invalid-priority': [
    { service: 'kf-svc', priority: Number.NaN },
    () => root().provide.use(svc, impl, { priority: Number.NaN }),
  ],
  'service-name-empty': [{}, () => defineService(' ')],
  'builtin-unknown-identity': [{ service: 'lifecycle' }, () => root().services.use.get(lifecycle)!(Symbol('stranger'))],
  'plugin-uses-not-plain': [{ plugin: 'p' }, () => define({ name: 'p', uses: [], apply })],
  'plugin-uses-reserved-key': [
    { plugin: 'p', key: '__proto__' },
    () => define({ name: 'p', uses: { ['__proto__']: {} }, apply }),
  ],
  'plugin-uses-invalid-descriptor': [
    { plugin: 'p', key: 'x' },
    () => define({ name: 'p', uses: { x: { name: 'kf-svc' } }, apply }),
  ],
  'plugin-apply-not-function': [{ plugin: 'p' }, () => define({ name: 'p' })],
  'activation-closing': [
    { instance: 'p' },
    async () => {
      const { plugins } = new Kernel({ report() {} });
      let signal!: AbortSignal;
      const apply = (caps: { lifecycle: { use: { signal: AbortSignal } } }) => {
        signal = caps.lifecycle.use.signal;
        return new Promise<void>(() => {});
      };
      void plugins.register(definePlugin({ name: 'p', uses: { lifecycle }, apply }));
      while (!signal) await Promise.resolve();
      // 还在初始化就被卸载：取消信号当场断开
      void plugins.unload('p');
      signal.throwIfAborted();
    },
  ],
};
const CASES = Object.entries(FAILURES);

async function thrownBy(run: () => unknown): Promise<Error & Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Error & Record<string, unknown>;
  }
  throw new Error('没有抛错');
}

describe('内核抛的错：代号与数据（接口约定「信号与失败」）', () => {
  it.each(CASES)('%s：没给写句子的函数时，消息就是代号，数据挂在错误上', async (code, [data, run]) => {
    const error = await thrownBy(run);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(code);
    const { name: _, ...own } = error;
    expect(own).toEqual(code === 'activation-closing' ? data : { code, ...data });
  });

  it.each(
    CASES.filter(([code]) => code !== 'activation-closing'),
  )('%s：调用栈从抛出的那一处起，内核造错误的那一层不占位置', async (_, [, run]) => {
    const { stack } = await thrownBy(run);
    expect(stack).toContain('packages/kernel/src/');
    expect(stack).not.toContain('types/codes');
  });

  it.each(['a', ''])('钉住的那一条登记（id 是 %j）撤回之后：service-unavailable 另带 provider', async entryId => {
    const { provide, svc: handle } = root();
    const off = provide.use(svc, impl, { entryId });
    const pinned = handle.list()[0].use;
    off();
    const error = await thrownBy(() => pinned.ping());
    expect(error.name).toBe('ServiceUnavailableError');
    expect({ ...error }).toMatchObject({ code: 'service-unavailable', service: 'kf-svc', provider: entryId });
  });

  it('取消信号的原因是标准的 AbortError：DOMException 自己的 code 不动', async () => {
    const reason = await thrownBy(FAILURES['activation-closing'][1]);
    expect(reason).toBeInstanceOf(DOMException);
    expect(reason.name).toBe('AbortError');
    expect(reason.code).toBe(DOMException.ABORT_ERR);
  });
});

describe('setFailureWords：句子由带出内核的那一层写（接口约定「信号与失败」）', () => {
  afterEach(() => setFailureWords(what => ({ message: what.code })));

  it.each(CASES)('%s：消息取它写的句子，它另交回的原样挂上；函数拿到的就是代号与数据，一次失败只写一次', async (code, [
    data,
    run,
  ]) => {
    const seen: KernelFailure[] = [];
    const text = { any: 'thing' };
    setFailureWords(what => {
      seen.push(what);
      return { message: `句子：${what.code}`, text };
    });
    const error = await thrownBy(run);
    expect(seen).toEqual([{ code, ...data }]);
    expect(error.message).toBe(`句子：${code}`);
    expect(error.text).toBe(text);
    expect(error).toMatchObject(data);
  });

  it('另交回的盖不过内核挂的：与数据同名的以内核的为准，给 code 与 name 写值的类型上就不收', async () => {
    // @ts-expect-error code 是内核的代号，DOMException 上是标准的数值
    setFailureWords(what => ({ ...what, message: '' }));
    // @ts-expect-error name 是认错误用的
    setFailureWords(() => ({ message: '', name: 'Other' }));
    setFailureWords(() => ({ message: '', service: 'other', instance: 'other' }));
    expect(await thrownBy(FAILURES['exclusive-conflict'][1])).toMatchObject({ service: 'kf-svc' });
    expect(await thrownBy(FAILURES['activation-closing'][1])).toMatchObject({ instance: 'p' });
  });
});
