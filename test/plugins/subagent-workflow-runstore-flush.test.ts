import { describe, expect, it } from 'vitest';
import type { PluginDirStorage } from '../../packages/api-storage/src/index.js';
import { RunStore } from '../../packages/plugin-subagent/src/workflow/persistence.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// RunStore 的写入是链式排队的：dispose 必须等链尾落盘，
// 否则 app.stop() 返回后仍有一次写入在飞（全量测试并行时 rmSync 撞 ENOTEMPTY 就是它）。
// ════════════════════════════════════════════════════════════

const logger = silentLogger();
/** 直接构造时的提示登记：不看提示 */
const noNotices = { notify: () => ({ clear() {} }) };

describe('RunStore.flushed', () => {
  it('定义者按原样保存与读回名字为 __proto__ 的工作流', async () => {
    let text = '{}';
    const storage = {
      writeFile: async (_path: string, data: string) => {
        text = data;
      },
      readFile: async () => text,
    } as unknown as PluginDirStorage;
    const store = new RunStore(storage, () => 10, logger, noNotices);
    const people = [{ platform: 'webui', userId: 'owner' }];
    store.recordDefiner('__proto__', people, 'hash');
    await store.flushed();
    const restored = new RunStore(storage, () => 10, logger, noNotices);
    await restored.init();
    expect(restored.definerOf('__proto__', 'hash')).toEqual(people);
  });

  it('等到排队中的写入全部完成', async () => {
    let writes = 0;
    let inFlight = 0;
    const storage = {
      readFile: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      writeFile: async () => {
        inFlight++;
        await new Promise(r => setTimeout(r, 30));
        inFlight--;
        writes++;
      },
    } as unknown as PluginDirStorage;
    const store = new RunStore(storage, () => 100, logger, noNotices);
    await store.init();
    const marked = [store.markOnceFired('a'), store.markOnceFired('a'), store.markOnceFired('b')];
    expect(writes).toBe(0); // 还在飞
    await store.flushed();
    expect(inFlight).toBe(0);
    expect(writes, '正在写的再记一次不另写').toBe(2);
    expect(await Promise.all(marked)).toEqual([true, true, true]);
  });
});

describe('RunStore 的 once 记录先写进文件才算触发过', () => {
  /** 内存里的私有目录：文件不存在时报 ENOENT；开始写时 fail 为真的这次写失败；每次写都晚一拍落定，好在写着的时候插进别的操作 */
  function storage() {
    const state = { text: undefined as string | undefined, fail: false };
    const dir = {
      readFile: async () => {
        if (state.text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return state.text;
      },
      writeFile: async (_path: string, data: string) => {
        const { fail } = state;
        await new Promise(r => setTimeout(r, 10));
        if (fail) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        state.text = data;
      },
    } as unknown as PluginDirStorage;
    return { state, dir, onceFired: () => JSON.parse(state.text ?? '{}').onceFired ?? {} };
  }

  it('写不进去：交回 false、不算触发过，写着时排上的下一次写不带它；写得进去之后再记照常写成', async () => {
    const { state, dir, onceFired } = storage();
    const store = new RunStore(dir, () => 100, logger, noNotices);
    await store.init();
    state.fail = true;
    const marked = store.markOnceFired('a');
    expect(store.onceFiredAt('a'), '写着的算已记下：不再排第二次').toBeTypeOf('number');
    state.fail = false; // 带着 a 的这次已经开始写，照样失败；排在它后面的这次写得进去
    store.recordDefiner('w', [{ platform: 'webui', userId: 'owner' }], 'hash');
    expect(await marked).toBe(false);
    await store.flushed();
    expect(store.onceFiredAt('a')).toBeUndefined();
    expect(onceFired(), '没运行的 once 不得写成触发过').toEqual({});

    expect(await store.markOnceFired('a')).toBe(true);
    expect(onceFired()).toEqual({ a: store.onceFiredAt('a') });
  });

  it('已写进的再记：交回 true，不重写，触发时刻不变', async () => {
    const { state, dir } = storage();
    const store = new RunStore(dir, () => 100, logger, noNotices);
    await store.init();
    expect(await store.markOnceFired('a')).toBe(true);
    const { text } = state;
    const at = store.onceFiredAt('a');
    await new Promise(r => setTimeout(r, 5));
    expect(await store.markOnceFired('a')).toBe(true);
    expect(store.onceFiredAt('a')).toBe(at);
    expect(state.text, '不重写文件').toBe(text);
  });

  it('写着的时候 forget 又重记（删掉又同 id 重建）：前一次交回 false，重记的按自己那次写交回 true', async () => {
    const { dir, onceFired } = storage();
    const store = new RunStore(dir, () => 100, logger, noNotices);
    await store.init();
    const removed = store.markOnceFired('a');
    store.forget('a');
    const rebuilt = store.markOnceFired('a');
    expect(await removed, '删掉的那个这次触发不算写成').toBe(false);
    expect(await rebuilt).toBe(true);
    expect(onceFired()).toEqual({ a: store.onceFiredAt('a') });
  });

  it('写着的时候 forget：写成之后不记回，下一次写出的文件里也没有', async () => {
    const { dir, onceFired } = storage();
    const store = new RunStore(dir, () => 100, logger, noNotices);
    await store.init();
    const marked = store.markOnceFired('a');
    store.forget('a');
    expect(await marked).toBe(false);
    await store.flushed();
    expect(store.onceFiredAt('a')).toBeUndefined();
    expect(onceFired()).toEqual({});
  });
});
