import { appendFileSync, readFileSync } from 'node:fs';
import { expect, it, onTestFinished } from 'vitest';
import { hostConfig } from '../../packages/api-host-config/src/index.js';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { hostedApp, tempConfig } from '../fixtures/app.js';
import { captureRoutes } from '../fixtures/webui-routes.js';

const YAML = 'logLevel: info\nplugins: {}\n';

function setup() {
  const file = tempConfig(YAML);
  onTestFinished(file.cleanup);
  const { app, store } = hostedApp(file.config, { provider: file.provider });
  onTestFinished(() => app.stop());
  const { expressApp, invoke } = captureRoutes();
  registerPluginRoutes(expressApp, app.bind({ hostConfig }) as never);
  return { file, store, invoke, put: (logLevel: string) => invoke('PUT /api/config', { body: { logLevel } }) };
}

it('同一核心键的两次并发保存都被外部修改挡下，文档恢复到两次提交前', async () => {
  const { file, store, put } = setup();
  const external = '# 外部改动\n';
  appendFileSync(file.path, external);
  const answers = await Promise.all([put('warn'), put('debug')]);
  expect(answers.map(r => r.status)).toEqual([409, 409]);
  expect(store.get('logLevel')).toBe('info');
  expect(readFileSync(file.path, 'utf8')).toBe(YAML + external);
});

it.each([
  ['存下了', 200, 'warn'],
  ['被外部修改挡下', 409, 'info'],
])('保存途中读宿主配置，等它落定再答：%s', async (outcome, status, logLevel) => {
  const { file, invoke, put } = setup();
  if (outcome === '被外部修改挡下') appendFileSync(file.path, '# 外部改动\n');
  const saving = put('warn');
  await Promise.resolve();
  const read = await invoke('GET /api/config', { headers: {} });
  expect((await saving).status).toBe(status);
  expect(read.body).toMatchObject({ config: { logLevel } });
});
