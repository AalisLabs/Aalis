import { describe, expect, it } from 'vitest';
import { runTscProbe } from '../helpers/tsc-probe.js';

// ════════════════════════════════════════════════════════════
// provide 按描述符约束实现类型：声明 increment(): number、注册返回
// string 的实现，必须在编译期被拒。入口是 uses 里的内置能力 provide，
// 签名是 provide(descriptor, impl)，不再接受服务名字符串。
//
// 负向用例不能放进 test/（test-types 检查要求 test/ 里没有类型错误），故写到临时目录、
// spawn tsc、断言错误落点。负向探针先确认「去掉错误就能编过」，免得断言无论如何都成立。
// ════════════════════════════════════════════════════════════

const GOOD = `import { definePlugin, defineService, provide } from '@aalis/kernel';

const x = defineService<{ increment(): number }>('x');
const impl = { increment: (): number => 1 };

definePlugin({
  name: 'probe-ok',
  uses: { provide },
  apply({ provide }) {
    provide.use(x, impl);
  },
});
`;

const BAD_IMPL = `import { definePlugin, defineService, provide } from '@aalis/kernel';

const x = defineService<{ increment(): number }>('x');

definePlugin({
  name: 'probe-bad-impl',
  uses: { provide },
  apply({ provide }) {
    provide.use(x, { increment: (): string => 'x' }); // BAD
  },
});
`;

const BAD_STRING = `import { definePlugin, defineService, provide } from '@aalis/kernel';

const x = defineService<{ increment(): number }>('x');
const impl = { increment: (): number => 1 };

definePlugin({
  name: 'probe-bad-string',
  uses: { provide },
  apply({ provide }) {
    provide.use('x', impl); // BAD
  },
});
`;

function badLineOf(source: string): number {
  return source.split('\n').findIndex(l => l.includes('// BAD')) + 1;
}

/** 正向样本只编译一次，三条用例共用 */
let goodErrs: string[] | undefined;
const good = (): string[] => (goodErrs ??= runTscProbe(GOOD));

describe('provide 生产者类型约束', () => {
  it('正向：defineService 的描述符 + 匹配的 impl → 编译通过', () => {
    const errs = good();
    expect(errs, `合法 provide(desc, impl) 必须放行，实际：${errs.join('\n') || '（零错误）'}`).toEqual([]);
  });

  it('负向：impl 类型不合描述符的提供者类型 → 编译失败', () => {
    expect(good(), '去掉错误行后必须能编过，否则本探针无论如何都会报错').toEqual([]);
    const errs = runTscProbe(BAD_IMPL);
    const line = badLineOf(BAD_IMPL);
    const atBad = errs.filter(e => e.includes(`fixture.ts(${line},`));
    expect(atBad.length, `第 ${line} 行应有类型错误，实际：${errs.join('\n') || '（零错误）'}`).toBeGreaterThan(0);
    expect(atBad.some(e => /string/.test(e) && /number/.test(e))).toBe(true);
  });

  it('负向：provide 传入服务名字符串 → 编译失败', () => {
    expect(good(), '去掉错误行后必须能编过，否则本探针无论如何都会报错').toEqual([]);
    const errs = runTscProbe(BAD_STRING);
    const line = badLineOf(BAD_STRING);
    const atBad = errs.filter(e => e.includes(`fixture.ts(${line},`));
    expect(
      atBad.length,
      `第 ${line} 行应有类型错误（须传描述符而非字符串），实际：${errs.join('\n') || '（零错误）'}`,
    ).toBeGreaterThan(0);
  });
});
