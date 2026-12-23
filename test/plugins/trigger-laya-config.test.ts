import { describe, expect, it } from 'vitest';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { trigger } from '../../packages/api-trigger/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import { configSchema, normalizeConfig } from '../../packages/plugin-trigger-laya/src/config.js';
import layaPlugin from '../../packages/plugin-trigger-laya/src/index.js';
import { parseConfig } from '../../packages/schema-config/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

const readConfig = (raw: unknown) => normalizeConfig(parseConfig(configSchema, raw));

describe('trigger-laya 配置解析', () => {
  it('保留默认 sidecar 管理方式与逗号名单派生；生效范围与阈值按会话读，不在插件配置的解析结果里', () => {
    expect(readConfig({})).toMatchObject({
      endpoint: 'http://127.0.0.1:17878',
      externalSidecar: false,
      sidecarDir: '',
      triggerNames: [],
      muteKeywords: [],
    });
    for (const endpoint of ['', '  ']) {
      expect(readConfig({ endpoint }).endpoint, JSON.stringify(endpoint)).toBe('http://127.0.0.1:17878');
    }
    expect(readConfig({ audience: 'all', threshold: 0.5 })).not.toHaveProperty('audience');
    expect(readConfig({ threshold: 0.5 })).not.toHaveProperty('threshold');
    expect(
      readConfig({
        endpoint: ' http://127.0.0.1:17879/ ',
        sidecarDir: ' /tmp/fake-sidecar/ ',
        triggerNames: 'a, b',
        muteKeywords: '静音\n停止',
        muteTimeSeconds: 0,
      }),
    ).toMatchObject({
      endpoint: 'http://127.0.0.1:17879',
      sidecarDir: '/tmp/fake-sidecar',
      triggerNames: ['a', 'b'],
      muteKeywords: ['静音', '停止'],
      muteTimeSeconds: 60,
    });
  });

  it('别名与禁言关键词的全角逗号、顿号也算分隔', () => {
    expect(readConfig({ triggerNames: '小艾，艾艾、阿艾', muteKeywords: '闭嘴， 安静、停,别说' })).toMatchObject({
      triggerNames: ['小艾', '艾艾', '阿艾'],
      muteKeywords: ['闭嘴', '安静', '停', '别说'],
    });
  });

  it.each([0, -3, 2.5])('历史行数 %j 不是正整数时用默认的 80 行，写一条告警', historyRows => {
    const warnings: string[] = [];
    expect(
      normalizeConfig(parseConfig(configSchema, { historyRows }, { warn: w => warnings.push(w) })).historyRows,
    ).toBe(80);
    expect(warnings).toEqual([expect.stringContaining('historyRows')]);
  });

  it('小于一秒的禁言时长按缺省的 60 秒算，写一条告警', () => {
    const warnings: string[] = [];
    const parsed = parseConfig(configSchema, { muteTimeSeconds: 0.5 }, { warn: w => warnings.push(w) });
    expect(normalizeConfig(parsed).muteTimeSeconds).toBe(60);
    expect(warnings).toEqual([expect.stringContaining('muteTimeSeconds')]);
  });

  it('坏地址提前拒绝', () => {
    for (const endpoint of [{ host: 'bad' }, 'ftp://localhost/path']) {
      const err = (() => {
        try {
          readConfig({ endpoint });
        } catch (e) {
          return e as Error;
        }
        throw new Error('预期地址错误');
      })();
      expect(err.message).toContain('endpoint');
      expect(err.message).not.toContain('secret');
    }
  });

  // 插件在侧车地址后面拼路径，endpoint 声明 format: 'base-url'；按原文判：末尾单个问号与片段解析后查询串为空，拼出来的
  // 地址照样是坏的
  it.each([
    ['带查询串', 'http://127.0.0.1:17878/?key=zz-placeholder-secret'],
    ['末尾单个问号', 'http://127.0.0.1:17878?'],
    ['带片段', 'http://127.0.0.1:17878#frag'],
    ['带用户名或密码', 'http://user:pass@127.0.0.1:17878'],
  ])('侧车地址%s：读配置时报错', (_form, endpoint) => {
    // 整句相等：报错不带地址
    expect(() => readConfig({ endpoint })).toThrow(
      new Error(
        '配置项 endpoint 须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码，改正后生效',
      ),
    );
  });

  it('真实 App 激活在注册 trigger 服务前拒绝无效 endpoint', async () => {
    const app = new App({ logger: silentLogger() });
    try {
      await registerHubs(app);
      // 本插件的必需依赖：缺了停在 pending，走不到读配置
      app.bind({ provide }).provide.use(messageArchive, { archiveIncoming: async () => undefined } as never);
      await registerNetwork(app);
      await app.plugins.register(layaPlugin, { endpoint: { host: 'bad' }, sidecarDir: '/tmp/fake-sidecar' });
      await pluginsSettled(app);
      expect(app.plugins.getPlugin(layaPlugin.name)?.state).toBe('error');
      expect(app.bind({ services }).services.use.get(trigger)).toBeUndefined();
    } finally {
      await app.stop();
    }
  });
});
