import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { pageHost } from '../fixtures/page-host.js';
import { type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 判范围的插件把范围的说明交给贡献点 authority:scope：触及（本机文件与命令，随档位变）、会话管理（别的会话的东西，随取别的会话
// 的范围变）、OneBot 工具（发群公告的群，固定）。随设置变的，field 是这个实例登记过的会话设置字段。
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
  it('触及与会话管理各交一份，field 是自己登记过的会话设置字段', async () => {
    dirs = reachDirs();
    const { app } = await startReach(dirs);
    apps.push(app);
    const scopes = scopesOf(app);
    expect(Object.keys(scopes).sort()).toEqual(['@aalis/plugin-reach/scope', '@aalis/plugin-session-manager/scope']);
    expect(scopes['@aalis/plugin-reach/scope']).toMatchObject({ label: '本机文件与命令', field: 'tier' });
    expect(scopes['@aalis/plugin-session-manager/scope']).toMatchObject({
      label: '别的会话的东西',
      field: 'takeScope',
    });
    const fields = app
      .bind({ sessionSettings })
      .sessionSettings.use.getAll()
      .map(entry => `${entry.plugin}/${entry.key}`);
    expect(fields).toEqual(
      expect.arrayContaining(['@aalis/plugin-reach/tier', '@aalis/plugin-session-manager/takeScope']),
    );
  });

  it('权限页照真的会话设置列出两行：全局的值写可选项的称呼', async () => {
    dirs = reachDirs();
    const { app } = await startReach(dirs);
    apps.push(app);
    const pages = pageHost();
    app.bind({ provide }).provide.use(webuiServer, pages.service);
    const rows = toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'scopes'));
    pages.dispose();
    expect(rows.map(row => [row.label, row.current])).toEqual([
      ['本机文件与命令', '全局（插件配置）：工作区'],
      ['别的会话的东西', '全局（插件配置）：同平台'],
    ]);
  });

  it('OneBot 工具在登记群管工具时交一份发群公告的群，规则固定、没有设置项', async () => {
    const app = new App({ logLevel: 'error' });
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
    await app.plugin(toolOnebot);
    const scopes = scopesOf(app);
    expect(Object.keys(scopes)).toEqual(['@aalis/plugin-tool-onebot/group-notice']);
    expect(scopes['@aalis/plugin-tool-onebot/group-notice']).toMatchObject({ label: '发群公告的群' });
    expect(scopes['@aalis/plugin-tool-onebot/group-notice']).not.toHaveProperty('field');
  });
});
