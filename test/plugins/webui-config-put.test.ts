import type { Logger, PluginManagerService, ServiceSelection } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { ConfigSaveRefusedError, type HostConfig } from '../../packages/core/src/index.js';
import { registerPluginRoutes, saveAfterApply } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { CORE_CONFIG_SCHEMA, CORE_RESTART_KEYS } from '../../packages/schema-config/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { deferred } from '../helpers/deferred.js';

// 宿主配置：GET /api/config 给出文档里写了的核心键、它们的 schema、要重启才生效的键与数据目录。
// PUT /api/config 只收 CORE_CONFIG_SCHEMA 的键（logLevel、stopTimeoutSeconds）。别的顶层键回 400 并点名，什么都不写——
// 不能静默丢弃却回复「已保存」（文档曾把 commandPrefix 记成顶层字段，用户照抄后 API 回 ok 但什么都没发生）。
// PUT 只保存、不重启，改了要重启的键时回执写明，由前端出「重启以生效」；重启走 POST /api/restart。
// 路由注册器只调用 app.<method>(path, ...handlers)，这里用记录处理器的假 app 直接调用，不监听端口。

/** 进程里另一份 @aalis/core 的拒写类：类身份不同，名字相同 */
class ForeignCopyRefusedError extends Error {
  override name = 'ConfigSaveRefusedError';
}

/** 只有一家的选择层桩 */
function stub<T>(instance: unknown): ServiceSelection<T> {
  return fixedRef(instance as T);
}

function setup(opts: { save?: () => Promise<void>; restart?: () => void } = {}) {
  const store: Record<string, unknown> = {
    logLevel: 'info',
    plugins: { '@aalis/plugin-x': { a: 1 } },
    disabledPlugins: [],
  };
  const calls: string[] = [];
  const errors: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error: (msg: string) => void errors.push(msg),
    child: () => logger,
  };
  const { expressApp, invoke } = captureRoutes();
  const hostConfig = {
    set: (k: string, v: unknown) => {
      if (v === undefined) delete store[k];
      else store[k] = v;
    },
    getAll: () => ({ ...store }),
    save:
      opts.save ??
      (() => {
        calls.push('save');
        return Promise.resolve();
      }),
  };
  registerPluginRoutes(expressApp, {
    restart: { use: { restart: opts.restart ?? (() => void calls.push('restart')) } },
    source: ref(),
    plugins: stub<PluginManagerService>({}),
    hostConfig: stub<HostConfig>(hostConfig),
    tools: ref(),
    commands: ref(),
    services: { names: () => [], preferred: () => undefined, inspect: () => [], get: () => undefined },
    self: 'zz-webui',
    dataDir: '/srv/zz-bot/data',
    versions: () => () => undefined,
    logger,
  });
  const get = () => invoke('GET /api/config', { headers: {} });
  const put = (body: unknown) => invoke('PUT /api/config', { body, headers: {} });
  const restart = () => invoke('POST /api/restart', { body: {}, headers: {} });
  return { store, calls, errors, get, put, restart };
}

describe('GET /api/config', () => {
  it('给出文档里写了的核心键（不带插件配置等其余部分）、核心键的 schema、要重启才生效的键与数据目录', async () => {
    const { get } = setup();
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      config: { logLevel: 'info' },
      schema: toSource(CORE_CONFIG_SCHEMA),
      restartKeys: ['logLevel'],
      dataDir: '/srv/zz-bot/data',
    });
  });
});

describe('PUT /api/config 只收核心键', () => {
  it.each([
    ['写错了位置的插件配置', { commandPrefix: '!' }],
    ['与核心键混在一起', { logLevel: 'debug', disabledPlugins: ['@aalis/plugin-x'] }],
    ['整份配置文档', { logLevel: 'warn', plugins: { '@aalis/plugin-x': { a: 0 } }, disabledPlugins: [] }],
  ])('别的顶层键（%s）→ 400 点名，什么都不写、不落盘', async (_label, body) => {
    const { store, calls, put } = setup();
    const before = structuredClone(store);
    const r = await put(body);
    expect(r.status).toBe(400);
    const foreign = Object.keys(body).filter(key => !Object.hasOwn(CORE_CONFIG_SCHEMA, key));
    const list = (items: string[]) => new Intl.ListFormat('zh-CN', { style: 'narrow' }).format(items);
    expect(r.body).toEqual({ error: `只能改核心键（logLevel、stopTimeoutSeconds），不收：${list(foreign)}` });
    expect(store).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('空数组不是键值对象，回 400 且不保存', async () => {
    const { put, calls } = setup();
    expect((await put([])).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('停机等待上限为 0 时，提交默认值 30 也写入并保存，不自己重启', async () => {
    const { store, calls, put } = setup();
    store.stopTimeoutSeconds = 0;
    const r = await put({ stopTimeoutSeconds: 30 });
    expect(r.status).toBe(200);
    expect(store.stopTimeoutSeconds).toBe(30);
    expect(calls).toEqual(['save']);
  });
});

describe('PUT /api/config 要不要重启', () => {
  // logLevel 只在启动时读取
  it('改 logLevel → 写入并保存，回执写明重启后生效，不自己重启', async () => {
    const { store, calls, put } = setup();
    const r = await put({ logLevel: 'debug' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, message: '全局配置已保存，重启后生效', restartNeeded: true });
    expect(store.logLevel).toBe('debug');
    expect(calls).toEqual(['save']);
  });

  // 停机的等待上限每次停机时现读
  it('改 stopTimeoutSeconds → 写入并保存，不用重启', async () => {
    const { store, calls, put } = setup();
    const r = await put({ stopTimeoutSeconds: 0 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, message: '全局配置已更新并保存', restartNeeded: false });
    expect(store.stopTimeoutSeconds).toBe(0);
    expect(calls).toEqual(['save']);
  });

  it('清空 logLevel（提交 null）→ 从文档删掉这个键、回到默认值，重启后生效', async () => {
    const { store, put } = setup();
    store.logLevel = 'debug';
    const r = await put({ logLevel: null });
    expect(r.status).toBe(200);
    expect((r.body as { restartNeeded: boolean }).restartNeeded).toBe(true);
    expect(store.logLevel).toBeUndefined();
  });

  it('提交 null 也删除显式写成默认值的键，按键的变动报告重启', async () => {
    const { store, put, calls } = setup();
    expect((await put({ logLevel: null })).body).toMatchObject({ ok: true, restartNeeded: true });
    expect(store).not.toHaveProperty('logLevel');
    expect(calls).toEqual(['save']);
  });

  it('文档里本来就没有 logLevel 时提交 null：不算改动，不用重启', async () => {
    const { store, put } = setup();
    delete store.logLevel;
    const r = await put({ logLevel: null });
    expect(r.status).toBe(200);
    expect((r.body as { restartNeeded: boolean }).restartNeeded).toBe(false);
    expect('logLevel' in store).toBe(false);
  });

  it('把文档里缺省的 logLevel 按默认值回传：不算改动，不写进文档、不用重启', async () => {
    const { store, put } = setup();
    delete store.logLevel;
    const r = await put({ logLevel: 'info' });
    expect(r.status).toBe(200);
    expect('logLevel' in store).toBe(false);
    expect((r.body as { restartNeeded: boolean }).restartNeeded).toBe(false);
  });

  it('要重启才生效的键取自 schema-config 的 CORE_RESTART_KEYS：换掉那一份的内容，GET 与 PUT 的回执跟着变', async () => {
    const keys = CORE_RESTART_KEYS as string[];
    const saved = keys.splice(0, keys.length);
    try {
      const { store, get, put } = setup();
      expect(((await get()).body as { restartKeys: string[] }).restartKeys).toEqual([]);
      // 不在这一份里的键：保存即生效，回执写明不用重启
      expect((await put({ logLevel: 'debug' })).body).toEqual({
        ok: true,
        message: '全局配置已更新并保存',
        restartNeeded: false,
      });
      expect(store.logLevel).toBe('debug');
    } finally {
      keys.splice(0, keys.length, ...saved);
    }
  });
});

describe('POST /api/restart', () => {
  it('发起重启后回复', async () => {
    const { calls, restart } = setup();
    expect(await restart()).toEqual({ status: 200, body: { ok: true, message: '正在重启应用' } });
    expect(calls).toEqual(['restart']);
  });

  it('宿主不提供重启 → 500 写明原因，记一笔 error', async () => {
    const { errors, restart } = setup({
      restart: () => {
        throw new Error('服务 "host-restart" 不可用');
      },
    });
    expect(await restart()).toEqual({
      status: 500,
      body: { error: '重启失败（服务 "host-restart" 不可用），改动在下次启动时生效' },
    });
    expect(errors).toEqual(['重启失败（服务 "host-restart" 不可用），改动在下次启动时生效']);
  });
});

describe('PUT /api/config 值校验', () => {
  it('数值低于下限（stopTimeoutSeconds: -1）→ 400，不落盘', async () => {
    const { store, calls, put } = setup();
    const r = await put({ stopTimeoutSeconds: -1 });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toMatch(/stopTimeoutSeconds/);
    expect('stopTimeoutSeconds' in store).toBe(false);
    expect(calls).toEqual([]);
  });

  // 宿主用定时器计这段时间：定时器最长 2^31−1 毫秒，更长的时长会被它当成 1 毫秒
  it('数值高于上限（stopTimeoutSeconds 换成毫秒超过 2^31−1）→ 400，不落盘；刚好不超过的收下', async () => {
    const most = Math.floor((2 ** 31 - 1) / 1000);
    const { store, calls, put } = setup();
    const r = await put({ stopTimeoutSeconds: most + 1 });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toMatch(/stopTimeoutSeconds/);
    expect('stopTimeoutSeconds' in store).toBe(false);
    expect(calls).toEqual([]);
    expect((await put({ stopTimeoutSeconds: most })).status).toBe(200);
  });

  it('select 取值不在范围（logLevel: nope）→ 400，不落盘', async () => {
    const { store, calls, put } = setup();
    const r = await put({ logLevel: 'nope' });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toMatch(/logLevel/);
    expect(store.logLevel).toBe('info');
    expect(calls).toEqual([]);
  });

  it('前一次保存落定后才应用下一次修改，后一次失败时保留已保存的值', async () => {
    const writing = deferred();
    const release = deferred();
    const snapshots: unknown[] = [];
    const { store, put } = setup({
      save: async () => {
        snapshots.push(store.logLevel);
        if (snapshots.length > 1) throw new Error('写入失败');
        writing.resolve();
        await release.promise;
      },
    });
    const first = put({ logLevel: 'warn' });
    await writing.promise;
    const second = put({ logLevel: 'debug' });
    await Promise.resolve();
    const pending = store.logLevel;
    release.resolve();
    expect((await Promise.all([first, second])).map(reply => reply.status)).toEqual([200, 500]);
    expect([pending, store.logLevel]).toEqual(['warn', 'warn']);
    expect(snapshots).toEqual(['warn', 'debug']);
  });

  it('宿主拒写 → 409、撤回文档里的改动（返回时已落盘的契约在消费侧兑现）', async () => {
    const { store, calls, put } = setup({
      save: async () => {
        throw new ConfigSaveRefusedError('配置文件有尚未生效的外部修改');
      },
    });
    const out = await put({ logLevel: 'debug' });
    expect(out.status).toBe(409);
    expect((out.body as { error: string }).error).toBe(
      '未写入配置文件（配置文件有尚未生效的外部修改），本次修改已撤回',
    );
    expect(store.logLevel).toBe('info');
    expect(calls).not.toContain('restart');
  });

  it('写入失败（非拒写）→ 500，同样撤回文档里的改动', async () => {
    const { store, calls, put } = setup({
      save: async () => {
        throw new Error('disk full');
      },
    });
    const out = await put({ logLevel: 'debug' });
    expect(out.status).toBe(500);
    expect((out.body as { error: string }).error).toBe('未写入配置文件（disk full），本次修改已撤回');
    expect(store).toMatchObject({ logLevel: 'info' });
    expect(calls).not.toContain('restart');
  });
});

describe('另一份 core 抛出的拒写与本包的同样认', () => {
  it('另一份 core 抛出的拒写：PUT /api/config 同样回 409，不当成写入失败', async () => {
    const { put } = setup({
      save: async () => {
        throw new ForeignCopyRefusedError('配置文件有尚未生效的外部修改');
      },
    });
    expect((await put({ logLevel: 'debug' })).status).toBe(409);
  });

  it('另一份 core 抛出的拒写：管理动作的落盘（saveAfterApply）同样回 409 并按文件核对', async () => {
    const out: { status?: number; body?: unknown } = {};
    const res = {
      status(code: number) {
        out.status = code;
        return res;
      },
      json(payload: unknown) {
        out.body = payload;
        return res;
      },
    };
    const doc = {
      save: async () => {
        throw new ForeignCopyRefusedError('配置文件有尚未生效的外部修改');
      },
    };
    expect(await saveAfterApply(doc, res as never, 'reload')).toBe(false);
    expect(toSource(out)).toEqual({
      status: 409,
      body: {
        error: '已在运行态生效，但未写入配置文件（配置文件有尚未生效的外部修改）；修好该文件后会按文件内容重载',
        applied: true,
      },
    });
  });
});
