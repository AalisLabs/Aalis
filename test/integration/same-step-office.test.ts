import { readFileSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { processService } from '../../packages/api-process/src/index.js';
import { definePlugin, provide } from '../../packages/core/src/index.js';
import officePlugin from '../../packages/plugin-office/src/index.js';
import { type Call, errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { png, textPdf } from '../fixtures/file-heads.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';
import { readZipEntries } from '../fixtures/zip-entries.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里往办公文档里加几样内容、接着保存，存下来的与一步一次一样：内容都在，次序是叫的先后。真的 agent、工具服务、权限、触及
// 与本地存储，真的磁盘；模型是替身。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});
afterEach(() => {
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** 建一份文档，下一步里一起叫 edits 与保存；交回各次的结果与存下来的文件 */
async function edited(kind: string, file: string, edits: readonly Call[]) {
  const inDoc = ([name, args]: Call): Call => [`${kind}_${name}`, ([{ docId }]) => ({ docId, ...args })];
  const { results, work } = await playSteps(
    dirs,
    [[[`${kind}_create`, { filename: file }]], [...edits, ['save', {}] as const].map(inDoc)],
    { plugins: [officePlugin], seed: work => writeFileSync(join(work, 'a.png'), png()) },
  );
  expect(errorsIn(results)).toEqual([]);
  return { results, saved: readFileSync(join(work, file)) };
}

/** 各段文字在 xml 里的先后；没有的排在最前 */
const order = (xml: string, parts: Record<string, string>) =>
  Object.entries(parts)
    .map(([name, text]) => [xml.indexOf(text), name] as const)
    .sort(([a], [b]) => a - b)
    .map(([at, name]) => (at < 0 ? `没有${name}` : name));

it('Word：标题、图片、段落', async () => {
  const { saved } = await edited('doc', 'a.docx', [
    ['add_heading', { text: '标题一' }],
    ['add_image', { source: 'a.png' }],
    ['add_paragraph', { text: '第一段' }],
  ]);
  const [xml] = readZipEntries(saved, /word\/document\.xml$/);
  expect(order(xml, { 标题: '标题一', 图片: '<w:drawing>', 段落: '第一段' })).toEqual(['标题', '图片', '段落']);
});

it('Excel：两块单元格，后一块盖掉前一块的一格', async () => {
  const { saved } = await edited('excel', 'a.xlsx', [
    ['set_cells', { data: [['甲', '乙']] }],
    ['set_cells', { startCol: 2, data: [['丙']] }],
  ]);
  const [strings] = readZipEntries(saved, /sharedStrings\.xml$/);
  expect([...strings.matchAll(/<t>(.*?)<\/t>/g)].map(match => match[1])).toEqual(['甲', '丙']);
});

it('PowerPoint：加一页，再往这一页放图片与文字', async () => {
  const { saved } = await edited('ppt', 'a.pptx', [
    ['add_slide', {}],
    ['add_image', { source: 'a.png' }],
    ['add_text', { text: '说明', x: 1, y: 1, w: 3, h: 1 }],
  ]);
  const slides = readZipEntries(saved, /slides\/slide\d+\.xml$/);
  expect(slides).toHaveLength(1);
  expect(order(slides[0], { 图片: '<p:pic>', 文字: '说明' })).toEqual(['图片', '文字']);
});

it('PowerPoint：存下之后接着放图片，报文档已经不在', async () => {
  const { results } = await playSteps(
    dirs,
    [
      [['ppt_create', { filename: 'a.pptx' }]],
      [
        ['ppt_save', ([{ docId }]) => ({ docId })],
        ['ppt_add_image', ([{ docId }]) => ({ docId, source: 'a.png' })],
      ],
    ],
    { plugins: [officePlugin], seed: work => writeFileSync(join(work, 'a.png'), png()) },
  );
  expect(errorsIn(results)).toEqual([expect.stringContaining('文档不存在或已过期')]);
});

it('PDF：文字、新的一页、文字', async () => {
  const { results } = await edited('pdf', 'a.pdf', [
    ['add_text', { text: 'one' }],
    ['add_page', {}],
    ['add_text', { text: 'two' }],
  ]);
  expect(results.at(-1)).toMatchObject({ pages: 2 });
});

it('存下之后接着转 PDF：转的是刚存下的那份，不是原来就在的旧文件', async () => {
  // 转换命令的替身：产物里写着输入文件开头的两个字符
  const spawn = (_cmd: string, args: readonly string[]) => {
    const input = args.at(-1) as string;
    const head = readFileSync(input, 'latin1').slice(0, 2);
    writeFileSync(join(args[args.indexOf('--outdir') + 1], `${parse(input).name}.pdf`), textPdf([head]));
    return { wait: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }) };
  };
  const converter = definePlugin({
    name: 'zz-converter',
    uses: { provide },
    apply: ({ provide }) => void provide.use(processService, { spawn } as never),
  });
  const { results, work } = await playSteps(
    dirs,
    [
      [['doc_create', { filename: 'a.docx' }]],
      [
        ['doc_save', ([{ docId }]) => ({ docId })],
        ['pdf_convert', { inputPath: 'a.docx' }],
      ],
    ],
    {
      plugins: [converter, officePlugin],
      seed: work => writeFileSync(join(work, 'a.docx'), 'old'),
      guard: async () => ({ ok: true }),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  // 新存的是压缩包，以 PK 开头
  expect(readFileSync(join(work, 'a.pdf'), 'latin1')).toContain('(PK)');
});
