import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import type { SchemaField } from '../../packages/schema-config/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionTableManager } from '../fixtures/session-table.js';

// ════════════════════════════════════════════════════════════
// plugin-media 的「音频识别 → 识别后端」下拉：「自动」之后是统一池里的音频处理器（asr 服务的各提供者，与有音频能力的模型），
// 经贡献点 webui:options 交，打开下拉时现算。模型的能力会就地改（模型插件重新发现、换了账号），条目不增减时下拉也要跟上。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const notFound = (uri: string) => Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
/** data 根的存储替身：什么文件都不存在 */
const STORAGE = {
  async readFile(uri: string) {
    throw notFound(uri);
  },
  async list(uri: string) {
    throw notFound(uri);
  },
  async writeFile() {},
  async delete(uri: string) {
    throw notFound(uri);
  },
};

/** 下拉此刻的可选值：静态的在前，接着是字段指的可选项来源此刻交的 */
async function preferOptions(app: App): Promise<unknown[]> {
  const { prefer } = (mediaPlugin.configSchema?.audio as { fields: { prefer: SchemaField } }).fields;
  const sources = app.bind({ contributions }).contributions.use.collect('webui:options');
  const source = sources.find(({ spec }) => spec.id === prefer.dynamicOptions);
  return [...(prefer.options ?? []), ...((await source?.spec.list()) ?? [])].map(option => option.value);
}

describe('音频识别后端的可选项', () => {
  it('随 asr 与有音频能力的模型上线、下线，随模型的能力就地改', async () => {
    const home = mkdtempSync(join(tmpdir(), 'zz-media-prefer-'));
    homes.push(home);
    const { app } = hostedApp();
    apps.push(app);
    provideHostPaths(app, home);
    await registerHubs(app);
    const host = app.bind({ provide });
    host.provide.use(processService, {} as never);
    host.provide.use(sessionManager, sessionTableManager([]));
    host.provide.use(storage, STORAGE as never);
    await registerNetwork(app);
    await app.plugins.register(mediaPlugin, {});
    expect(app.plugins.getPlugin(mediaPlugin.name)?.state).toBe('active');
    expect(await preferOptions(app), '激活时池是空的，只有「自动」').toEqual(['']);

    const offAsr = host.provide.use(
      asr,
      { model: 'm', transcribe: async () => ({ text: '' }) },
      { entryId: 'whisper' },
    );
    expect(await preferOptions(app)).toEqual(['', 'asr:whisper']);

    const model = { id: 'listener', capabilities: ['chat'], chat: async () => ({ content: '' }) };
    const offLlm = host.provide.use(llm, model as unknown as LLMModel, { entryId: 'zz/listener' });
    expect(await preferOptions(app)).toEqual(['', 'asr:whisper']);
    model.capabilities = ['chat', 'audio'];
    expect(await preferOptions(app)).toEqual(['', 'llm:zz/listener#audio', 'asr:whisper']);

    offAsr();
    expect(await preferOptions(app)).toEqual(['', 'llm:zz/listener#audio']);

    offLlm();
    expect(await preferOptions(app)).toEqual(['']);
  });
});
