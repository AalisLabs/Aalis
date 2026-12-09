import { afterEach, describe, expect, it } from 'vitest';
import { withoutProxyVariables } from '../../packages/api-process/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 子进程的代理变量：代理变量一族（名字不分大小写）由 withoutProxyVariables 去掉；网络服务的 childEnv 在此之上按调用方实例的
// 出口写上代理变量与 NO_PROXY，直连时不写。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function childEnvOf(config: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerNetwork(app, config);
  return (await networkFor(app, 'spawner')).childEnv;
}

/** 继承来的环境：代理变量一族的各种大小写，加两个名字相近、不属于这一族的 */
const INHERITED = {
  PATH: '/usr/bin',
  HTTP_PROXY: 'http://inherited:1',
  https_proxy: 'http://inherited:2',
  All_Proxy: 'socks5://inherited:3',
  FTP_PROXY: 'http://inherited:4',
  no_proxy: '.corp',
  NPM_CONFIG_PROXY: 'http://inherited:5',
  npm_config_https_proxy: 'http://inherited:6',
  npm_config_noproxy: '.corp',
  HTTP_PROXY_TIMEOUT: '30',
  NODE_USE_ENV_PROXY: '1',
};

describe('withoutProxyVariables', () => {
  it('去掉代理变量一族（名字不分大小写），其余原样，不改入参', () => {
    expect(withoutProxyVariables(INHERITED)).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY_TIMEOUT: '30',
      NODE_USE_ENV_PROXY: '1',
    });
    expect(INHERITED.HTTP_PROXY).toBe('http://inherited:1');
  });
});

describe('childEnv', () => {
  it('经代理出口：去掉继承来的代理变量，写上出口的代理地址（账号密码按 URL 编码）与 NO_PROXY', async () => {
    const childEnv = await childEnvOf({
      egresses: [{ name: 'p', url: 'http://10.0.0.8:3128', username: 'u@x', password: 'p:w/1' }],
      defaultEgress: 'p',
    });
    const proxy = 'http://u%40x:p%3Aw%2F1@10.0.0.8:3128';
    expect(childEnv(INHERITED)).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY_TIMEOUT: '30',
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      npm_config_proxy: proxy,
      npm_config_https_proxy: proxy,
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    });
  });

  it('经代理出口：另写上 NODE_USE_ENV_PROXY，Node 自带的 fetch 与 http 才认代理变量；直连时不写', async () => {
    const viaProxy = await childEnvOf({ egresses: [{ name: 'p', url: 'http://10.0.0.8:3128' }], defaultEgress: 'p' });
    expect(viaProxy({}).NODE_USE_ENV_PROXY).toBe('1');
    expect((await childEnvOf({}))({})).toEqual({});
  });

  it('经不要认证的代理出口：代理地址不带账号密码', async () => {
    const childEnv = await childEnvOf({ egresses: [{ name: 'p', url: 'http://10.0.0.8:3128' }], defaultEgress: 'p' });
    expect(childEnv({}).HTTP_PROXY).toBe('http://10.0.0.8:3128');
  });

  it('直连：只去掉继承来的代理变量，不写', async () => {
    const childEnv = await childEnvOf({});
    expect(childEnv(INHERITED)).toEqual({ PATH: '/usr/bin', HTTP_PROXY_TIMEOUT: '30', NODE_USE_ENV_PROXY: '1' });
  });
});
