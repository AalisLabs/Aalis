import { expect, it } from 'vitest';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// file_list 翻页：一页不超过单条结果的上限（resultMaxTokens，超过的尾部会截掉），放不下时少给几条，下一页从给到的那一条之后接着
// （next_offset），一直翻到底每一项都给过、各一次
// ════════════════════════════════════════════════════════════

const DIR = '/zz/文档/项目资料/二〇二六年度/会议记录';
const NAMES = Array.from({ length: 230 }, (_, i) => `二〇二六年第${i + 1}次例会纪要（最终版）.docx`);

/** 列 DIR 一次；maxTokens 不给时不限 */
async function list(args: Record<string, unknown>, maxTokens?: number) {
  const tools = new Map<string, Pick<RegisteredTool, 'handler'>>();
  registerFileTools(stubBoundTools({ onRegister: t => void tools.set(t.definition.function.name, t) }), {
    maxReadSize: 1,
    maxSearchBytes: 1,
    maxWriteSize: 1,
    ...localDeps('/zz', {
      stat: async () => ({ path: DIR }) as never,
      list: async () =>
        NAMES.map(name => ({ name, path: `${DIR}/${name}`, isDirectory: false, size: 1, mtime: new Date(0) }) as never),
    }),
  });
  const text = String(
    await tools
      .get('file_list')
      ?.handler({ path: DIR, ...args }, toolContext({ sessionId: 's', resultMaxTokens: maxTokens })),
  );
  return { page: JSON.parse(text), tokens: estimateTextTokens(text) };
}

it.each([
  ['32K 的窗口、缺省条数', 4_800, {}],
  ['128K 的窗口、一页要 200 条', 19_200, { limit: 200 }],
])('%s：每页都放得下，照 next_offset 翻到底每一项各给一次', async (_, maxTokens, args) => {
  const seen: string[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const { page, tokens }: Awaited<ReturnType<typeof list>> = await list({ ...args, offset }, maxTokens);
    expect(tokens).toBeLessThanOrEqual(maxTokens);
    expect(page.returned).toBe(page.entries.length);
    expect(page.has_more).toBe(page.next_offset !== undefined);
    seen.push(...page.entries.map((entry: { name: string }) => entry.name));
    offset = page.next_offset;
  }
  expect(seen).toEqual(NAMES);
});

it('放得下时照要的条数给；一条也放不下时给一条，接着取总能往前走；超出末尾的是空的一页', async () => {
  expect((await list({ limit: 200 })).page).toMatchObject({ returned: 200, has_more: true, next_offset: 200 });
  expect((await list({ offset: 3 }, 10)).page).toMatchObject({ returned: 1, has_more: true, next_offset: 4 });
  const { page } = await list({ offset: 500 }, 4_800);
  expect(page).toMatchObject({ matched: 230, returned: 0, has_more: false, entries: [] });
  expect(page).not.toHaveProperty('next_offset');
});
