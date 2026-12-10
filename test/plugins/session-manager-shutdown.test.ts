import { App, provide } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 关停时 session-manager 必须自己把仍 active 的会话收口并落盘。
// 回合钩子收不到的 active 只能靠这里：没装 agent 时的；装了 agent 时，建会话不给状态的一建就是 active，首轮还没开始就停机的。
// 本用例不装 agent，专门守这一条。

describe('关停：active 会话自行收口落盘', () => {
  it('stop() 时 active 会话被收口落盘，waiting 不动', async () => {
    const store = fakeMemory();
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, store as never);
    await app.plugins.register(sessionManagerPlugin, {});
    expect(app.plugins.getPlugin(sessionManagerPlugin.name)?.state).toBe('active');

    const sm = host.sessionManager.use;
    await sm.ensureSession('in-flight', { name: '在飞', status: 'active' });
    await sm.ensureSession('idle-waiting', { name: '空会话', status: 'waiting' });
    await sm.ensureSession('already-done', { name: '已完成', status: 'completed' });

    await app.stop();

    // 断言走落盘后的 metadata，不看停机后仍驻留的内存对象——漏 persist 必须红。
    expect(store.meta.get('in-flight')?.status, '在飞会话应收口，不得冻在 active').toBe('completed');
    expect(store.meta.get('idle-waiting')?.status, '未开始的 waiting 会话不该被一并收口').toBe('waiting');
    expect(store.meta.get('already-done')?.status).toBe('completed');
  });
});
