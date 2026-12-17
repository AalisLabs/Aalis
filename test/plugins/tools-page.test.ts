import { afterEach, describe, expect, it } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { markdownCode, webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工具的设置页：过登记门槛，表格列全部登记（含限场所的与以 alias 露出的），写露出的名字、说明、来源、场所与让位给谁；选中一行
// 在详情里看原名、alias、分组、位置、命令写在定义里的命令原文与参数表。登记上交了文件夹的行才有删除，交了提升的才有提升到全局，
// 都交给登记方，做不成（抛错）与登记不存在回错误而不是当成功；登记有增减都推 invalidate。zz-files 登记两条带文件夹的（全局的那条
// 让位、与 zz-pack 的同名，项目里的那条另能提升），zz-pack 登记一条不带的。
// ════════════════════════════════════════════════════════════

const PROJECT = 'workspace:zz-p';
const PARAMETERS = { type: 'object' as const, properties: { target: { type: 'string', description: '目标' } } };

let app: App;
let pages: PageHost;

afterEach(async () => {
  await app.stop();
  pages.dispose();
});

const spec = (
  name: string,
  extra: Partial<Omit<RegisteredTool, 'pluginName'>> = {},
): Omit<RegisteredTool, 'pluginName'> => ({
  definition: { type: 'function', function: { name, description: `${name} 的说明`, parameters: PARAMETERS } },
  handler: async () => '',
  ...extra,
});

/** 起页面测试台、工具注册表与两个登记工具的插件；fail 为真时文件夹的删除与提升抛错 */
async function boot({ fail = false }: { fail?: boolean } = {}) {
  const calls: string[] = [];
  const act = (what: string) => async () => {
    calls.push(what);
    if (fail) throw new Error(`EACCES: permission denied, ${what}`);
  };
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  pages = pageHost();
  app.bind({ provide }).provide.use(webuiServer, pages.service);
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(
    definePlugin({
      name: 'zz-files',
      uses: { tools },
      apply({ tools }) {
        tools.use.register(
          spec('zz_shared', {
            yields: true,
            display: { kind: 'command', command: 'sh ./run.sh' },
            folder: { dir: '/zz/global/zz_shared', remove: act('remove zz_shared') },
          }),
        );
        tools.use.register(
          spec('zz_proj', {
            place: PROJECT,
            folder: { dir: '/zz/p/zz_proj', remove: act('remove zz_proj'), promote: act('promote zz_proj') },
          }),
        );
      },
    }),
  );
  await app.plugins.register(
    definePlugin({
      name: 'zz-pack',
      uses: { tools },
      apply({ tools }) {
        tools.use.register(spec('zz_shared', { groups: ['zz-g'] }));
      },
    }),
  );
  return {
    calls,
    pack: hashedName('zz_shared', 'zz-pack'),
    shared: hashedName('zz_shared', 'zz-files'),
    proj: hashedName('zz_proj', `zz-files\u0000${PROJECT}`),
  };
}

describe('工具的设置页', () => {
  it('过登记门槛、放在设置里；表格一行一条登记，含限场所的与以 alias 露出的；详情给属性（空的不列）、命令原文与参数表', async () => {
    const { pack, shared, proj } = await boot();
    expect(pages.logs).toEqual([]);
    expect(toSource(pages.view('tools'))).toMatchObject({ title: '工具', placement: 'settings', icon: 'wrench' });
    expect(toSource(await pages.data('tools', 'tools'))).toEqual([
      {
        alias: pack,
        name: 'zz_shared',
        description: 'zz_shared 的说明',
        source: 'zz-pack',
        removable: false,
        promotable: false,
      },
      {
        alias: shared,
        name: shared,
        description: 'zz_shared 的说明',
        source: 'zz-files',
        yieldsTo: 'zz-pack',
        removable: true,
        promotable: false,
      },
      {
        alias: proj,
        name: 'zz_proj',
        description: 'zz_proj 的说明',
        source: 'zz-files',
        place: PROJECT,
        removable: true,
        promotable: true,
      },
    ]);
    expect(toSource(await pages.data('tools', 'tool', { rowKey: shared }))).toEqual([
      { label: '名称', value: 'zz_shared' },
      { label: '只指它的写法', value: shared, kind: 'code' },
      { label: '说明', value: 'zz_shared 的说明' },
      { label: '来源', value: 'zz-files' },
      { label: '让位给', value: 'zz-pack' },
      { label: '分组', value: ['other'] },
      { label: '位置', value: '/zz/global/zz_shared', kind: 'code' },
      { label: '命令', value: 'sh ./run.sh', kind: 'code' },
    ]);
    expect(toSource(await pages.data('tools', 'tool', { rowKey: pack }))).toEqual([
      { label: '名称', value: 'zz_shared' },
      { label: '只指它的写法', value: pack, kind: 'code' },
      { label: '说明', value: 'zz_shared 的说明' },
      { label: '来源', value: 'zz-pack' },
      { label: '分组', value: ['zz-g'] },
    ]);
    expect(await pages.data('tools', 'parameters', { rowKey: proj })).toBe(
      markdownCode(JSON.stringify(PARAMETERS, null, 2), 'json'),
    );
    await expect(pages.data('tools', 'tool', { rowKey: 'zz_none' })).rejects.toThrow('500');
  });

  it('删除与提升交给登记方，成功回一句；登记不在、没交文件夹或提升的回错误，不当成功', async () => {
    const { calls, pack, shared, proj } = await boot();
    expect(toSource(await pages.act('tools', 'deleteTool', { rowKey: shared }))).toEqual({
      status: 200,
      body: { message: `已删除工具 ${shared}` },
    });
    expect(toSource(await pages.act('tools', 'promoteTool', { rowKey: proj }))).toEqual({
      status: 200,
      body: { message: '已把工具 zz_proj 提升到全局' },
    });
    expect(calls).toEqual(['remove zz_shared', 'promote zz_proj']);
    expect(toSource(await pages.act('tools', 'deleteTool', { rowKey: pack }))).toEqual({
      status: 500,
      body: { error: '工具 zz_shared 来自 zz-pack，只读' },
    });
    expect(toSource(await pages.act('tools', 'promoteTool', { rowKey: shared }))).toEqual({
      status: 500,
      body: { error: `工具 ${shared} 不能提升：只有来自项目文件夹的工具能提升到全局` },
    });
    expect(toSource(await pages.act('tools', 'deleteTool', { rowKey: 'zz_none' }))).toEqual({
      status: 500,
      body: { error: '工具 zz_none 不存在' },
    });
    expect(calls).toHaveLength(2);
  });

  it('同一登记方同名、不同场所的两条各是一行：在第二条那一行上删除、提升，落在第二条上', async () => {
    const { calls } = await boot();
    // 这两个场所键接在登记方的实例 id 后面，散列的前 4 位十六进制相同
    const [first, second] = ['workspace:zz-704', 'workspace:zz-804'];
    const record = (what: string) => async () => void calls.push(what);
    await app.plugins.register(
      definePlugin({
        name: 'zz-custom',
        uses: { tools },
        apply({ tools }) {
          for (const place of [first, second]) {
            const folder = {
              dir: `/zz/${place}`,
              remove: record(`remove ${place}`),
              promote: record(`promote ${place}`),
            };
            tools.use.register(spec('zz_build', { place, folder }));
          }
        },
      }),
    );
    const rows = await pages.data<Array<{ alias: string; place?: string }>>('tools', 'tools');
    const row = rows.find(each => each.place === second);
    if (!row) throw new Error('第二条不在表里');
    await pages.act('tools', 'deleteTool', { rowKey: row.alias });
    await pages.act('tools', 'promoteTool', { rowKey: row.alias });
    expect(calls).toEqual([`remove ${second}`, `promote ${second}`]);
  });

  it('登记方删不掉、挪不动（抛错）：回 500 带原因，登记留在表里', async () => {
    const { shared, proj } = await boot({ fail: true });
    const removed = await pages.act('tools', 'deleteTool', { rowKey: shared });
    expect(toSource(removed)).toEqual({
      status: 500,
      body: { error: '删除工具文件夹失败 /zz/global/zz_shared: EACCES: permission denied, remove zz_shared' },
    });
    const promoted = await pages.act('tools', 'promoteTool', { rowKey: proj });
    expect(toSource(promoted)).toEqual({
      status: 500,
      body: { error: '提升工具 zz_proj 失败: EACCES: permission denied, promote zz_proj' },
    });
    expect(await pages.data('tools', 'tools')).toHaveLength(3);
  });

  it('登记有增减都推 invalidate：登记方停用后表里不再有它的工具，新登记的当场在表里', async () => {
    await boot();
    const page = { instance: '@aalis/plugin-tools', pageKey: 'tools' };
    let before = pages.invalidations.length;
    await app.plugins.unload('zz-pack');
    expect(pages.invalidations.slice(before)).toContainEqual(page);
    expect(await pages.data<unknown[]>('tools', 'tools')).toHaveLength(2);
    before = pages.invalidations.length;
    await app.plugins.register(
      definePlugin({
        name: 'zz-late',
        uses: { tools },
        apply: ({ tools }) => void tools.use.register(spec('zz_late')),
      }),
    );
    expect(pages.invalidations.slice(before)).toContainEqual(page);
    expect(await pages.data<unknown[]>('tools', 'tools')).toHaveLength(3);
  });

  it('英文：表头与报错按读者的语言', async () => {
    const { pack } = await boot();
    const failed = await pages.act('tools', 'deleteTool', { rowKey: pack });
    expect(renderIn((failed.body as { error: string }).error, 'en')).toBe(
      'Tool zz_shared comes from zz-pack and is read-only',
    );
    const view = pages.view('tools');
    expect(renderIn(view.title, 'en')).toBe('Tools');
  });
});
