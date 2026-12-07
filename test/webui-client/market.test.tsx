// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import { type Harness, installDialog, renderApp, restCalls } from './harness.js';

let app: Harness | undefined;
let restoreDialog: () => void;
beforeEach(() => {
  restoreDialog = installDialog();
  FakeWebSocket.install();
  stubPlatform('MacIntel');
  stubViewport(1440);
});
afterEach(() => {
  app?.close();
  app = undefined;
  restoreDialog();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const pkg = (name: string) => ({
  name,
  version: '1.0.0',
  description: '',
  installed: false,
  updatable: false,
  official: true,
  category: 'plugin',
  provides: [],
});
it('市场按服务端页翻页，并在刷新时重新请求当前页', async () => {
  const first = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  const second = '/api/marketplace?q=&channel=stable&page=2&kind=plugin&status=all';
  const refreshed = `${second}&fresh=1`;
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('first')], total: 11, page: 1, pageSize: 10 },
      [second]: { packages: [pkg('second')], total: 11, page: 2, pageSize: 10 },
      [refreshed]: { packages: [pkg('second')], total: 11, page: 2, pageSize: 10 },
      '/api/system-components': { components: [] },
      '/api/marketplace/versions?name=first': {
        versions: [
          { version: '1.1.0-beta.10', channel: 'beta', upgradable: true },
          { version: '1.0.0', channel: 'stable', upgradable: true },
        ],
      },
    },
  );
  expect(await screen.findByText('first')).toBeTruthy();
  expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
  expect((screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '版本详情' }));
  expect(await screen.findByRole('dialog', { name: '选择「first」的版本' })).toBeTruthy();
  expect(restCalls().some(call => call.path === '/api/marketplace/versions?name=first')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(await screen.findByText('second')).toBeTruthy();
  expect(screen.getByText('第 2 / 2 页')).toBeTruthy();
  expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true);
  expect(restCalls().some(call => call.path === second)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await vi.waitFor(() => expect(restCalls().some(call => call.path === refreshed)).toBe(true));
});
