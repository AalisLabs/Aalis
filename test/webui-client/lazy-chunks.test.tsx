// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Markdown } from '../../packages/plugin-webui-client/src/markdown/Markdown.js';
import { type Harness, main, renderApp, setupDesktop, setupDialogs } from './harness.js';
import { data, dataPath, JOBS, layoutStore, refOf } from './pages.js';

// ════════════════════════════════════════════════════════════
// 用到时才加载的块（页面图标的对照表、Mermaid）取不到时（网络断了一下，或换了前端之后旧的块已不在）：页面图标换成占位，
// 界面其余部分照常；Mermaid 这一次写明没画出来，下一张图重新加载。块加载成功之后整页不再加载，只有每个文件里的第一次加载
// 能让它失败，所以这几条单放一个文件
// ════════════════════════════════════════════════════════════

vi.mock('../../packages/plugin-webui-client/src/pages/IconByName', () => {
  throw new TypeError('Failed to fetch dynamically imported module: /assets/IconByName-old.js');
});

const mermaid = vi.hoisted(() => ({
  /** 还要失败几次 */
  failures: 0,
  api: {
    initialize: () => {},
    parse: async () => true,
    render: async () => ({ svg: '<svg data-testid="chart"><text>图</text></svg>' }),
  },
}));
vi.mock('../../packages/plugin-webui-client/node_modules/mermaid', () => {
  if (mermaid.failures > 0) {
    mermaid.failures -= 1;
    throw new TypeError('Failed to fetch dynamically imported module: /assets/mermaid-old.js');
  }
  return { default: mermaid.api };
});

let app: Harness | undefined;

setupDialogs();

beforeEach(setupDesktop);

afterEach(() => {
  app?.close();
  app = undefined;
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('页面图标的对照表取不到', () => {
  /** 等图标那一块的加载落定，界面按落定的结果重画 */
  const settled = async () => {
    await vi.dynamicImportSettled();
    await act(async () => {});
  };

  it('页面区照常列出页面，外壳照常', async () => {
    app = await renderApp(
      '/pages',
      {},
      {
        '/api/pages': { pages: [JOBS] },
        '/api/layout': layoutStore().route,
        [dataPath(JOBS, 'summary')]: data([]),
        [dataPath(JOBS, 'list')]: data([]),
      },
    );
    await main().findByRole('link', { name: /计划/ });
    await settled();
    const [row] = main().getAllByRole('listitem');
    expect(row.querySelector('svg.lucide')).toBeTruthy();
    expect(within(row).getByRole('link', { name: /计划/ })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: '图标栏' })).toBeTruthy();
  });

  it('图标栏里有固定的页面时，首页照常', async () => {
    app = await renderApp(
      '/',
      {},
      {
        '/api/pages': { pages: [JOBS] },
        '/api/layout': layoutStore({ pinned: [refOf(JOBS)] }).route,
      },
    );
    const rail = () => within(screen.getByRole('navigation', { name: '图标栏' }));
    await rail().findByRole('link', { name: '计划（night）' });
    await settled();
    expect(rail().getByRole('link', { name: '计划（night）' }).querySelector('svg.lucide')).toBeTruthy();
    expect(screen.getByRole('main')).toBeTruthy();
  });
});

it('Mermaid 那一块第一次没取到：这张图写明没画出来，下一张图重新加载、照常画出', async () => {
  mermaid.failures = 1;
  render(<Markdown text={'```mermaid\ngraph TD; A-->B\n```'} />);
  await vi.waitFor(() => expect(document.querySelector('.markdown-mermaid-error')).toBeTruthy());
  cleanup();

  render(<Markdown text={'```mermaid\ngraph TD; C-->D\n```'} />);
  expect(await screen.findByTestId('chart')).toBeTruthy();
});
