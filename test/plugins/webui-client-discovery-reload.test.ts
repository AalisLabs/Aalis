import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { declaredProvidesOf } from '../../packages/api-plugin-source/src/index.js';
import { webuiClient } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, type Logger, provide, services } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';

// webui-server 开门时把扫描到的前端包登记成 webui-client 的条目（优先级 -1），reload 出来的新实例与冷启动一样重新登记；
// 主动 provide webui-client 的插件优先级更高，默认胜出。

const apps: App[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (cond()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`等待超时: ${what}`);
}

it('reload 与冷启动一样：扫描到的前端重新登记，主动覆盖仍是胜者', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-webui-reload-'));
  dirs.push(dir);
  const pkg = join(dir, 'packages', 'zz-client');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'zz-client', aalis: { client: true } }));
  writeFileSync(join(pkg, 'dist', 'index.html'), '<!doctype html>');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'zz-app' }));

  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  const app = new App({ logger });
  provideEvents(app);
  provideMemoryStorage(app);
  apps.push(app);
  provideHostPaths(app, dir);
  await registerNetwork(app);
  await app.plugins.register(webuiServer, { port: 0, host: '127.0.0.1', autoOpen: false, tokenMode: 'ephemeral' });
  await app.plugins.register(
    definePlugin({
      name: 'zz-override',
      uses: { provide },
      apply: ({ provide }) => void provide.use(webuiClient, { getClientDir: () => dir }),
    }),
  );
  const lookup = app.bind({ services }).services.use;
  const entries = () => lookup.all(webuiClient).map(view => view.contextId);
  await until(() => entries().includes('zz-client'), '冷启动登记扫描到的前端');

  expect(await app.plugins.reload(webuiServer.name)).toBe(true);
  await until(() => entries().includes('zz-client'), 'reload 后重新登记扫描到的前端');

  expect(entries()).toEqual(['zz-override', 'zz-client']);
  expect(lookup.get(webuiClient)?.getClientDir(), '主动覆盖仍是胜者').toBe(dir);
});

it('根依赖里的前端包按包名在 node_modules 里找：exports 没列 ./package.json 的照样登记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-webui-sealed-'));
  dirs.push(dir);
  const pkg = join(dir, 'node_modules', 'zz-sealed-client');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: 'zz-sealed-client', aalis: { client: true }, exports: { '.': './index.js' } }),
  );
  writeFileSync(join(pkg, 'dist', 'index.html'), '<!doctype html>');
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'zz-app', dependencies: { 'zz-sealed-client': '^1.0.0' } }),
  );

  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  const app = new App({ logger });
  provideEvents(app);
  provideMemoryStorage(app);
  apps.push(app);
  provideHostPaths(app, dir);
  await registerNetwork(app);
  await app.plugins.register(webuiServer, { port: 0, host: '127.0.0.1', autoOpen: false, tokenMode: 'ephemeral' });
  const lookup = app.bind({ services }).services.use;
  await until(() => lookup.all(webuiClient).some(view => view.contextId === 'zz-sealed-client'), '登记根依赖里的前端');
});

it('包清单声明要提供的服务等于它登记的服务：代扫描到的前端包登记的 webui-client 条目，登记方也是它', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-webui-manifest-'));
  dirs.push(dir);
  const pkg = join(dir, 'packages', 'zz-client');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'zz-client', aalis: { client: true } }));
  writeFileSync(join(pkg, 'dist', 'index.html'), '<!doctype html>');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'zz-app' }));

  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  const app = new App({ logger });
  provideEvents(app);
  provideMemoryStorage(app);
  apps.push(app);
  provideHostPaths(app, dir);
  await registerNetwork(app);
  await app.plugins.register(webuiServer, { port: 0, host: '127.0.0.1', autoOpen: false, tokenMode: 'ephemeral' });
  const lookup = app.bind({ services }).services.use;
  await until(() => lookup.all(webuiClient).length > 0, '登记扫描到的前端');

  const registered = lookup.names().filter(name => lookup.inspect(name).some(({ seat }) => seat === webuiServer.name));
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../packages/plugin-webui-server/package.json'), 'utf-8'),
  );
  expect(registered.sort()).toEqual(declaredProvidesOf(manifest).sort());
});
