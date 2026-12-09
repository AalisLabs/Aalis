import { afterEach, describe, expect, it } from 'vitest';
import { type CheckResult, type DoctorService, doctor } from '../../packages/api-doctor/src/index.js';
import { hostConfig } from '../../packages/api-host-config/src/index.js';
import { App, definePlugin, services } from '../../packages/core/src/index.js';
import doctorPlugin from '../../packages/plugin-doctor/src/index.js';
import type { ConfigSchema } from '../../packages/schema-config/src/index.js';
import { type Localized, resolveText, type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 诊断「配置引用的密钥不在密钥存储里」：不走 parseConfig 的插件拿到引用对象不会激活失败，只看日志的话没人发现。
// 悬空的引用由宿主配置服务给出（danglingSecrets），每个这样的实例报一条错误，点名字段与键；都解析得到（或宿主配置服务
// 不在）时一条通过。宿主配置经 runtime 的 installHostConfig 提供。
// ════════════════════════════════════════════════════════════

const SCHEMA = { apiKey: { type: 'string', label: 'Key', secret: true } } satisfies ConfigSchema;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function checksOf(app: App): Promise<CheckResult[]> {
  apps.push(app);
  provideEvents(app);
  await app.plugins.register(doctorPlugin, {});
  await pluginsSettled(app);
  const report = await (app.bind({ services }).services.use.get(doctor) as DoctorService).runChecks();
  return report.checks.filter(c => c.id.startsWith('config.secrets'));
}

describe('诊断：配置引用的密钥不在密钥存储里', () => {
  it('每个有悬空引用的实例报一条错误，点名字段与键，说明按读者语言显示；引用都解析得到的实例不报', async () => {
    const { app, store } = hostedApp(
      { plugins: { p: { apiKey: { $secret: 'missing-key' } }, q: { apiKey: { $secret: 'k' } } } },
      { secrets: { values: { k: 'v' } } },
    );
    // 不走 parseConfig：拿到引用对象照常激活
    for (const name of ['p', 'q'])
      await registerFromDoc(app, store, definePlugin({ name, configSchema: SCHEMA, apply() {} }));

    const checks = await checksOf(app);
    expect(toSource(checks) as Localized<CheckResult>[]).toEqual([
      {
        id: 'config.secrets.p',
        category: 'config',
        level: 'error',
        message:
          'p 引用的密钥不在密钥存储里：apiKey（键 missing-key）；用 parseConfig 读配置的插件会激活失败，在 WebUI 重新填写或在密钥存储里补上这些键',
      },
    ]);
    expect(resolveText(checks[0]!.message as TextRef, ['en'])).toBe(
      'p references secrets missing from the secret store: apiKey (key missing-key); plugins that read their config with parseConfig fail to activate. Enter the values again in the WebUI, or add these keys to the secret store',
    );
  });

  it('引用补上之后改报一条通过', async () => {
    const { app, store } = hostedApp(
      { plugins: { p: { apiKey: { $secret: 'missing-key' } } } },
      {
        secrets: { values: {} },
      },
    );
    await registerFromDoc(app, store, definePlugin({ name: 'p', configSchema: SCHEMA, apply() {} }));
    await app.bind({ hostConfig }).hostConfig.use.applyPluginConfig('p', { apiKey: 'fixed-PLACEHOLDER' });

    expect(toSource(await checksOf(app))).toMatchObject([
      { id: 'config.secrets', category: 'config', level: 'ok', message: '配置引用的密钥都在密钥存储里' },
    ]);
  });

  it('宿主配置服务不在时报一条通过', async () => {
    expect(await checksOf(new App({ logger: silentLogger() }))).toMatchObject([{ id: 'config.secrets', level: 'ok' }]);
  });
});
