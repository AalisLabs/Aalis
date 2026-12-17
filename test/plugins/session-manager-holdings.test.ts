import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type SessionHoldings, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import contributionsPlugin from '../../packages/plugin-contributions/src/index.js';
import eventsPlugin from '../../packages/plugin-events/src/index.js';
import hooksPlugin from '../../packages/plugin-hooks/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 删会话先停完再删：会话名下在跑或排好要跑的事由手里有它的插件登记到 session:holdings。删除在摘下会话、删完各级子会话之后，
// 叫停各份（一起发，全部落定才往下，没有上限），之后才发 session:deleted、清数据。一份停不好的只记成出错，不拦住别的与删除的
// 其余步骤。没有贡献点服务时删会话与取消登记工作区抛错，什么都不动；删除开始之后它才停用的，记成出错，删除照常做完。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 登记一份会话名下的事的插件 */
const holder = (name: string, spec: SessionHoldings) =>
  definePlugin({
    name,
    uses: { contributions },
    apply: caps => void caps.contributions.use.contribute('session:holdings', spec),
  });

/** 只登记、不数的一份：stop 交给 onStop */
const stopping = (id: string, onStop: SessionHoldings['stop']): SessionHoldings => ({
  id,
  label: id,
  count: () => 0,
  stop: onStop,
});

/**
 * 会话管理与一套枢纽：withContributions 为 false 时不装贡献点；holders 是登记会话名下的事的插件；agent 给了就由它按住
 * 删除（替身的 clearing）
 */
async function setup({
  withContributions = true,
  holders = [],
  clearing,
}: {
  withContributions?: boolean;
  holders?: ReturnType<typeof holder>[];
  clearing?: (ids: unknown, clear: () => Promise<unknown>) => Promise<void>;
} = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  for (const hub of withContributions ? [eventsPlugin, hooksPlugin, contributionsPlugin] : [eventsPlugin, hooksPlugin])
    await app.plugins.register(hub);
  const host = app.bind({ provide, events, hooks, sessionManager });
  host.provide.use(memory, fakeMemory() as never);
  if (clearing) host.provide.use(agent, { clearing } as never);
  await app.plugins.register(sessionManagerPlugin);
  for (const plugin of holders) await app.plugins.register(plugin);
  /** 删除各步的先后：stop:<份>、deleted:<会话>、clear:<会话> */
  const steps: string[] = [];
  host.events.use.on('session:deleted', id => void steps.push(`deleted:${id}`));
  host.hooks.use.middleware('memory:clear', async (data, next) => {
    steps.push(`clear:${data.sessionId}`);
    await next();
  });
  return { app, host, steps, sm: () => host.sessionManager.use };
}

describe('删会话先叫停会话名下的事、等它们停完', () => {
  it('删父会话途中另一处开始删第二个子会话，父会话等它清完再清自己的数据并返回', async () => {
    const first = deferred();
    const second = deferred();
    const { sm, steps } = await setup({
      holders: [
        holder(
          'zz-work',
          stopping('work', async ([id]) => {
            if (id === a.id) await first.promise;
            if (id === b.id) await second.promise;
          }),
        ),
      ],
    });
    const root = await sm().createSession();
    const a = await sm().createChildSession(root.id);
    const b = await sm().createChildSession(root.id);
    const parent = sm()
      .deleteSession(root.id)
      .then(() => steps.push('返回'));
    await macrotask();
    const child = sm().deleteSession(b.id);
    first.resolve();
    await macrotask();
    second.resolve();
    await Promise.all([parent, child]);
    expect(steps.filter(step => !step.startsWith('deleted:'))).toEqual([
      `clear:${a.id}`,
      `clear:${b.id}`,
      `clear:${root.id}`,
      '返回',
    ]);
  });

  it('孙会话先开始删除，祖先等它清完，叫停失败只由发起删除的一方报告', async () => {
    const gate = deferred();
    const error = new Error('任务未停下');
    const { sm, steps } = await setup({
      holders: [
        holder(
          'zz-work',
          stopping('work', async ([id]) => {
            if (id !== leaf.id) return;
            await gate.promise;
            throw error;
          }),
        ),
      ],
    });
    const root = await sm().createSession();
    const child = await sm().createChildSession(root.id);
    const leaf = await sm().createChildSession(child.id);
    const deleting = expect(sm().deleteSession(leaf.id)).rejects.toBe(error);
    const parent = sm().deleteSession(root.id);
    await macrotask();
    gate.resolve();
    await Promise.all([parent, deleting]);
    expect(steps.filter(step => step.startsWith('clear:'))).toEqual([leaf, child, root].map(s => `clear:${s.id}`));
  });

  it('摘下会话、删完子会话之后叫停登记的各份（各级子会话各叫一次），等 stop 兑现了才发 session:deleted，清数据在其后', async () => {
    const gate = deferred();
    const calls: string[][] = [];
    const { steps, sm } = await setup({
      holders: [
        holder(
          'zz-slow',
          stopping('slow', async ids => {
            calls.push([...ids]);
            steps.push(`stop:${ids.join(',')}`);
            await gate.promise;
          }),
        ),
      ],
    });
    const root = await sm().createSession({}, { createdFrom: 'webui' });
    const child = await sm().createChildSession(root.id);
    const deleting = sm().deleteSession(root.id);
    await macrotask();
    const childListed = sm().getSession(child.id) !== undefined;
    expect(steps, '子会话的 stop 还没兑现：不发删除通知、不清数据').toEqual([`stop:${child.id}`]);
    gate.resolve();
    await deleting;

    expect(childListed, '叫停时子会话已从表里摘下').toBe(false);
    expect(calls).toEqual([[child.id], [root.id]]);
    expect(steps).toEqual([
      `stop:${child.id}`,
      `deleted:${child.id}`,
      `clear:${child.id}`,
      `stop:${root.id}`,
      `deleted:${root.id}`,
      `clear:${root.id}`,
    ]);
  });

  it('删除交给 agent 按住时，叫停在按住之内', async () => {
    const held: string[] = [];
    let holding = false;
    const { sm } = await setup({
      clearing: async (_ids, clear) => {
        holding = true;
        try {
          await clear();
        } finally {
          holding = false;
        }
      },
      holders: [
        holder(
          'zz-held',
          stopping('held', async () => void held.push(holding ? 'held' : 'free')),
        ),
      ],
    });
    const session = await sm().createSession({}, { createdFrom: 'webui' });
    await sm().deleteSession(session.id);
    expect(held).toEqual(['held']);
  });

  it('一份 stop 抛错：别的照常停完，照常发删除通知、清数据，删完之后错交给调用方', async () => {
    const gate = deferred();
    let otherDone = false;
    const { steps, sm } = await setup({
      holders: [
        holder(
          'zz-broken',
          stopping('broken', () => Promise.reject(new Error('<停不下>'))),
        ),
        holder(
          'zz-throws',
          stopping('throws', () => {
            throw new Error('<同步抛错>');
          }),
        ),
        holder(
          'zz-late',
          stopping('late', async () => {
            await gate.promise;
            otherDone = true;
          }),
        ),
      ],
    });
    const session = await sm().createSession({}, { createdFrom: 'webui' });
    const deleting = sm().deleteSession(session.id);
    const outcome = deleting.then(
      () => undefined,
      (err: unknown) => err,
    );
    await macrotask();
    expect(steps, '还有一份没停完').toEqual([]);
    gate.resolve();
    const err = (await outcome) as AggregateError;

    expect(otherDone).toBe(true);
    expect(steps).toEqual([`deleted:${session.id}`, `clear:${session.id}`]);
    expect(sm().getSession(session.id)).toBeUndefined();
    expect(err).toBeInstanceOf(AggregateError);
    expect(err.errors.map(each => (each as Error).message).sort()).toEqual(['<停不下>', '<同步抛错>']);
  });
});

describe('没有贡献点服务', () => {
  it('删会话与取消登记工作区抛错，什么都不动：会话仍在表里、没记删过、代号没变，工作区仍登记', async () => {
    const { steps, sm } = await setup({ withContributions: false });
    const session = await sm().createSession({}, { createdFrom: 'webui' });
    const { workspace } = sm().addWorkspace('/zz-holdings');
    const inside = await sm().createSession({}, { createdFrom: 'webui', workspace: workspace.id });

    const reason = '没有贡献点服务，停不了会话名下在跑的事，这时不删会话';
    await expect(sm().deleteSession(session.id)).rejects.toThrow(reason);
    await expect(sm().removeWorkspace(workspace.id)).rejects.toThrow(reason);

    for (const each of [session, inside]) {
      expect(sm().getSession(each.id), each.id).toBeDefined();
      expect(sm().isRetired(each.id), each.id).toBe(false);
      expect(sm().generationOf(each.id), each.id).toBe(0);
    }
    expect(
      sm()
        .listWorkspaces()
        .map(each => each.id),
    ).toContain(workspace.id);
    expect(steps).toEqual([]);
    // 工作区没有停在取消登记里：再登记同一个目录交回它
    expect(sm().addWorkspace('/zz-holdings')).toEqual({ workspace, existed: true });
  });

  it('没有要删的会话时照常：不在表里的会话、没有子会话的清空连带删除都不抛错，空的工作区照常取消登记', async () => {
    const { host, sm } = await setup({ withContributions: false });
    const session = await sm().createSession({}, { createdFrom: 'webui' });
    await sm().deleteSession('zz-nope');
    const data = { scope: 'session' as const, sessionId: session.id, results: [] as never[] };
    await host.hooks.use.run('memory:clear', data, async () => {
      (data.results as unknown[]).push({ source: 'memory', type: 'context', success: true, message: '' });
    });
    const { workspace } = sm().addWorkspace('/zz-empty');
    await sm().removeWorkspace(workspace.id);
    expect(
      sm()
        .listWorkspaces()
        .map(each => each.id),
    ).not.toContain(workspace.id);
  });

  it('删除开始之后才停用：会话名下的事没能停下，记成出错；删除照常发通知、清数据', async () => {
    const gate = deferred();
    const entered = deferred();
    const { app, steps, sm } = await setup({
      clearing: async (_ids, clear) => {
        entered.resolve();
        await gate.promise;
        await clear();
      },
    });
    const session = await sm().createSession({}, { createdFrom: 'webui' });
    const deleting = sm().deleteSession(session.id);
    const outcome = deleting.then(
      () => undefined,
      (err: unknown) => err,
    );
    await entered.promise;
    expect(await app.plugins.disable(contributionsPlugin.name)).toBe(true);
    await pluginsSettled(app);
    gate.resolve();
    const err = await outcome;

    expect(toSource((err as { text?: unknown }).text)).toBe('没有贡献点服务，会话名下在跑的事没能停下');
    expect(steps).toEqual([`deleted:${session.id}`, `clear:${session.id}`]);
    expect(sm().getSession(session.id)).toBeUndefined();
  });
});
