// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import { type Harness, installDialog, renderApp } from './harness.js';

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
it('stable view cannot install a package with only preview releases', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all': {
        packages: [
          {
            name: 'zz-preview',
            version: '',
            description: '',
            installed: false,
            updatable: false,
            official: false,
            category: 'plugin',
            provides: [],
          },
        ],
        total: 1,
        page: 1,
        pageSize: 10,
      },
      '/api/system-components': { components: [] },
    },
  );
  expect(await screen.findByText('zz-preview')).toBeTruthy();
  expect((screen.getByRole('button', { name: '安装' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('button', { name: '版本详情' })).toBeTruthy();
});
