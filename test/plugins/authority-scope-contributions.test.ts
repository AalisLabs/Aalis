import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { worksSite } from '../../packages/api-publish/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import contributionsPlugin from '../../packages/plugin-contributions/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import publishReview from '../../packages/plugin-publish-review/src/index.js';
import schedulerPlugin from '../../packages/plugin-scheduler/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import { provideSchedulerDeps } from '../fixtures/scheduler.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 判范围的插件把范围的说明按「对象:动作」交给贡献点 authority:scope：触及交本机的读、写、跑命令与联网（前三项随档位变），会话管理交
// 读别的会话（随「能读到的会话」变）与操作别的会话（固定），定时任务交操作定时任务、发布审核交操作作品（都固定）。随设置变的，field 是这个实例登记过的
// 会话设置字段。贡献点晚到时照样列出。OneBot 工具不另交：发群公告按操作别的会话判。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
let dirs: ReachDirs | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  if (dirs) removeDirs(dirs);
  dirs = undefined;
});

/** 交给贡献点的说明，按全局键列出，文字取原文 */
const scopesOf = (app: App) =>
  Object.fromEntries(
    app
      .bind({ contributions })
      .contributions.use.collect('authority:scope')
      .map(({ key, spec }) => [key, toSource(spec)]),
  );

describe('范围的说明', () => {
  it('触及与会话管理按「对象:动作」交，随设置变的 field 是自己登记过的会话设置字段', async () => {
    dirs = reachDirs();
    const { app } = await startReach(dirs);
    apps.push(app);
    const scopes = scopesOf(app);
    const fieldOf = (key: string) => [scopes[key]?.label, scopes[key]?.field];
    expect(Object.keys(scopes).sort()).toEqual([
      '@aalis/plugin-reach/local:exec',
      '@aalis/plugin-reach/local:network',
      '@aalis/plugin-reach/local:read',
      '@aalis/plugin-reach/local:write',
      '@aalis/plugin-session-manager/session:operate',
      '@aalis/plugin-session-manager/session:read',
    ]);
    expect(
      [
        '@aalis/plugin-reach/local:read',
        '@aalis/plugin-reach/local:write',
        '@aalis/plugin-reach/local:exec',
        '@aalis/plugin-reach/local:network',
        '@aalis/plugin-session-manager/session:read',
        '@aalis/plugin-session-manager/session:operate',
      ].map(fieldOf),
    ).toEqual([
      ['读本机文件', 'tier'],
      ['写本机文件', 'tier'],
      ['跑本机命令', 'tier'],
      ['联网', undefined],
      ['读别的会话', 'readScope'],
      ['操作别的会话', undefined],
    ]);
    const fields = app
      .bind({ sessionSettings })
      .sessionSettings.use.getAll()
      .map(entry => `${entry.plugin}/${entry.key}`);
    expect(fields).toEqual(
      expect.arrayContaining(['@aalis/plugin-reach/tier', '@aalis/plugin-session-manager/readScope']),
    );
  });

  it('权限页按全局键的顺序、照真的会话设置逐项列出：随设置变的写全局的值（可选项的称呼，全局没设时写声明给的没设时的说法）与去哪改，固定的两样都空着', async () => {
    dirs = reachDirs();
    const { app } = await startReach(dirs);
    apps.push(app);
    const pages = pageHost();
    app.bind({ provide }).provide.use(webuiServer, pages.service);
    const rows = toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'scopes'));
    pages.dispose();
    // 第三项：写没写去哪改（随设置变的写，固定的不写）
    expect(rows.map(row => [row.label, row.current, row.where !== ''])).toEqual([
      ['跑本机命令', '全局（插件配置）：按受众', true],
      ['联网', '', false],
      ['读本机文件', '全局（插件配置）：按受众', true],
      ['写本机文件', '全局（插件配置）：按受众', true],
      ['操作别的会话', '', false],
      ['读别的会话', '全局（插件配置）：全部', true],
    ]);
  });

  it('多选的值按可选项来源的称呼写：带分组的写「组名（项名）」，不在可选项里的原样写，勾着代表全部的那一项时只写它，一项不勾的写明', async () => {
    dirs = reachDirs();
    const { app } = await startReach(dirs);
    apps.push(app);
    const settings = app.bind({ sessionSettings }).sessionSettings.use;
    const item = (value: string[]) => ({ plugin: '@aalis/plugin-session-manager', key: 'readScope', value });
    await settings.update(
      { layer: { scope: 'platform', platform: 'onebot' } },
      item(['onebot:group', 'onebot:channel', 'zz:gone']),
    );
    await settings.update({ layer: { scope: 'platformType', platform: 'onebot', type: 'group' } }, item([]));
    await settings.update(
      { layer: { scope: 'platformType', platform: 'onebot', type: 'channel' } },
      item(['*', 'onebot:group']),
    );
    const pages = pageHost();
    app.bind({ provide }).provide.use(webuiServer, pages.service);
    const rows = toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'scopes'));
    pages.dispose();
    expect(rows.find(row => row.label === '读别的会话')?.current).toBe(
      '全局（插件配置）：全部；平台档「onebot」：zz-onebot（群）、zz-onebot（频道）、zz:gone；' +
        '平台类型档「onebot（群）」：一项不勾；平台类型档「onebot（频道）」：全部',
    );
  });

  it('定时任务交操作定时任务，固定、不随设置变：删、停、恢复按任务的主人判', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide });
    host.provide.use(storage, memoryStorage().service as never);
    host.provide.use(tools, { register: () => () => {}, registerGroup: () => () => {} } as never);
    await provideSchedulerDeps(app);
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(schedulerPlugin, {});
    expect(scopesOf(app)).toEqual({
      '@aalis/plugin-scheduler/job:operate': {
        id: 'job:operate',
        label: '操作定时任务',
        rule: '自己建的任务算范围内：建它的那一轮的人都是主人，这一轮的人都在其中才算；夹着别人的、没有人建的算范围外',
      },
    });
  });

  it('发布审核交操作作品，固定、不随设置变：新建按备稿的人，更新与下线按作品的主人判', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide });
    host.provide.use(worksSite, { urlOf: async () => '', management: {} as never });
    host.provide.use(reach, {} as never);
    host.provide.use(storage, {} as never);
    host.provide.use(tools, { register: () => () => {}, registerGroup: () => () => {} } as never);
    await app.plugins.register(publishReview, {});
    expect(scopesOf(app)).toEqual({
      '@aalis/plugin-publish-review/work:operate': {
        id: 'work:operate',
        label: '操作作品',
        rule: '新建作品时备稿的那一轮的人都是它的主人。新建按备稿的人、更新与下线按作品的主人：这一轮的人都在其中才算范围内；夹着别人的、没有主人的、发出之后在别处改过的算范围外',
      },
    });
  });

  it('贡献点晚于发布审核上线：操作作品的说明照样列出', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const host = app.bind({ provide });
    host.provide.use(worksSite, { urlOf: async () => '', management: {} as never });
    host.provide.use(reach, {} as never);
    host.provide.use(storage, {} as never);
    host.provide.use(tools, { register: () => () => {}, registerGroup: () => () => {} } as never);
    await app.plugins.register(publishReview, {});
    expect(app.plugins.getPlugin(publishReview.name)?.state).toBe('active');
    await app.plugins.register(contributionsPlugin);
    expect(Object.keys(scopesOf(app))).toEqual(['@aalis/plugin-publish-review/work:operate']);
  });

  it('OneBot 工具不交范围说明：发群公告按操作别的会话判', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide });
    host.provide.use(tools, { register: () => () => {}, registerGroup: () => () => {} } as never);
    const onebot: PlatformAdapter = {
      adapterName: 'onebot',
      platform: 'onebot',
      getConnections: () => [],
      sendMessage: async () => {},
    };
    host.provide.use(platform, onebot);
    await app.plugins.register(toolOnebot);
    expect(scopesOf(app)).toEqual({});
  });
});
