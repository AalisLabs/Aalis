import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';
import { App, declaresPlugin } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { derivePaths, initDataDir } from '../../packages/runtime/src/data-dir.js';
import { pluginSettings, renderConfig } from '../../packages/template/src/files.js';
import { MINIMAL_BASE } from '../../packages/template/src/plugins.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 脚手架生成的 aalis.config.yaml：插件段，不写平台档。工具分组没设时由 plugin-tools 按会话从哪里建的给
// （在 WebUI 或终端建的开全部分组，聊天平台与内部会话不开），见 tools-session-groups.test.ts。

const WEBUI = '@aalis/plugin-webui-server';

const NETWORK = '@aalis/plugin-network';

const configOf = (enabled: Set<string>, ollama?: string, webuiHost?: string) =>
  parse(renderConfig(pluginSettings(enabled, ollama, webuiHost), 'zh-CN'));

describe('create-aalis renderConfig', () => {
  it.each([[[WEBUI, '@aalis/plugin-llm-deepseek']], [[]]])('不写平台档，与插件段有没有内容无关（%j）', plugins => {
    expect(configOf(new Set(plugins))).not.toHaveProperty('sessionConfig');
  });

  it('密钥桩照旧写在插件段', () => {
    expect(configOf(new Set([WEBUI, '@aalis/plugin-llm-deepseek'])).plugins['@aalis/plugin-llm-deepseek']).toEqual({
      apiKey: '',
    });
  });

  it('bare 档（空集）：仍是合法 YAML，plugins 为空对象', () => {
    const cfg = configOf(new Set());
    expect(cfg.plugins).toEqual({});
    expect(cfg.disabledPlugins).toEqual([]);
  });

  it('要密钥的对话模型与 embedding 各留空的 apiKey，Claude 也一样', () => {
    const enabled = [
      '@aalis/plugin-llm-deepseek',
      '@aalis/plugin-llm-openai',
      '@aalis/plugin-llm-anthropic',
      '@aalis/plugin-embedding-openai',
    ];
    const cfg = configOf(new Set(enabled));
    for (const name of enabled) expect(cfg.plugins[name], name).toEqual({ apiKey: '' });
  });

  it('给了语言列表时写进 plugin-i18n 的插件段（按给的顺序），与别的插件段并列；没给时不写这一段', () => {
    const settings = pluginSettings(new Set([WEBUI, '@aalis/plugin-llm-deepseek']));
    const cfg = parse(renderConfig(settings, 'zh-CN', ['zh-CN', 'en']));
    expect(cfg.plugins['@aalis/plugin-i18n']).toEqual({ language: ['zh-CN', 'en'] });
    expect(cfg.plugins['@aalis/plugin-llm-deepseek']).toEqual({ apiKey: '' });
    expect(parse(renderConfig(pluginSettings(new Set()), 'en', ['en'])).plugins).toEqual({
      '@aalis/plugin-i18n': { language: ['en'] },
    });
    expect(configOf(new Set([WEBUI])).plugins['@aalis/plugin-i18n']).toBeUndefined();
  });

  it('设了 OLLAMA_HOST 时写进已装的 Ollama 插件的 baseUrl，别的插件不带', () => {
    const enabled = new Set([
      '@aalis/plugin-llm-ollama',
      '@aalis/plugin-embedding-ollama',
      '@aalis/plugin-llm-deepseek',
    ]);
    const cfg = configOf(enabled, 'http://192.0.2.1:11434');
    expect(cfg.plugins['@aalis/plugin-llm-ollama']).toEqual({ baseUrl: 'http://192.0.2.1:11434' });
    expect(cfg.plugins['@aalis/plugin-embedding-ollama']).toEqual({ baseUrl: 'http://192.0.2.1:11434' });
    expect(cfg.plugins['@aalis/plugin-llm-deepseek']).toEqual({ apiKey: '' });
    expect(configOf(enabled).plugins['@aalis/plugin-llm-ollama'], '没设时用插件自己的默认地址').toBeUndefined();
  });
});

describe('--webui-host 写进配置', () => {
  const enabled = new Set([WEBUI, NETWORK, '@aalis/plugin-llm-deepseek']);

  it.each([
    '0.0.0.0',
    '::',
    '192.0.2.1',
    'bot.example',
  ])('监听本机以外的 %s：WebUI 服务照写这个地址、不自动打开浏览器，网络服务打开允许监听的开关', host => {
    expect(configOf(enabled, undefined, host).plugins).toEqual({
      '@aalis/plugin-llm-deepseek': { apiKey: '' },
      [NETWORK]: { inbound: { listenBeyondLoopback: true } },
      [WEBUI]: { host, autoOpen: false },
    });
  });

  it.each(['127.0.0.1', '127.8.8.8', '::1', 'localhost'])('监听本机回环的 %s：不动网络服务的开关', host => {
    expect(configOf(enabled, undefined, host).plugins).toEqual({
      '@aalis/plugin-llm-deepseek': { apiKey: '' },
      [WEBUI]: { host, autoOpen: false },
    });
  });

  it('照它启动：WebUI 服务读到这两项，网络服务不再拒绝这个地址，没写的配置项照旧取默认', async () => {
    const { plugins } = configOf(enabled, undefined, '192.0.2.1');
    expect(Object.keys(webuiServer.configSchema ?? {})).toEqual(expect.arrayContaining(Object.keys(plugins[WEBUI])));
    const app = new App({ logger: silentLogger() });
    onTestFinished(() => app.stop());
    await registerNetwork(app, plugins[NETWORK]);
    // 文档用地址，本机没有：真去听才会报这个错，被开关拦下的报的是「没打开」
    const listening = (await networkFor(app, 'web')).serve({ host: plugins[WEBUI].host, port: 0 }, { request() {} });
    await expect(listening).rejects.toMatchObject({ code: 'EADDRNOTAVAIL' });
  });
});

// `--init` 建的数据目录与脚手架生成的数据目录都不写平台档：两份实现（模板引用不了 runtime），在这里一起核
describe('平台档：create-aalis 与 --init 都不写', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('两边写出的主配置都没有 sessionConfig', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-init-parity-'));
    dirs.push(dir);
    const paths = derivePaths(join(dir, 'home'), join(dir, 'app'), { name: 'aalis' });
    initDataDir(paths);
    expect(parse(readFileSync(paths.config, 'utf-8'))).not.toHaveProperty('sessionConfig');
    expect(configOf(new Set())).not.toHaveProperty('sessionConfig');
  });
});

// 最小档装上会话设置插件：靠 aalis-plugin 关键词经插件发现加载，不另手动登记
describe('最小档带会话设置', () => {
  it('MINIMAL_BASE 在会话管理之后列出会话设置插件，它的 package.json 带 aalis-plugin 关键词', () => {
    const at = MINIMAL_BASE.indexOf('@aalis/plugin-session-settings');
    expect(at).toBe(MINIMAL_BASE.indexOf('@aalis/plugin-session-manager') + 1);
    const manifest = JSON.parse(
      readFileSync(new URL('../../packages/plugin-session-settings/package.json', import.meta.url), 'utf-8'),
    );
    expect(declaresPlugin(manifest)).toBe(true);
  });
});
