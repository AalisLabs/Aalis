import { describe, expect, it, vi } from 'vitest';
import type { PublishedWork, WorksSite } from '../../packages/api-publish/src/index.js';
import type { BoundWebui } from '../../packages/api-webui/src/index.js';
import type { ProviderEntry } from '../../packages/core/src/index.js';
import { registerWorksPage } from '../../packages/plugin-publish-review/src/webui.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';

interface TestPage {
  content: Array<{ id: string; data: (args: object) => Promise<Array<Record<string, string>>>; detail?: unknown }>;
  actions: { unpublish: { handler: (args: { rowKey: string }) => Promise<string> } };
}

function component(page: TestPage, id: string) {
  const found = page.content.find(item => item.id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found;
}

function fixture() {
  let page: TestPage | undefined;
  let current: PublishedWork = {
    name: 'demo',
    url: 'https://example.test/demo',
    version: 'v1',
    updatedAt: '2026-12-07T10:00:00Z',
  };
  const unpublish = vi.fn(async () => ({ entry: 'replaced' as const, remainingUrls: ['https://example.test/old'] }));
  const management = {
    identity: 'account/site',
    list: async () => [current],
    get: async () => current,
    unpublish,
    publish: async () => 'https://example.test/demo',
  };
  const entry = {
    id: 'pages:one',
    label: 'Pages',
    selected: true,
    priority: 0,
    use: { management, urlOf: async () => current.url, deploy: async () => current.url },
  } satisfies ProviderEntry<WorksSite>;
  const webui = {
    definePage: (value: unknown) => {
      page = value as TestPage;
      return { invalidate: vi.fn() };
    },
  } as unknown as BoundWebui;
  registerWorksPage(webui, () => [entry]);
  if (!page) throw new Error('page not registered');
  return {
    page,
    entry,
    management,
    unpublish,
    setCurrent: (value: PublishedWork) => {
      current = value;
    },
  };
}

describe('作品管理页', () => {
  it('列出目的地和作品，并展示版本、时间、网址', async () => {
    const { page } = fixture();
    const destinations = component(page, 'destinations');
    const works = component(page, 'works');
    expect(toSource(await destinations.data({}))).toMatchObject([{ id: 'pages:one', managed: '可管理' }]);
    expect(await works.data({})).toMatchObject([
      { name: 'demo', version: 'v1', url: 'https://example.test/demo', updatedAt: '2026-12-07T10:00:00Z' },
    ]);
    expect(works.detail).toBeDefined();
  });

  it('下线前重新核对目的地身份和版本，结果展示剩余网址', async () => {
    const { page, unpublish, setCurrent, management } = fixture();
    const row = (await component(page, 'works').data({}))[0];
    const answer = await page.actions.unpublish.handler({ rowKey: row.id });
    expect(toSource(answer)).toContain('https://example.test/old');
    expect(unpublish).toHaveBeenCalledWith('demo', 'v1');
    setCurrent({ name: 'demo', url: 'https://example.test/demo', version: 'v2', updatedAt: '2026-12-07T11:00:00Z' });
    await expect(page.actions.unpublish.handler({ rowKey: row.id })).rejects.toThrow(/版本/);
    management.identity = 'another/site';
    await expect(page.actions.unpublish.handler({ rowKey: row.id })).rejects.toThrow(/目的地/);
  });

  it('待清理作品在管理表可见，且可再次下线清理', async () => {
    const { page, setCurrent, unpublish } = fixture();
    setCurrent({ name: 'demo', url: 'https://example.test/demo', version: 'v1', state: 'cleanup-pending' });
    const rows = await component(page, 'works').data({});
    expect(toSource(rows[0])).toMatchObject({ state: '待清理', canUnpublish: true });
    await page.actions.unpublish.handler({ rowKey: rows[0].id });
    expect(unpublish).toHaveBeenCalledWith('demo', 'v1');
  });
});
