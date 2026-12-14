import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hostConfig, isConfigSaveRefused } from '../../packages/api-host-config/src/index.js';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { installConfigHotReload } from '../../packages/core/src/config-sync.js';
import { installHostConfig } from '../../packages/core/src/host-config.js';
import { App, definePlugin } from '../../packages/core/src/index.js';
import { createFsSecretsProvider, createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { atomicWrite, settle, waitFor } from '../helpers/fs-watch.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 主配置有尚未生效的外部修改时，一次同时改密钥与别的字段的提交：主配置拒写，密钥文件也不写，两份文件都保持提交前的样子；
// 外部修改热重载进来、文档按文件换下时，这次没写成的密钥作废，运行态与之后的保存都以两个文件为准。
// ════════════════════════════════════════════════════════════

const dirs: string[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('主配置拒写：secrets.yaml 逐字节不变；热重载之后运行态是文件上的文档配旧密钥，再保存 secrets.yaml 里仍是旧值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-secrets-refused-'));
  dirs.push(dir);
  const configPath = join(dir, 'aalis.config.yaml');
  const secretsPath = join(dir, 'secrets.yaml');
  const configText =
    'logLevel: error\nplugins:\n  p:\n    apiKey: { $secret: p.apiKey }\n    baseUrl: https://a.example\n';
  const secretsText = 'p.apiKey: sk-test-A-000\n';
  writeFileSync(configPath, configText);
  writeFileSync(secretsPath, secretsText, { mode: 0o600 });
  const { config, provider } = createFsYamlConfigProvider(configPath, silentLogger());
  const secrets = createFsSecretsProvider(secretsPath, silentLogger());
  const store = createConfigStore(config, provider, secrets);
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  installHostConfig(app, store);
  const schema = {
    apiKey: { type: 'string', label: 'Key', secret: true },
    baseUrl: { type: 'string', label: 'Base' },
  } as const;
  const p = definePlugin({ name: 'p', configSchema: schema, apply() {} });
  await app.plugins.register(p, store.resolvePluginConfig('p', schema).config, 'p');
  installConfigHotReload(app, store, { registerConfiguredInstances: async () => {} });
  await settle();
  const running = () => app.plugins.getPlugin('p')?.config as Record<string, unknown> | undefined;

  // 手改主配置的别处，还没热重载时提交一次：换密钥连同换地址
  atomicWrite(configPath, `${configText}# 手改\n`);
  const host = app.bind({ hostConfig }).hostConfig.use;
  const result = await host.applyPluginConfig('p', { apiKey: 'sk-test-B-000', baseUrl: 'https://b.example' });
  expect(isConfigSaveRefused((result as { saveError?: unknown }).saveError)).toBe(true);
  expect(readFileSync(secretsPath, 'utf-8')).toBe(secretsText);

  // 手改热重载进来：文档按文件换下，被拒那次的密钥作废
  expect(await waitFor(() => running()?.baseUrl === 'https://a.example')).toBe(true);
  expect(running()).toEqual({ apiKey: 'sk-test-A-000', baseUrl: 'https://a.example' });
  await host.save();
  expect(readFileSync(configPath, 'utf-8')).toContain('https://a.example');
  expect(readFileSync(secretsPath, 'utf-8')).toBe(secretsText);
});
