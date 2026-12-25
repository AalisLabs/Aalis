import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PromptContributionView } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { App, definePlugin, logger } from '../../packages/core/src/index.js';
import {
  assemblePromptContributions as assembleRaw,
  type PromptAssemblyCaps,
} from '../../packages/plugin-agent/src/prompt-assembly.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 测试从源码路径导入，api-agent 对 '@aalis/api-contributions' 的 declaration
// merging 不在此路径生效——vitest 不做类型检查，用 never 断言绕过键约束。
const POINT = 'agent:prompt' as never;

/** 装起来的 App 在用例末尾统一停掉，定时器与监听器不泄漏到别的用例。 */
const booted: App[] = [];

afterEach(async () => {
  for (const app of booted.splice(0)) await app.stop();
});

interface Harness {
  /**
   * 组装器只要「收集贡献」与「记日志」两样能力——贡献仍由真实激活登记（全局键带实例 id 前缀，
   * 断言要比对它），故收集面直接转发给根激活。
   */
  caps: PromptAssemblyCaps;
  /**
   * 以 `pluginName` 的身份登记一条贡献：全局键是 `<插件名>/<spec.id>`，锚位与槽内排序
   * 的断言比对的就是它。
   */
  contribute(pluginName: string, contribution: unknown): Promise<void>;
}

async function boot(): Promise<Harness> {
  const app = new App({ logger: silentLogger() });
  booted.push(app);
  await registerHubs(app);
  const host = app.bind({ contributions, logger });
  return {
    caps: { contributions: fixedRef({ collect: point => host.contributions.use.collect(point) }), logger: host.logger },
    async contribute(pluginName, contribution) {
      await app.plugins.register(
        definePlugin({
          name: pluginName,
          uses: { contributions },
          apply(caps) {
            caps.contributions.use.contribute(POINT, contribution as never);
          },
        }),
      );
      // 停在 pending 的探针一条贡献都没登记，组装断言会退化成「什么都没发生」的假绿
      expect(app.plugins.getPlugin(pluginName)?.state, `${pluginName} 未激活`).toBe('active');
    },
  };
}

function baseMessages(): Message[] {
  return [
    { role: 'system', content: 'persona', metadata: { injector: 'persona' } },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
  ];
}

function spec(id: string, anchor: string, out: unknown): never {
  return { id, anchor, build: () => out } as never;
}

describe('assemblePromptContributions', () => {
  it('五锚位落点正确，注册顺序无关（逐字节确定）', async () => {
    const layouts: string[][] = [];
    for (const reversed of [false, true]) {
      const h = await boot();
      const regs: Array<[string, string, string, string]> = [
        ['p-identity', 'idn', 'identity', 'IDN'],
        ['p-knowledge', 'kn', 'knowledge', 'KN'],
        ['p-context', 'cx', 'context', 'CX'],
        ['p-tctx', 'tc', 'turn-context', 'TC'],
        ['p-turn', 'th', 'turn-hint', 'TH'],
      ];
      for (const [pluginName, id, anchor, out] of reversed ? [...regs].reverse() : regs) {
        await h.contribute(pluginName, spec(id, anchor, out));
      }
      const messages = baseMessages();
      await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, []);
      layouts.push(messages.map(m => String(m.content)));
    }
    // persona → identity → knowledge → context → 历史 → 这一轮的输入 → turn-context → turn-hint
    expect(layouts[0]).toEqual(['persona', 'IDN', 'KN', 'CX', 'u1', 'a1', 'u2', 'TC', 'TH']);
    expect(layouts[1]).toEqual(layouts[0]);
  });

  it('turn-context 落在这一轮的输入之后、说明输入的各块之前，turn-hint 落在说明之后；回合外的估算没有输入，前者落尾', async () => {
    const layout = async (messages: Message[]) => {
      const h = await boot();
      await h.contribute('p-context', spec('cx', 'context', 'CX'));
      await h.contribute('p-tctx', spec('tc', 'turn-context', 'TC'));
      await h.contribute('p-turn', spec('th', 'turn-hint', 'TH'));
      await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, []);
      return messages.map(m => String(m.content));
    };
    const persona: Message = { role: 'system', content: 'persona' };
    const block = (injector: string): Message => ({ role: 'system', content: injector, metadata: { injector } });
    // 没有真人的话时指令块就是这一轮的输入，历史里旧的 user 不作数
    expect(
      await layout([
        persona,
        { role: 'user', content: 'hist-u1' },
        { role: 'assistant', content: 'hist-a1' },
        { role: 'user', content: 'hist-u2' },
        block('cross-session-delegation'),
      ]),
    ).toEqual(['persona', 'CX', 'hist-u1', 'hist-a1', 'hist-u2', 'cross-session-delegation', 'TC', 'TH']);
    // 附件说明、易变块、说明与对谁说的，有哪几样都一样；几条一起开的轮排在最后一条之后
    for (const blocks of [
      ['system-other', 'persona-volatile', 'aim-guidance'],
      ['persona-volatile'],
      ['system-other'],
      ['aim-guidance'],
    ]) {
      expect(
        await layout([
          persona,
          { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'u2' },
          { role: 'user', content: 'u3' },
          ...blocks.map(block),
        ]),
        blocks.join(),
      ).toEqual(['persona', 'CX', 'a1', 'u2', 'u3', 'TC', ...blocks, 'TH']);
    }
    expect(await layout([persona])).toEqual(['persona', 'CX', 'TC']);
  });

  it('前缀稳定性：turn-context 内容每轮变，这一轮到输入为止的序列是下一轮的前缀', async () => {
    const build = async (turnMaterial: string, history: Message[], input: string): Promise<string[]> => {
      const h = await boot();
      await h.contribute('p-knowledge', spec('kn', 'knowledge', 'KN-技能清单'));
      await h.contribute('p-context', spec('cx', 'context', 'CX-会话摘要'));
      await h.contribute('p-tctx', spec('tc', 'turn-context', turnMaterial));
      const messages: Message[] = [
        { role: 'system', content: 'persona' },
        ...history,
        { role: 'user', content: input },
      ];
      await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, []);
      return messages.map(m => `${m.role} ${String(m.content)}`);
    };
    const history: Message[] = [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
    ];
    const a = await build('检索片段：关于出游的记忆', history, 'u2');
    const b = await build(
      '检索片段：关于记账的记忆',
      [...history, { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' }],
      'u3',
    );

    // 锚在输入而不是材料：材料错放到前面时比较的范围不会跟着缩
    const upToInput = a.slice(0, a.indexOf('user u2') + 1);
    expect(upToInput).toHaveLength(6);
    expect(b.slice(0, upToInput.length)).toEqual(upToInput);
  });

  it('筛选贡献只读一次保留块的键，待刷新的块和同名的用户消息不占位', async () => {
    const h = await boot();
    await h.contribute('p-a', spec('a', 'context', 'A'));
    const collect = vi.spyOn(h.caps.contributions.use, 'collect');
    const build = vi.fn(() => null);
    await h.contribute('p-b', { id: 'b', anchor: 'context', build });
    const injector = vi.fn(() => 'p-a/a');
    const messages: Message[] = [
      { role: 'system', content: 'A', metadata: Object.defineProperty({}, 'injector', { get: injector }) },
      { role: 'system', content: 'B', metadata: { injector: 'p-b/b', refreshPrompt: true } },
      { role: 'user', content: '问', metadata: { injector: 'p-b/b' } },
    ];
    await assemblePromptContributions(h.caps, { messages }, []);
    for (const read of [collect, injector, build]) expect(read).toHaveBeenCalledOnce();
    expect(messages.map(m => m.content)).toEqual(['A', '问']);
  });

  it('幂等：重复组装不重复物化；中途新增贡献增量落位', async () => {
    const h = await boot();
    await h.contribute('p-a', spec('cx', 'context', 'CX'));
    await h.contribute('p-a2', spec('cx', 'context', 'CX2'));
    const messages = baseMessages();
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, []);
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, []);
    expect(messages.filter(m => String(m.content) === 'CX')).toHaveLength(1);

    // 回合中途注册新贡献（如 load_skill 激活新技能）→ 下一次调用前增量物化，排在已落位的 context 之前
    await h.contribute('p-b', spec('kn', 'knowledge', 'KN'));
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, []);
    expect(messages.map(m => String(m.content))).toEqual(['persona', 'KN', 'CX', 'CX2', 'u1', 'a1', 'u2']);
  });

  it('中途补进来的块落在一次组装就会放的位置：下一轮重新组装时不挪动，缓存只断一次', async () => {
    const early: Array<[string, string, string]> = [
      ['p-i2', 'identity', 'I2'],
      ['p-k1', 'knowledge', 'K1'],
      ['p-k3', 'knowledge', 'K3'],
      ['p-c', 'context', 'C'],
      ['p-t1', 'turn-context', 'T1'],
      ['p-t3', 'turn-context', 'T3'],
    ];
    const late: Array<[string, string, string]> = [
      ['p-i1', 'identity', 'I1'],
      ['p-k2', 'knowledge', 'K2'],
      ['p-k4', 'knowledge', 'K4'],
      ['p-t2', 'turn-context', 'T2'],
    ];
    const h = await boot();
    for (const [name, anchor, out] of early) await h.contribute(name, spec('x', anchor, out));
    const midTurn = baseMessages();
    await assemblePromptContributions(h.caps, { messages: midTurn, sessionId: 's' }, []);
    for (const [name, anchor, out] of late) await h.contribute(name, spec('x', anchor, out));
    await assemblePromptContributions(h.caps, { messages: midTurn, sessionId: 's' }, []);

    const nextTurn = baseMessages();
    await assemblePromptContributions(h.caps, { messages: nextTurn, sessionId: 's' }, []);
    const layout = ['persona', 'I1', 'I2', 'K1', 'K2', 'K3', 'K4', 'C', 'u1', 'a1', 'u2', 'T1', 'T2', 'T3'];
    expect(nextTurn.map(m => String(m.content))).toEqual(layout);
    expect(midTurn.map(m => String(m.content))).toEqual(layout);
  });

  it('有工具调用、又有话插进来之后才补进来的每轮材料，仍落在这一轮开头那一段，不落到插进来的那一段里', async () => {
    const h = await boot();
    await h.contribute('p-h2', spec('x', 'turn-hint', 'H2'));
    const [persona, u1, a1, u2] = baseMessages();
    const aims: Message = { role: 'system', content: '对谁说的', metadata: { injector: 'aim-guidance' } };
    const messages: Message[] = [
      persona,
      u1,
      a1,
      u2,
      aims,
      { role: 'assistant', content: '调用' },
      { role: 'tool', content: '结果', toolCallId: 'c1' },
      { role: 'user', content: 'u3' },
      { role: 'system', content: 'H2（u3 的）', metadata: { injector: 'p-h2/x' } },
    ];
    for (const [name, anchor, out] of [
      ['p-t', 'turn-context', 'T'],
      ['p-h1', 'turn-hint', 'H1'],
      ['p-h3', 'turn-hint', 'H3'],
    ]) {
      await h.contribute(name, spec('x', anchor, out));
    }
    await assembleRaw(
      h.caps,
      { messages, sessionId: 's', history: new Set([u1, a1]), opening: new Set([u2, aims]), tools: [] },
      [],
    );
    expect(messages.map(m => String(m.content))).toEqual([
      'persona',
      'u1',
      'a1',
      'u2',
      'T',
      '对谁说的',
      'H1',
      'H3',
      '调用',
      '结果',
      'u3',
      'H2（u3 的）',
    ]);
  });

  it('单个 build 抛错仅自身缺席，不记为超时', async () => {
    const h = await boot();
    await h.contribute('p-bad', {
      id: 'bad',
      anchor: 'context',
      build: () => {
        throw new Error('boom');
      },
    });
    await h.contribute('p-good', spec('good', 'context', 'OK'));
    const messages = baseMessages();
    const timedOut = new Set<string>();
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, [], { timedOut });
    expect(timedOut.size).toBe(0);
    expect(messages.some(m => String(m.content) === 'OK')).toBe(true);
    expect(messages.some(m => String(m.metadata?.injector ?? '').endsWith('/bad'))).toBe(false);
  });

  it('多块返回：保序、共用同一全局键；null 与空串跳过', async () => {
    const h = await boot();
    await h.contribute('p-multi', spec('m', 'identity', ['B1', '', 'B2']));
    await h.contribute('p-null', spec('n', 'identity', null));
    const messages = baseMessages();
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, []);
    const contents = messages.map(m => String(m.content));
    expect(contents.indexOf('B1')).toBe(1);
    expect(contents.indexOf('B2')).toBe(2);
    expect(messages[1].metadata?.injector).toBe(messages[2].metadata?.injector);
    expect(messages.some(m => String(m.metadata?.injector ?? '').endsWith('/n'))).toBe(false);
  });

  it('dryRun 透传给 view；没有这一轮的输入时 turn-hint 弃置', async () => {
    const h = await boot();
    const seen: boolean[] = [];
    await h.contribute('p-a', {
      id: 'probe',
      anchor: 'context',
      build: (view: { dryRun: boolean }) => {
        seen.push(view.dryRun);
        return null;
      },
    });
    await h.contribute('p-b', spec('th', 'turn-hint', 'TH'));
    const messages: Message[] = [{ role: 'system', content: 'persona' }];
    await assemblePromptContributions(h.caps, { messages, dryRun: true }, []);
    expect(seen).toEqual([true]);
    expect(messages).toHaveLength(1); // turn-hint 无落点被弃置
  });
});

describe('build 超时与取消', () => {
  it('build 超时：该贡献本轮缺席并 warn，其余照常；键未物化下一轮重试', async () => {
    const h = await boot();
    const warns: string[] = [];
    vi.spyOn(h.caps.logger.use, 'warn').mockImplementation((msg: unknown) => {
      warns.push(String(msg));
    });
    let stuck = true;
    await h.contribute('p-slow', {
      id: 'slow',
      anchor: 'context',
      build: () => (stuck ? new Promise<string>(() => {}) : 'SLOW-DONE'),
    });
    await h.contribute('p-fast', spec('fast', 'context', 'FAST'));

    const messages = baseMessages();
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, [], { buildTimeoutMs: 30 });
    expect(messages.some(m => String(m.content) === 'FAST')).toBe(true);
    expect(messages.some(m => String(m.content) === 'SLOW-DONE')).toBe(false);
    expect(warns.some(w => w.includes('/slow') && w.includes('超过 30ms'))).toBe(true);

    // 键未物化 → 下一轮恢复后补上
    stuck = false;
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, [], { buildTimeoutMs: 30 });
    expect(messages.filter(m => String(m.content) === 'SLOW-DONE')).toHaveLength(1);
    expect(messages.filter(m => String(m.content) === 'FAST')).toHaveLength(1); // 已物化不重复
  });

  it('build 超时会中止该贡献，且不影响同轮兄弟贡献', async () => {
    const h = await boot();
    let aborted = false;
    await h.contribute('p-slow', {
      id: 'slow',
      anchor: 'context',
      build: (view: PromptContributionView) =>
        new Promise<string>((_resolve, reject) => {
          view.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(view.signal?.reason);
            },
            { once: true },
          );
        }),
    });
    await h.contribute('p-fast', spec('fast', 'context', 'FAST'));

    const messages = baseMessages();
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, [], { buildTimeoutMs: 30 });

    expect(aborted, '超时不能只放弃等待，必须通知底层构建取消').toBe(true);
    expect(messages.some(m => String(m.content) === 'FAST')).toBe(true);
    expect(messages.some(m => String(m.metadata?.injector ?? '').endsWith('/slow'))).toBe(false);
  });

  it('父 signal 已中止时不执行 build', async () => {
    const h = await boot();
    const parent = new AbortController();
    parent.abort();
    let calls = 0;
    await h.contribute('p-probe', {
      id: 'probe',
      anchor: 'context',
      build: () => {
        calls++;
        return 'SHOULD-NOT-BUILD';
      },
    });

    await expect(
      assemblePromptContributions(h.caps, { messages: baseMessages(), sessionId: 's' }, [], { signal: parent.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(0);
  });

  it('父 signal 会中止无限等待的 build 并让组装立即失败', async () => {
    const h = await boot();
    const parent = new AbortController();
    let observedAbort = false;
    await h.contribute('p-stuck', {
      id: 'stuck',
      anchor: 'context',
      build: (view: PromptContributionView) =>
        new Promise<string>((_resolve, reject) => {
          view.signal?.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              reject(view.signal?.reason);
            },
            { once: true },
          );
        }),
    });

    const timer = setTimeout(() => parent.abort(), 30);
    try {
      await expect(
        assemblePromptContributions(h.caps, { messages: baseMessages(), sessionId: 's' }, [], {
          signal: parent.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      clearTimeout(timer);
    }
    expect(observedAbort).toBe(true);
  }, 1_000);

  it('只组装一个锚位（only）：别的锚位的不 build', async () => {
    const h = await boot();
    const other = vi.fn(() => 'TC');
    await h.contribute('p-tctx', { id: 'tc', anchor: 'turn-context', build: other });
    await h.contribute('p-turn', spec('th', 'turn-hint', 'TH'));
    const messages: Message[] = [
      { role: 'user', content: 'u3' },
      { role: 'system', content: '说明', metadata: { injector: 'system-other' } },
    ];
    await assemblePromptContributions(h.caps, { messages, sessionId: 's', only: 'turn-hint' }, []);
    expect(messages.map(m => m.content)).toEqual(['u3', '说明', 'TH']);
    expect(other).not.toHaveBeenCalled();
  });

  it('buildTimeoutMs 缺省/0 不设限（慢而有终的 build 正常完成）', async () => {
    const h = await boot();
    await h.contribute('p-a', {
      id: 'slowok',
      anchor: 'context',
      build: () => new Promise<string>(r => setTimeout(() => r('DONE'), 40)),
    });
    const messages = baseMessages();
    await assemblePromptContributions(h.caps, { messages, sessionId: 's' }, [], { buildTimeoutMs: 0 });
    expect(messages.some(m => String(m.content) === 'DONE')).toBe(true);
  });
});
