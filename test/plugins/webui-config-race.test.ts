import { appendFileSync, readFileSync } from 'node:fs';
import { hostConfig } from '@aalis/api-host-config';
import { expect, it } from 'vitest';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { hostedApp, tempConfig } from '../fixtures/app.js';
import { captureRoutes } from '../fixtures/webui-routes.js';

it('同一核心键的两次并发保存都被外部修改挡下，文档恢复到两次提交前', async ({ onTestFinished }) => {
  const yaml = 'logLevel: info\nplugins: {}\n';
  const file = tempConfig(yaml);
  onTestFinished(file.cleanup);
  const { app, store } = hostedApp(file.config, { provider: file.provider });
  onTestFinished(() => app.stop());
  const { expressApp, invoke } = captureRoutes();
  registerPluginRoutes(expressApp, app.bind({ hostConfig }) as never);
  const external = '# 外部改动\n';
  appendFileSync(file.path, external);
  const put = (logLevel: string) => invoke('PUT /api/config', { body: { logLevel } });
  const answers = await Promise.all([put('warn'), put('debug')]);
  expect(answers.map(r => r.status)).toEqual([409, 409]);
  expect(store.get('logLevel')).toBe('info');
  expect(readFileSync(file.path, 'utf8')).toBe(yaml + external);
});
