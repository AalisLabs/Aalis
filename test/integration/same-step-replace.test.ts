import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ExecutionGuard } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type PublishedWork, type SiteFile, worksSite } from '../../packages/api-publish/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { definePlugin, provide } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import publishReviewPlugin from '../../packages/plugin-publish-review/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里先删掉、再按同名建（或先改文件、再发出去），前一次还在等 owner 批的时候，后一次也等：留下的与一步一次一样，不会先报
// 重名、等旧的删掉之后什么都没了，也不会把改之前的内容发出去。真的 agent、工具服务、触及与本地存储；模型与作品站是替身，守卫一律
// 放行，前一次的晚一会儿。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
beforeEach(() => {
  dirs = reachDirs();
});
afterEach(() => removeDirs(dirs));

const late =
  (tool: string): ExecutionGuard =>
  async ({ name }) => {
    if (name === tool) await new Promise(resolve => setTimeout(resolve, 200));
    return { ok: true };
  };

/** 内存里的作品站：版本从 1 数，works 是现在在线的作品与它的 index.html */
function memorySite() {
  const works = new Map<string, PublishedWork & { page: string }>();
  let version = 0;
  const urlOf = async (name: string) => `https://${name}.example.com`;
  const plugin = definePlugin({
    name: '@aalis/test-fixture-memory-site',
    uses: { provide },
    apply: ({ provide }) =>
      void provide.use(worksSite, {
        urlOf,
        management: {
          identity: 'zz-site',
          list: async () => [...works.values()],
          get: async name => works.get(name),
          async publish(name: string, files: readonly SiteFile[], expected: string | null) {
            if ((works.get(name)?.version ?? null) !== expected) throw new Error('版本不对');
            const page = Buffer.from(files.find(file => file.path === 'index.html')!.bytes).toString();
            const work = { name, url: await urlOf(name), version: `${++version}`, page };
            works.set(name, work);
            return work;
          },
          async unpublish(name: string, expected: string) {
            if (works.get(name)?.version !== expected) throw new Error('版本不对');
            works.delete(name);
          },
        },
      }),
  });
  return { works, plugin };
}

const page = (text: string) => ['file_write', { path: 'index.html', content: text }] as const;
const prepare = ['site_prepare', { path: '.', name: 'zz-work' }] as const;
/** 发前面备好的最后一份稿子 */
const publish = [
  'site_publish',
  (done: readonly Record<string, unknown>[]) => ({
    name: 'zz-work',
    draft: done.findLast(({ draft }) => draft)?.draft,
  }),
] as const;
const unpublish = ['site_unpublish', { name: 'zz-work' }] as const;

it('下线作品再按同名备稿、发布：在线的是新发的那一件', async () => {
  const { works, plugin } = memorySite();
  const { results } = await playSteps(
    dirs,
    [[page('旧的')], [prepare], [publish], [page('新的')], [unpublish, prepare], [publish]],
    { plugins: [plugin, publishReviewPlugin, toolSystemPlugin], guard: late('site_unpublish') },
  );
  expect(errorsIn(results)).toEqual([]);
  expect([...works.values()]).toMatchObject([{ version: '2', page: '新的' }]);
});

it.each([
  ['新建', [], '1'],
  ['更新', [[prepare], [publish]], '2'],
] as const)('改了网页再备稿，%s：发出去的是改过的', async (_, before, version) => {
  const { works, plugin } = memorySite();
  const { results } = await playSteps(dirs, [...before, [page('改过的'), prepare], [publish]], {
    plugins: [plugin, publishReviewPlugin, toolSystemPlugin],
    seed: work => writeFileSync(join(work, 'index.html'), '改之前的'),
    guard: late('file_write'),
  });
  expect(errorsIn(results)).toEqual([]);
  expect(works.get('zz-work')).toMatchObject({ version, page: '改过的' });
});

it.each([
  ['新建', []],
  ['更新', [[prepare], [publish]]],
] as const)('发出去（%s）再下线：在线的没有了', async (_, before) => {
  const { works, plugin } = memorySite();
  const { results } = await playSteps(dirs, [...before, [prepare], [publish, unpublish]], {
    plugins: [plugin, publishReviewPlugin],
    seed: work => writeFileSync(join(work, 'index.html'), '页面'),
    guard: late('site_publish'),
  });
  expect(errorsIn(results)).toEqual([]);
  expect([...works.values()]).toEqual([]);
});

it('改了文件再发到会话里：发出去的是改过的', async () => {
  const sent: string[] = [];
  /** 平台：收下附件，记下送到的内容 */
  const platform = definePlugin({
    name: '@aalis/test-fixture-receiving-platform',
    uses: { events, storage },
    apply: ({ events, storage }) =>
      void events.use.on('outbound:message', message => {
        for (const { data } of message.attachments ?? [])
          message.delivery = storage.use.readFile(data, 'utf-8').then(text => {
            sent.push(String(text));
            return { ok: true };
          });
      }),
  });
  const { results } = await playSteps(
    dirs,
    [
      [
        ['file_write', { path: 'a.txt', content: '改过的' }],
        ['send_attachment', { kind: 'file', path: 'a.txt' }],
      ],
    ],
    {
      plugins: [platform, imageSenderPlugin, toolSystemPlugin],
      seed: work => writeFileSync(join(work, 'a.txt'), '改之前的'),
      guard: late('file_write'),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(sent).toEqual(['改过的']);
});

it('删掉子代理再按同名派：新的那个派出去了', async () => {
  const create = ['subagent_create', { task: '<子代理的活>', name: 'zz-child' }] as const;
  const { results } = await playSteps(
    dirs,
    [[create], [['subagent_delete', results => ({ id: results[0].id })], create], [['session_list', {}]]],
    {
      plugins: [gatewayPlugin, cronEnginePlugin, subagentPlugin],
      guard: late('subagent_delete'),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  const { id } = results.at(-2)!;
  expect(id).not.toBe(results[0].id);
  expect(results.at(-1)).toMatchObject({ sessions: [{ self: true }, { id, name: 'zz-child', kind: 'subagent' }] });
});
