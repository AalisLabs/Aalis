import { afterEach, describe, expect, it, vi } from 'vitest';
import { packageManager } from '../../packages/api-package-manager/src/index.js';
import { withoutProxyVariables } from '../../packages/api-process/src/index.js';
import { App, defineService, provide, services } from '../../packages/core/src/index.js';
import packageManagerPlugin from '../../packages/plugin-package-manager/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerNetwork } from '../fixtures/network.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 包管理起的 npm 拿到的环境由网络服务按包管理这个实例的出口给：去掉宿主环境里继承来的代理变量，经代理出口时写上出口的
// 代理地址。子进程是替身，只记下交给它的环境，不起真的 npm。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const egresses: FakeEgress[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) await app.stop();
  for (const egress of egresses.splice(0)) await egress.close();
});

/** 登记网络服务（配置 networkConfig）与包管理，查一次安装源；交回交给 npm 的环境 */
async function npmEnvUnder(networkConfig: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const calls: Array<{ cmd: string; env?: Record<string, string | undefined> }> = [];
  const host = app.bind({ provide, services });
  host.provide.use(defineService<object>('process'), {
    execFile: async (cmd: string, _args: readonly string[], opts?: { env?: Record<string, string | undefined> }) => {
      calls.push({ cmd, env: opts?.env });
      return { stdout: 'https://registry.example.invalid/\n', stderr: '', code: 0 };
    },
    readExternalFile: async () => {
      throw new Error('ENOENT');
    },
  });
  provideHostPaths(app, '/zz-pm-egress');
  await registerNetwork(app, networkConfig);
  await app.plugins.register(packageManagerPlugin);
  await pluginsSettled(app);
  const service = host.services.use.get(packageManager);
  if (!service) throw new Error('package-manager 没有激活');
  expect(await service.registry()).toBe('https://registry.example.invalid');
  const npm = calls.filter(call => call.cmd === 'npm');
  expect(npm).toHaveLength(1);
  return npm[0].env;
}

describe('package-manager 的连接经它的出口', () => {
  it('npm 拿到的代理变量按包管理实例的出口', async () => {
    const egress = await fakeEgress();
    egresses.push(egress);
    vi.stubEnv('ALL_PROXY', 'http://inherited.invalid:1');
    const env = await npmEnvUnder({
      egresses: [{ name: 'metered', url: egress.url }],
      instanceEgress: [{ instance: packageManagerPlugin.name, egress: 'metered' }],
    });
    expect(env).toMatchObject({
      PATH: process.env.PATH,
      HTTP_PROXY: egress.url,
      HTTPS_PROXY: egress.url,
      npm_config_proxy: egress.url,
      npm_config_https_proxy: egress.url,
      NO_PROXY: 'localhost,127.0.0.1,::1',
    });
    expect(env).not.toHaveProperty('ALL_PROXY');
  });

  it('直连时 npm 不带继承来的代理变量', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://inherited.invalid:1');
    vi.stubEnv('npm_config_proxy', 'http://inherited.invalid:2');
    const env = await npmEnvUnder({});
    expect(env?.PATH).toBe(process.env.PATH);
    expect(env).toEqual(withoutProxyVariables(env ?? {}));
  });
});
