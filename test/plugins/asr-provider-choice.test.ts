import { afterEach, describe, expect, it } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import asrWhisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 两个 asr 插件的插件配置里没有优先级：登记时的优先级是插件里的常量（只作插件作者内部排序：本地的 whisper.cpp 在云端接口
// 之前），配置里留着旧的 priority 也不起作用。process 与 storage 是替身，只为让 whisper.cpp 激活。云端接口在 baseUrl 后面拼
// 路径，baseUrl 声明 format: 'base-url'：不是 http 或 https 的完整地址、带查询串或片段、带用户名或密码的，读配置时就报错
// ════════════════════════════════════════════════════════════

const OPENAI = '@aalis/plugin-asr-openai';
const WHISPER = '@aalis/plugin-asr-whisper-cpp';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 登记这几个插件，返回 asr 服务的提供者按解析先后的实例 id，与它们各自写的模型 */
async function boot(plugins: Array<[typeof asrOpenai | typeof asrWhisper, Record<string, unknown>]>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const host = app.bind({ provide, services, asr });
  host.provide.use(processService, {} as never);
  host.provide.use(storage, {} as never);
  await registerNetwork(app);
  for (const [definition, config] of plugins) await app.plugins.register(definition, config);
  for (const [{ name }] of plugins) expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  return {
    ids: host.services.use.inspect(asr).map(entry => entry.contextId),
    models: host.asr.list().map(entry => entry.use.model),
  };
}

describe('asr 提供者的优先级', () => {
  it('登记用插件里的常量：whisper.cpp 在云端接口之前，云端接口配置里留着旧的 priority 也不起作用', async () => {
    const { ids } = await boot([
      [asrOpenai, { apiKey: '<密钥>', priority: 999 }],
      [asrWhisper, { modelPath: '/models/ggml.bin' }],
    ]);
    expect(ids).toEqual([WHISPER, OPENAI]);
  });
});

it('登记的服务写明转写用的模型：云端接口写模型名，whisper.cpp 写模型文件', async () => {
  const { models } = await boot([
    [asrOpenai, { apiKey: '<密钥>', model: 'whisper-large' }],
    [asrWhisper, { modelPath: '/models/ggml.bin' }],
  ]);
  expect(models).toEqual(['/models/ggml.bin', 'whisper-large']);
});

describe('asr-openai 的 baseUrl', () => {
  // 按原文判：末尾单个问号与片段解析后查询串为空，拼出来的地址照样是坏的
  it.each([
    ['不是 http 或 https', 'ftp://example.test/v1'],
    ['带查询串', 'https://example.test/v1?key=zz-placeholder-secret'],
    ['末尾单个问号', 'https://example.test/v1?'],
    ['带片段', 'https://example.test/v1#frag'],
    ['带用户名或密码', 'https://user:pass@example.test/v1'],
  ])('%s：读配置时报错，不注册服务', async (_form, baseUrl) => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const host = app.bind({ provide, services });
    host.provide.use(processService, {} as never);
    host.provide.use(storage, {} as never);
    await registerNetwork(app);
    await app.plugins.register(asrOpenai, { apiKey: '<密钥>', baseUrl });
    await pluginsSettled(app);

    const instance = app.plugins.getPlugin(OPENAI);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure)).toBe(
      '配置项 baseUrl 须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码，改正后生效',
    );
    expect(host.services.use.inspect(asr)).toEqual([]);
  });
});
