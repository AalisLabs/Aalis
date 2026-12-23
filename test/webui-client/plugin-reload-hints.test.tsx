// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type App, definePlugin, defineService, optional, provide } from '../../packages/core/src/index.js';
import type { PluginRow } from '../../packages/plugin-webui-client/src/plugins/list.js';
import { restartedWith } from '../../packages/plugin-webui-client/src/plugins/status.js';
import type { ConfigSchema } from '../../packages/schema-config/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { ALL } from '../fixtures/session-settings.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { type Harness, renderApp, setupDesktop, setupDialogs } from './harness.js';
import { pluginRoutes } from './plugin-routes.js';

// ════════════════════════════════════════════════════════════
// 插件详情里写明会不会重载：头部一行写重载它会连带重启几个插件，点开列出是哪些；配置里改了、保存会让插件重载的项在控件下面写一句，
// 撤销就没了；底部那条写保存会不会重载、连带几个。只改了可按会话设置的与写着 live 的项不重载；插件启动失败、还在启动时改什么都重载；停用着的不重载。
// 连带哪些由页面按插件列表算，与内核真的重载时重启的那一批对照
// ════════════════════════════════════════════════════════════

let ui: Harness | undefined;
const apps: App[] = [];

setupDialogs();

beforeEach(setupDesktop);

afterEach(async () => {
  ui?.close();
  ui = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const [memory, rooms, pool, both, host] = ['zz:memory', 'zz:rooms', 'zz:pool', 'zz:both', 'zz:host'].map(name =>
  defineService<object>(name),
);

const SCHEMA = {
  limit: { type: 'number', label: '上限', default: 10, session: { appliesTo: ALL, prominence: 'advanced' } },
  path: { type: 'string', label: '位置', default: '<位置>' },
  net: { label: '网络', fields: { timeout: { type: 'number', label: '超时', default: 5 } } },
  entries: { type: 'array', label: '条目', items: { name: { type: 'string', label: '名字' } }, default: [] },
  size: { type: 'number', label: '条数', default: 3, live: true },
  look: { label: '样子', live: true, fields: { wide: { type: 'number', label: '宽', default: 80 } } },
} satisfies ConfigSchema;

/**
 * zz-store 提供 memory、pool（另有 zz-spare 提供）与 both（另有 zz-rooms 提供），宿主自己提供 host。重载它时要重启的：zz-rooms 要 memory，
 * zz-chat 要 zz-rooms 提供的 rooms，zz-paired 要 both、两家提供的都停下；不受影响的：只可选地用 memory 的、要 pool 的、要 host 的、停用着的
 */
async function boot({
  apply = () => {},
  disabled = false,
}: {
  apply?(): void | Promise<void>;
  disabled?: boolean;
} = {}) {
  const { app, store } = hostedApp({
    plugins: { 'zz-store': {} },
    ...(disabled && { disabledPlugins: ['zz-store'] }),
  });
  apps.push(app);
  app.bind({ provide }).provide.use(host, {});
  const starts: string[] = [];
  const plugin = (
    name: string,
    uses: Record<string, unknown>,
    gives: Array<typeof memory> = [],
    configSchema?: ConfigSchema,
  ) =>
    definePlugin({
      name,
      displayName: `<${name}>`,
      uses: { provide, ...uses } as { provide: typeof provide },
      apply: async caps => {
        starts.push(name);
        if (name === 'zz-store') await apply();
        for (const service of gives) caps.provide.use(service, {});
      },
      configSchema,
    });
  const source = plugin('zz-store', {}, [memory, pool, both], SCHEMA);
  void registerFromDoc(app, store, source);
  for (const definition of [
    plugin('zz-spare', {}, [pool]),
    plugin('zz-rooms', { memory }, [rooms, both]),
    plugin('zz-chat', { rooms, host }),
    plugin('zz-paired', { both }),
    plugin('zz-reader', { memory: optional(memory) }),
    plugin('zz-pooled', { pool }),
    plugin('zz-hosted', { host }),
  ])
    void app.plugins.register(definition);
  void app.plugins.register(plugin('zz-off', { memory }), undefined, undefined, { disabled: true });
  return { app, starts, ...pluginRoutes(app) };
}

async function open(options?: Parameters<typeof boot>[0], settled = true) {
  const booted = await boot(options);
  if (settled) await pluginsSettled(booted.app);
  ui = await renderApp('/plugins/zz-store', {}, { '/api/plugins': booted.list });
  await screen.findByRole('heading', { name: '配置' });
  return booted;
}

const LISTED = '<zz-rooms>、<zz-paired>、<zz-chat>';
const form = () => within(document.querySelector('.config-form') as HTMLElement);
const control = (label: string) => form().getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(control(label), { target: { value } });
/** 写着「保存后会重载插件」的各项 */
const hinted = () =>
  form()
    .queryAllByText('保存后会重载插件')
    .map(note => note.closest('.field-row, .config-group')?.querySelector('label, h4')?.textContent);
const bar = () => document.querySelector('.config-bar-text')?.textContent;
/** 底部那条最右边的按钮：保存 */
const button = () => [...document.querySelectorAll('.config-bar button')].at(-1)?.textContent;

it('连带重启的那一批：与内核重载它时重启的相同', async () => {
  const { app, starts, list } = await boot();
  await pluginsSettled(app);
  const rows = (await list()).plugins as PluginRow[];
  for (const row of rows) {
    if (row.state === 'disabled') continue;
    starts.length = 0;
    await app.plugins.reload(row.instanceId);
    await pluginsSettled(app);
    const expected = starts.filter(name => name !== row.instanceId).sort();
    expect(
      restartedWith(row, rows)
        .map(plugin => plugin.instanceId)
        .sort(),
      row.instanceId,
    ).toEqual(expected);
  }
  const store = rows.find(row => row.instanceId === 'zz-store')!;
  expect(
    restartedWith(store, rows)
      .map(row => row.instanceId)
      .sort(),
  ).toEqual(['zz-chat', 'zz-paired', 'zz-rooms']);
});

describe('头部', () => {
  it('写重载它会连带重启几个，点开列出名字', async () => {
    await open();
    const toggle = await screen.findByRole('button', { name: '重载它会连带重启 3 个插件' });
    expect(screen.queryByText(LISTED)).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText(LISTED)).toBeTruthy();
  });

  it('一个都不连带时不写', async () => {
    const { list } = await boot();
    await pluginsSettled(apps[0]);
    ui = await renderApp('/plugins/zz-chat', {}, { '/api/plugins': list });
    await screen.findByRole('button', { name: '重载' });
    expect(screen.queryByText(/连带重启/)).toBeNull();
  });
});

describe('配置', () => {
  it('改了会重载的项写在那一项下面，撤销就没了；底部写保存会重载与连带几个；只改了可按会话设置的不写', async () => {
    await open();
    expect(hinted()).toEqual([]);
    type('上限', '20');
    expect([hinted(), bar(), button()]).toEqual([[], '1 项未保存', '保存']);
    type('位置', '<新位置>');
    type('超时', '9');
    fireEvent.click(form().getByRole('button', { name: '添加' }));
    expect(hinted()).toEqual(['位置', '超时', '条目']);
    expect([bar(), button()]).toEqual(['4 项未保存，保存会重载插件，连带重启 3 个', '保存并重载']);
    for (const undo of ['撤销位置', '撤销超时', '撤销']) fireEvent.click(form().getByRole('button', { name: undo }));
    expect([hinted(), bar(), button()]).toEqual([[], '1 项未保存', '保存']);
  });

  it('只改了写着 live 的项与分组：不写重载，按钮是保存', async () => {
    await open();
    type('条数', '4');
    type('宽', '90');
    expect([hinted(), bar(), button()]).toEqual([[], '2 项未保存', '保存']);
  });

  it('启动失败的：改什么保存都重载，没有连带的不写几个', async () => {
    await open({
      apply: () => {
        throw new Error('<起不来>');
      },
    });
    await screen.findByText(/<起不来>/, { selector: '.plugin-summary-reason' });
    type('上限', '20');
    expect([hinted(), bar(), button()]).toEqual([['上限'], '1 项未保存，保存会重载插件', '保存并重载']);
  });

  it('还在启动的：改什么保存都重载', async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    await open({ apply: () => gate }, false);
    type('上限', '20');
    expect([hinted(), button()]).toEqual([['上限'], '保存并重载']);
    release();
    await pluginsSettled(apps[0]);
    await act(async () => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect([hinted(), button()]).toEqual([[], '保存']));
  });

  it('停用着的：只保存，不写重载', async () => {
    await open({ disabled: true });
    type('位置', '<新位置>');
    expect([hinted(), bar(), button()]).toEqual([[], '1 项未保存', '保存']);
  });
});
