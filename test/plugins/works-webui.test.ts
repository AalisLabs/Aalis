import { describe, expect, it, vi } from 'vitest';
import type { PublishedWork, WorksSite } from '../../packages/api-publish/src/index.js';
import type { BoundWebui } from '../../packages/api-webui/src/index.js';
import type { ProviderEntry } from '../../packages/core/src/index.js';
import { t as cloudflare } from '../../packages/plugin-publish-cloudflare/src/texts.js';
import { registerWorksPage } from '../../packages/plugin-publish-review/src/webui.js';
import { resolveText, TextError, type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { refused } from '../helpers/refused.js';

interface TestPage {
  content: Array<{
    id: string;
    data: (args: object) => Promise<Array<Record<string, string>>>;
    detail?: Array<{ data(args: { rowKey: string }): Promise<unknown> }>;
    columns?: { key: string }[];
  }>;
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
  const unpublish = vi.fn(async () => {});
  const takeDown = vi.fn((_identity: string, _name: string, work: () => Promise<void>) => work());
  const list = vi.fn(async () => [current]);
  // 不按名字过滤：问什么名字都交回这件作品
  const get = vi.fn(async (_name: string) => current);
  const management = {
    identity: 'account/site',
    list,
    get,
    unpublish,
    publish: async () => ({ url: 'https://example.test/demo', version: 'v1' }),
  };
  const entry = {
    id: 'pages:one',
    label: 'Pages',
    selected: true,
    priority: 0,
    use: { management, urlOf: async () => current.url },
  } satisfies ProviderEntry<WorksSite>;
  const webui = {
    definePage: (value: unknown) => {
      page = value as TestPage;
      return { invalidate: vi.fn() };
    },
  } as unknown as BoundWebui;
  registerWorksPage(
    webui,
    () => [entry],
    () => [],
    takeDown,
    // 待发布的稿子见 works-drafts.test.ts
    {} as never,
    undefined as never,
    undefined as never,
  );
  if (!page) throw new Error('page not registered');
  return {
    page,
    entry,
    management,
    unpublish,
    takeDown,
    list,
    get,
    setCurrent: (value: PublishedWork) => {
      current = value;
    },
  };
}

describe('作品管理页', () => {
  it('列出目的地和作品，作品写目的地的名称，并展示版本、时间、网址', async () => {
    const { page } = fixture();
    const destinations = component(page, 'destinations');
    const works = component(page, 'works');
    expect(destinations.columns?.map(column => column.key)).toEqual(['label', 'id', 'selected']);
    expect(toSource(await destinations.data({}))).toEqual([{ id: 'pages:one', label: 'Pages', selected: '已选中' }]);
    expect(await works.data({})).toMatchObject([
      {
        name: 'demo',
        destination: 'Pages',
        version: 'v1',
        url: 'https://example.test/demo',
        updatedAt: '2026-12-07T10:00:00Z',
      },
    ]);
    expect(works.detail).toBeDefined();
  });

  it('下线前重新核对目的地身份和版本，结果写明网址不再提供，下线交给 takeDown 排队', async () => {
    const { page, unpublish, takeDown, setCurrent, management } = fixture();
    const row = (await component(page, 'works').data({}))[0];
    const answer = await page.actions.unpublish.handler({ rowKey: row.id });
    expect(toSource(answer)).toBe('demo 已下线，https://example.test/demo 不再提供');
    expect(unpublish).toHaveBeenCalledWith('demo', 'v1');
    setCurrent({ name: 'demo', url: 'https://example.test/demo', version: 'v2', updatedAt: '2026-12-07T11:00:00Z' });
    await refused(() => page.actions.unpublish.handler({ rowKey: row.id }), /版本/);
    management.identity = 'another/site';
    await refused(() => page.actions.unpublish.handler({ rowKey: row.id }), /目的地/);
    expect(takeDown.mock.calls).toEqual([['account/site', 'demo', expect.any(Function)]]);
  });

  it('下线查询版本期间目的地身份变化，两个站点都不下线', async () => {
    const { page, unpublish, management } = fixture();
    const row = (await component(page, 'works').data({}))[0];
    const pending = page.actions.unpublish.handler({ rowKey: row.id });
    management.identity = 'another/site';
    await refused(() => pending, '目的地');
    expect(unpublish).not.toHaveBeenCalled();
  });

  it('行键里的作品名不合作品名的写法时按选择失效回拒，不查也不下线', async () => {
    const { page, get, unpublish } = fixture();
    await refused(() => page.actions.unpublish.handler({ rowKey: '{' }), '作品选择已失效');
    for (const name of ['a/b', '..', 'Demo', 'a'.repeat(29), '']) {
      const rowKey = JSON.stringify({ destination: 'pages:one', identity: 'account/site', name, version: 'v1' });
      await refused(() => page.actions.unpublish.handler({ rowKey }), '作品选择已失效');
    }
    expect(get).not.toHaveBeenCalled();
    expect(unpublish).not.toHaveBeenCalled();
  });

  it('没有作品时列表为空，同一目的地的多件作品都显示目的地名称', async () => {
    const { page, entry, list, get } = fixture();
    entry.label = '作品站';
    const work = await get('demo');
    list.mockResolvedValueOnce([]).mockResolvedValueOnce([work, { ...work, name: 'other' }]);
    const works = component(page, 'works');
    expect(await works.data({})).toEqual([]);
    expect((await works.data({})).map(row => row.destination)).toEqual(['作品站', '作品站']);
  });

  it('点开的作品已经不在了：报已不存在', async () => {
    const { page, get } = fixture();
    const works = component(page, 'works');
    const [{ id: rowKey }] = await works.data({});
    get.mockResolvedValueOnce(undefined as never);
    await refused(() => works.detail?.[0].data({ rowKey }), '作品已不存在，请刷新页面');
  });

  it('目的地读取失败时那一行写出原因，原因与这一行同一种语言', async () => {
    const { page, list } = fixture();
    list.mockRejectedValueOnce(
      new TextError(
        cloudflare('callFailed', {
          step: cloudflare('stepList'),
          status: 400,
          reason: '8000024 Invalid list options',
        }),
      ),
    );
    const rows = await component(page, 'works').data({});
    expect(resolveText(rows[0].name as unknown as TextRef, ['en'])).toBe(
      'Read failed: Cloudflare could not list the deployments (HTTP 400): 8000024 Invalid list options',
    );
    expect(toSource(rows)).toEqual([
      expect.objectContaining({
        destination: 'Pages',
        name: '读取失败：Cloudflare 列部署失败（HTTP 400）：8000024 Invalid list options',
        canUnpublish: false,
      }),
    ]);
  });
});
