import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { OptionsContribution } from '../../packages/api-webui/src/index.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import networkPlugin from '../../packages/plugin-network/src/index.js';
import { validateConfig } from '../../packages/schema-config/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 网络服务的配置：写错的项由 schema 的校验当场标出；重名的出口与重复指定的实例记 error、只用第一条；对不上的出口记 error；
// 启动日志写明环境变量里的代理设置不起作用（列名字不列值）与各实例的出口（不写账号密码）；两个可选项来源。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const saved = new Map<string, string | undefined>();
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
});

function setEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

/** 记下各级日志的 App：日志器不分作用域，插件的日志也记在这里 */
function recordingApp(): { app: App; logs: { level: string; message: string }[] } {
  const logs: { level: string; message: string }[] = [];
  const record = (level: string) => (message: string) => logs.push({ level, message });
  const logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
  } as unknown as Logger;
  const app = new App({ logger });
  apps.push(app);
  return { app, logs };
}

describe('配置校验', () => {
  it('schema 的校验标出写错的代理地址、出口名、网段、端口、不判地址的主机与主机白名单', () => {
    const issues = validateConfig(networkPlugin.configSchema as never, {
      egresses: [
        { name: 'ok', url: 'http://127.0.0.1:7890' },
        { name: 'path', url: 'http://127.0.0.1:7890/x' },
        { name: 'cred', url: 'http://u:p@127.0.0.1:7890' },
        { name: 'socks', url: 'socks5://127.0.0.1:1080' },
        { name: 'direct', url: 'http://127.0.0.1:7890' },
      ],
      policy: {
        denyCidrs: ['10.0.0.0/8', 'fd00::/129'],
        allowedPorts: ['443', '0'],
        trustedHosts: ['nas.lan', '*.lan'],
      },
      inbound: { allowedHosts: ['app.example:8443', 'https://app.example'] },
    });
    expect(issues.map(issue => issue.path)).toEqual([
      'egresses[1].url',
      'egresses[2].url',
      'egresses[3].url',
      'egresses[4].name',
      'policy.denyCidrs',
      'policy.allowedPorts',
      'policy.trustedHosts',
      'inbound.allowedHosts',
    ]);
    expect(issues.slice(4).map(issue => issue.message)).toEqual([
      expect.stringContaining('fd00::/129 不是网段'),
      expect.stringContaining('0 不是端口'),
      expect.stringContaining('*.lan 不是主机名或 IP 地址'),
      expect.stringContaining('https://app.example 不是主机名'),
    ]);
  });

  it.each(['70000', '80.5', 'Infinity'])('只允许的端口只认 1 到 65535 的整数：%s 标出', entry => {
    const issues = validateConfig(networkPlugin.configSchema as never, { policy: { allowedPorts: [entry] } });
    expect(issues.map(issue => [issue.path, issue.message])).toEqual([
      ['policy.allowedPorts', expect.stringContaining(`${entry} 不是端口`)],
    ]);
  });

  it('主机白名单：带端口的照收（比对时去掉端口），带通配符的标出（它不匹配任何请求）', () => {
    const check = (entry: string) =>
      validateConfig(networkPlugin.configSchema as never, { inbound: { allowedHosts: [entry] } }).map(issue => [
        issue.path,
        issue.message,
      ]);
    expect(check('app.example:8443')).toEqual([]);
    expect(check('*.app.example')).toEqual([
      ['inbound.allowedHosts', expect.stringContaining('*.app.example 不是主机名')],
    ]);
  });

  it('重名的出口与重复指定的实例记 error，只用第一条', async () => {
    const { app, logs } = recordingApp();
    await registerNetwork(app, {
      egresses: [
        { name: 'p', url: 'http://10.0.0.1:1' },
        { name: 'p', url: 'http://10.0.0.2:2' },
      ],
      instanceEgress: [
        { instance: 'twice', egress: 'p' },
        { instance: 'twice', egress: 'direct' },
      ],
    });
    const twice = await networkFor(app, 'twice');
    expect(twice.routeFor('192.0.2.1')).toMatchObject({ host: '10.0.0.1', port: 1 });
    expect(logs.filter(log => log.level === 'error').map(log => log.message)).toEqual([
      '出口名 p 重复，只用第一个。',
      '插件实例 twice 指定了两次出口，只用第一条。',
    ]);
  });

  it.each([
    ['中间夹着换行', 'hun\nter2', '夹着换行或别的控制字符'],
    ['写成了布尔', true, '期望 string，得到 boolean'],
    ['写成了映射（花括号没加引号）', { ter2: null }, '期望 string，得到 object'],
    ['写成了列表（方括号没加引号）', ['ter2'], '期望 string，得到 array'],
    ['引用的键不在密钥存储里', { $secret: 'egress.broken' }, '引用的键 egress.broken 不在密钥存储里'],
  ])('出口的密码%s：记一条 error、不用这个出口，指着它的出站一律拒绝，别的出口照用', async (_, password, reason) => {
    const { app, logs } = recordingApp();
    await registerNetwork(app, {
      egresses: [
        { name: 'broken', url: 'http://10.0.0.1:1', username: 'who', password },
        { name: 'p', url: 'http://10.0.0.2:2', username: 'who', password: 'hunter2\n' },
      ],
      instanceEgress: [
        { instance: 'one', egress: 'broken' },
        { instance: 'two', egress: 'p' },
      ],
    });
    expect(app.plugins.getPlugin('@aalis/plugin-network')?.state).toBe('active');
    const broken = await networkFor(app, 'one');
    expect(() => broken.routeFor('192.0.2.1')).toThrow(/插件实例 one 的出口 broken 没有定义/);
    expect((await networkFor(app, 'two')).routeFor('192.0.2.1')).toMatchObject({
      host: '10.0.0.2',
      password: 'hunter2',
    });
    expect(logs.filter(log => log.level === 'error').map(log => log.message)).toEqual([
      `出口 broken 的密码有误，不用这个出口：${reason}。`,
      '插件实例 one 的出口 broken 没有定义，它的出站连接一律拒绝。',
    ]);
    expect(logs.map(log => log.message).join()).not.toContain('ter2');
  });

  it('出口的密码是没加引号的数字：照写的当文字用；没写、留空的没有密码', async () => {
    const { app, logs } = recordingApp();
    const egresses = [{ name: 'digits', password: 20261224 }, { name: 'unset' }, { name: 'blank', password: '' }];
    await registerNetwork(app, {
      egresses: egresses.map(egress => ({ ...egress, url: 'http://10.0.0.1:1', username: 'who' })),
      instanceEgress: egresses.map(({ name }) => ({ instance: name, egress: name })),
    });
    const routes = [];
    for (const { name } of egresses) routes.push((await networkFor(app, name)).routeFor('192.0.2.1'));
    const route = { kind: 'proxy', host: '10.0.0.1', port: 1, username: 'who' };
    expect(routes).toEqual([{ ...route, password: '20261224' }, route, route]);
    expect(logs.filter(log => log.level === 'warn' || log.level === 'error')).toEqual([]);
  });

  it('出口列表写成了映射：网络服务照常起，记一条警告、按没有出口处理，指着出口的出站拒绝', async () => {
    const { app, logs } = recordingApp();
    await registerNetwork(app, {
      egresses: { name: 'p', url: 'http://10.0.0.2:2' },
      instanceEgress: [{ instance: 'one', egress: 'p' }],
    });
    expect(app.plugins.getPlugin('@aalis/plugin-network')?.state).toBe('active');
    expect(logs.filter(log => log.level === 'warn').map(log => log.message)).toEqual([
      expect.stringMatching(/^配置项 egresses /),
    ]);
    const one = await networkFor(app, 'one');
    expect(() => one.routeFor('192.0.2.1')).toThrow(/插件实例 one 的出口 p 没有定义/);
  });

  it('对不上的默认出口与实例出口，激活时各记一条 error', async () => {
    const { app, logs } = recordingApp();
    await registerNetwork(app, { defaultEgress: 'gone', instanceEgress: [{ instance: 'typo', egress: 'nope' }] });
    expect(logs.filter(log => log.level === 'error').map(log => log.message)).toEqual([
      '默认出口 gone 没有定义，没有单独指定出口的插件实例的出站连接一律拒绝。',
      '插件实例 typo 的出口 nope 没有定义，它的出站连接一律拒绝。',
    ]);
  });

  it('出口策略写错时激活记一条 error，点出写错的那项；网络服务照常起', async () => {
    const { app, logs } = recordingApp();
    await registerNetwork(app, { policy: { denyCidrs: ['10.0.0.0/8', 'fd00::/129'] } });
    expect(app.plugins.getPlugin('@aalis/plugin-network')?.state).toBe('active');
    expect(logs.filter(log => log.level === 'error').map(log => log.message)).toEqual([
      expect.stringMatching(/^出口策略有误：policy\.denyCidrs fd00::\/129 不是网段/),
    ]);
  });
});

describe('启动日志', () => {
  it('写明环境代理不起作用（列名字不列值），列出默认出口与各实例的出口，不写账号密码', async () => {
    setEnv('HTTPS_PROXY', 'http://env-secret@10.9.9.9:1');
    setEnv('no_proxy', '.corp');
    const { app, logs } = recordingApp();
    await registerNetwork(app, {
      egresses: [{ name: 'metered', url: 'http://10.0.0.8:3128', username: 'who', password: 'hunter2' }],
      instanceEgress: [{ instance: '@aalis/plugin-x', egress: 'metered' }],
    });
    const info = logs.filter(log => log.level === 'info').map(log => log.message);
    const envLine = info.find(line => line.startsWith('环境变量里的代理设置'));
    expect(envLine).toMatch(/HTTPS_PROXY/);
    expect(envLine).toMatch(/no_proxy/);
    expect(envLine).not.toMatch(/env-secret|10\.9\.9\.9|\.corp/);
    expect(info).toContain('网络出口：默认 direct；按实例指定 @aalis/plugin-x → metered (10.0.0.8:3128)');
    expect(logs.map(log => log.message).join('\n')).not.toMatch(/hunter2|who/);
  });

  it('环境里没有代理变量时不记那一条；没有按实例指定的出口时写明', async () => {
    for (const name of Object.keys(process.env)) {
      if (/^(https?|all|ftp|no)_proxy$|^npm_config_(https_)?proxy$|^npm_config_noproxy$/i.test(name)) {
        saved.set(name, process.env[name]);
        delete process.env[name];
      }
    }
    const { app, logs } = recordingApp();
    await registerNetwork(app);
    const info = logs.filter(log => log.level === 'info').map(log => log.message);
    expect(info.filter(line => line.startsWith('环境变量里的代理设置'))).toEqual([]);
    expect(info).toContain('网络出口：默认 direct；没有按实例指定的出口');
  });
});

describe('可选项来源', () => {
  it('network-egresses 列 direct 与配置里的出口名，network-instances 列插件实例', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    await registerNetwork(app, { egresses: [{ name: 'p', url: 'http://10.0.0.1:1' }] });
    const sources = app.bind({ contributions }).contributions.use.collect('webui:options');
    const list = (id: string) =>
      (sources.find(source => source.spec.id === id)?.spec as OptionsContribution | undefined)?.list();
    expect(await list('network-egresses')).toEqual([
      { value: 'direct', label: 'direct' },
      { value: 'p', label: 'p' },
    ]);
    const instances = (await list('network-instances'))?.map(item => item.value);
    expect(instances).toContain('@aalis/plugin-network');
    expect(instances).toContain('@aalis/plugin-events');
  });
});
