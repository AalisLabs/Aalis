import { Readable } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { DocSessionManager } from '../../packages/plugin-office/src/session.js';
import { registerDocxTools } from '../../packages/plugin-office/src/tools/docx.js';
import { registerPdfTools } from '../../packages/plugin-office/src/tools/pdf.js';
import { registerPptTools } from '../../packages/plugin-office/src/tools/pptx.js';
import { registerExcelTools } from '../../packages/plugin-office/src/tools/xlsx.js';
import * as signature from '../../packages/util-file-signature/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { png, sizedPng } from '../fixtures/file-heads.js';
import { localDeps } from '../fixtures/local-deps.js';
import { callWithin, toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { readZipBuffers, readZipEntries } from '../fixtures/zip-entries.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

async function start(
  kind = 'excel',
  filename = 'original.xlsx',
  approve = async () => {},
  options = {},
  image?: Uint8Array,
  beforeWrite = async () => {},
) {
  const writes: string[] = [];
  let saved: Buffer;
  const readImage = vi.fn(async () => Buffer.from(image ?? png()));
  const network = { fetchUntrusted: async () => new Response(await readImage()) };
  const local = {
    reach: {
      forCall: async () => ({
        at: (name: string) => name,
        permitted: async () => undefined,
        require: async () => {
          await approve();
          return { allowed: true };
        },
      }),
    },
    storage: {
      local: () => ({
        createReadStream: async () => Readable.from([await readImage()]),
        writeFile: async (path: string, data: Buffer) => {
          await beforeWrite();
          saved = data;
          writes.push(path);
          return path;
        },
      }),
    },
  };
  const tools = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  const reg = stubBoundTools({ onRegister: t => tools.set(t.definition.function.name, t) });
  const sessions = new DocSessionManager();
  registerDocxTools(reg, sessions, local as never, network, '示例应用');
  registerExcelTools(reg, sessions, local as never);
  registerPptTools(reg, sessions, local as never, network);
  registerPdfTools(reg, sessions, local as never, {} as never, {} as never, silentLogger());
  const controller = new AbortController();
  const call = (name: string, args: Record<string, unknown>) => {
    const spec = tools.get(name);
    if (!spec) throw new Error(name);
    return callWithin(3000, spec, args, { sessionId: 's', signal: controller.signal });
  };
  const { docId } = await call(`${kind}_create`, { filename, ...options });
  const doc = sessions.require(String(docId)).doc;
  const cell = (addr: string) =>
    (
      doc as {
        worksheets: {
          getCell(addr: string): { value: unknown; dataValidation: { formulae: unknown; operator: string } };
        }[];
      }
    ).worksheets[0].getCell(addr);
  const xml = (name: RegExp) => readZipEntries(saved, name).join('');
  return {
    run: (name: string, args: Record<string, unknown>) => call(`${kind}_${name}`, { docId, ...args }),
    tools,
    docId,
    readImage,
    sessions,
    controller,
    cell,
    doc,
    writes,
    xml,
    saved: () => saved,
    sheetXml: () => xml(/sheet1\.xml$/).replaceAll('&quot;', '"'),
    size: (k: 'cx' | 'cy') => Number(xml(/presentation\.xml$/).match(new RegExp(`<p:sldSz[^>]* ${k}="(\\d+)"`))![1]),
  };
}
it('跨 XFD 的失败写入不留下首格', async () => {
  const { run, cell } = await start();
  await expect(run('set_cells', { startCol: 16384, data: [[1, 2]] })).rejects.toThrow();
  expect(cell('XFD1').value).toBeNull();
});
it('非法零行号不能覆盖 A1', async () => {
  const { run, cell } = await start();
  await run('set_cells', { data: [['原值']] });
  await expect(run('set_cells', { startRow: 0, data: [[1]] })).rejects.toThrow();
  expect(cell('A1').value).toBe('原值');
});
it('单元格内联下拉列表只包一对引号', async () => {
  const { run, cell } = await start();
  await run('set_validation', { range: 'A1', type: 'list', values: ['One', 'Two'] });
  expect(cell('A1').dataValidation.formulae).toEqual(['"One,Two"']);
});
it('只设上界的整数验证允许负值', async () => {
  const { run, cell } = await start();
  await run('set_validation', { range: 'A1', type: 'whole', max: 5 });
  expect(cell('A1').dataValidation.operator).toBe('lessThanOrEqual');
});
it('数据验证超出 Excel 的长度上限时拒绝、写明哪一项超了多少，不设置；正好到上限的照设', async () => {
  const { run, cell } = await start();
  const list = (length: number) => ['甲'.repeat(length - 2), '乙'];
  await run('set_validation', { range: 'A1', type: 'list', values: list(255) });
  expect(cell('A1').dataValidation.formulae).toEqual([`"${list(255).join(',')}"`]);
  await expect(run('set_validation', { range: 'A2', type: 'list', values: list(256) })).rejects.toThrow(
    /下拉列表.*256.*255.*1/,
  );
  await run('set_validation', {
    range: 'A3',
    type: 'whole',
    min: 1,
    prompt: '请'.repeat(255),
    error: '错'.repeat(225),
  });
  await expect(run('set_validation', { range: 'A4', type: 'whole', min: 1, prompt: '请'.repeat(256) })).rejects.toThrow(
    /输入提示.*256.*255.*1/,
  );
  await expect(run('set_validation', { range: 'A5', type: 'whole', min: 1, error: '错'.repeat(226) })).rejects.toThrow(
    /出错提示.*226.*225.*1/,
  );
  expect([cell('A2'), cell('A4'), cell('A5')].map(c => c.dataValidation)).toEqual([undefined, undefined, undefined]);
});
it('创建 PDF 时页边距不能为负，两侧之和必须小于页面尺寸', async () => {
  await expect(start('pdf', 'c.pdf', undefined, { margin: -1 })).rejects.toThrow(/页边距/);
  await expect(start('pdf', 'a.pdf', undefined, { margin: 900 })).rejects.toThrow(/页边距/);
  const letter = (margin: number) => start('pdf', 'b.pdf', undefined, { pageSize: 'Letter', margin });
  await expect(letter(306)).rejects.toThrow(/页边距/);
  const { run } = await letter(305);
  expect(await run('save', {})).toMatchObject({ pages: 1 });
});

it('PDF 第二行编码失败不应消耗第一行位置', async () => {
  const { run, doc } = await start('pdf');
  const state = doc as { cursorY: number };
  const before = state.cursorY;
  await expect(run('add_text', { text: 'OK\n中' })).rejects.toThrow();
  expect(state.cursorY).toBe(before);
});
it('文档工具声明默认颜色、条件格式比较值的类型和列表、区域、幻灯片的整数参数', async () => {
  const { tools } = await start();
  expect(tools.get('doc_create')!.definition.function.parameters.properties.defaultColor).toMatchObject({
    type: 'string',
  });
  expect(tools.get('excel_set_conditional_format')!.definition.function.parameters.properties.values).toMatchObject({
    items: { type: ['number', 'string'] },
  });
  for (const { definition } of tools.values()) {
    const { properties } = definition.function.parameters;
    for (const key of ['startRow', 'startCol', 'count', 'slideNumber', 'level']) {
      if (key in properties) expect(properties[key]).toMatchObject({ type: 'integer' });
    }
  }
});
it('省略 filename 的保存存到建文档那一刻的当前目录下：建好之后换了当前目录也不变', async () => {
  const writes: string[] = [];
  const local = localDeps('/w', {
    writeFile: async (path: string) => {
      writes.push(path);
      return path;
    },
  });
  const tools = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  const reg = stubBoundTools({ onRegister: t => tools.set(t.definition.function.name, t) });
  const sessions = new DocSessionManager();
  registerDocxTools(reg, sessions, local, {} as never, '示例应用');
  registerExcelTools(reg, sessions, local);
  registerPptTools(reg, sessions, local, {} as never);
  registerPdfTools(reg, sessions, local, {} as never, {} as never, silentLogger());
  const call = (name: string, args: Record<string, unknown>) => callWithin(3000, tools.get(name)!, args);
  for (const [kind, ext] of [
    ['doc', 'docx'],
    ['excel', 'xlsx'],
    ['ppt', 'pptx'],
    ['pdf', 'pdf'],
  ]) {
    await local.sessions.setCurrentDir('s', '/w/first');
    const { docId } = await call(`${kind}_create`, { filename: `r.${ext}` });
    await local.sessions.setCurrentDir('s', '/w/second');
    expect(await call(`${kind}_save`, { docId }), kind).toMatchObject({ path: `/w/first/r.${ext}` });
  }
  expect(writes).toEqual(['/w/first/r.docx', '/w/first/r.xlsx', '/w/first/r.pptx', '/w/first/r.pdf']);
});
it('显式另存到空路径不能写原文件', async () => {
  const { run, writes } = await start();
  await expect(run('save', { filename: '' })).rejects.toThrow();
  expect(writes).toEqual([]);
});
it('已有边框的格子设置 none 应去掉边框', async () => {
  const { run, cell } = await start();
  await run('set_style', { range: 'A1', border: 'thin' });
  await run('set_style', { range: 'A1', border: 'none' });
  expect((cell('A1') as { border?: { top?: { style?: string } } }).border?.top?.style).toBeUndefined();
});
it('包含文本的条件格式按左上角引用单元格，公式字符串里的双引号写两次', async () => {
  const { run, sheetXml } = await start();
  await run('set_conditional_format', { range: 'D4:$b$2', rule: 'containsText', values: ['a"b"c'] });
  await run('save', {});
  const sheet = sheetXml();
  expect(sheet).toContain('type="containsText"');
  expect(sheet).toContain('<formula>NOT(ISERROR(SEARCH("a""b""c",B2)))</formula>');
});
it('包含文本按字面搜索波浪号、星号和问号，等值比较保留原文', async () => {
  const { run, sheetXml } = await start();
  for (const rule of ['containsText', 'equal'])
    await run('set_conditional_format', { range: 'A1:A4', rule, values: ['~*?"'] });
  await run('save', {});
  const sheet = sheetXml();
  expect(sheet).toContain('<formula>NOT(ISERROR(SEARCH("~~~*~?""",A1)))</formula>');
  expect(sheet).toContain('<formula>"~*?"""</formula>');
});

it.each(['contnet', ''])('未定义的母版名「%s」整批拒绝，不占用页码', async masterName => {
  const { run } = await start('ppt');
  await run('set_master', { name: 'content' });
  await expect(run('add_slide', { masterName, count: 2 })).rejects.toThrow(/母版/);
  expect(await run('add_slide', { masterName: 'content' })).toMatchObject({ slideNumber: 1 });
});

it('预设母版只在应用模板的文稿中可用', async () => {
  const themed = await start('ppt', 'sample.pptx', undefined, { template: 'clean' });
  expect(await themed.run('add_slide', { masterName: 'title' })).toMatchObject({ slideNumber: 1 });
  const plain = await start('ppt');
  await expect(plain.run('add_slide', { masterName: 'title' })).rejects.toThrow(/母版/);
});

it.each([{ w: -4 }, { h: -1 }, { slideNumber: 0 }, { slideNumber: 3 }])('幻灯片拒绝无效的尺寸或页码 %o', async args => {
  const { run } = await start('ppt');
  await run('add_slide', { count: 2 });
  await expect(run('add_text', { text: '内容', x: 12, ...args })).rejects.toThrow(
    'slideNumber' in args ? /幻灯片 .*不存在/ : /坐标必须有限/,
  );
});
it.each([
  [undefined, '0 0 0 rg'],
  ['red', '1 0 0 rg'],
  ['#00FF00', '0 1 0 rg'],
])('PDF 文字颜色 %s 写入对应绘图指令', async (color, command) => {
  const { run, doc } = await start('pdf');
  await run('add_text', { text: 'sample', color, x: 0 });
  const state = doc as { pdfDoc: { getPage(i: number): { getContentStream(): { getContentsString(): string } } } };
  const stream = state.pdfDoc.getPage(0).getContentStream().getContentsString();
  expect(stream).toContain(command);
  const baseline = Number(/1 0 0 1 0 (\S+) Tm/.exec(stream)![1]);
  expect(baseline, '首行的字形在上边距之下').toBeCloseTo(841.89 - 50 - 12 * 0.718, 2);
});
it('超过容量时逐出最久未用的文档并说明原因', () => {
  const sessions = new DocSessionManager();
  const ids = Array.from({ length: 51 }, (_, index) => sessions.create('pdf', 'a.pdf', { index }));
  expect(() => sessions.require(ids[0])).toThrow(/50/);
  expect(sessions.require(ids[1]).doc).toEqual({ index: 1 });
});
it('数值验证保留实际提供的边界', async () => {
  const { run, cell } = await start();
  for (const [bounds, operator, formulae] of [
    [{ min: 0 }, 'greaterThanOrEqual', [0]],
    [{ min: 1, max: 5 }, 'between', [1, 5]],
  ] as const) {
    await run('set_validation', { range: 'B1', type: 'decimal', ...bounds });
    expect(cell('B1').dataValidation).toMatchObject({ operator, formulae });
  }
});
it('数据验证没给出错提示时同样拦下不合规的输入，不写提示的文字；给了的照写', async () => {
  const { run, sheetXml } = await start();
  await run('set_validation', { range: 'A1', type: 'whole', min: 1, max: 10 });
  await run('set_validation', { range: 'B1', type: 'list', values: ['甲'], error: '只能选甲' });
  await run('save', {});
  const [bare, custom] = sheetXml().match(/<dataValidation .*?>/g)!;
  for (const rule of [bare, custom]) expect(rule).toContain('showErrorMessage="1"');
  expect(bare).not.toMatch(/ error(Title)?=/);
  expect(custom).toContain(' error="只能选甲"');
});

it.each([0, 16385])('拒绝超出范围的起始列 %s', async startCol => {
  const { run, cell } = await start();
  await expect(run('set_cells', { data: [[1]], startCol })).rejects.toThrow(/起始行列/);
  expect(cell('A1').value).toBeNull();
});
it.each([
  { type: 'list', values: ['a,b'] },
  { type: 'list', values: [] },
  { type: 'list' },
  { type: 'whole' },
  { type: 'decimal', min: Number.NaN },
])('拒绝无法表达的候选项和空边界 %o', async options => {
  const { run } = await start();
  await expect(run('set_validation', { range: 'A1', ...options })).rejects.toThrow(
    options.type === 'list' ? /候选值/ : /边界/,
  );
});
it.each([0, 51])('拒绝超出范围的页数 %o', async count => {
  const { run } = await start('ppt');
  await expect(run('add_slide', { count })).rejects.toThrow();
});

it('非法颜色拒绝写入', async () => {
  const { run } = await start('pdf');
  await expect(run('add_text', { text: 'test', color: 'no-such-color' })).rejects.toThrow(/颜色/);
});

it('分页前整段文本必须可编码，首行和后续行空间不足时分别换页', async () => {
  const { run, doc } = await start('pdf');
  const state = doc as { cursorY: number; margin: number; pdfDoc: { getPageCount(): number } };
  state.cursorY = state.margin - 1;
  await expect(run('add_text', { text: 'A\n中' })).rejects.toThrow();
  expect(state.pdfDoc.getPageCount()).toBe(1);
  await run('add_text', { text: 'A\nB', fontSize: 600 });
  expect(state.pdfDoc.getPageCount()).toBe(3);
});
it.each(['excel', 'ppt', 'pdf', 'doc'])('保存 %s 时省略路径沿用创建位置，给出空白路径时拒绝写入', async kind => {
  const { run, writes } = await start(kind);
  if (kind === 'ppt') await run('add_slide', {});
  await expect(run('save', { filename: ' ' })).rejects.toThrow(/路径/);
  expect(writes).toEqual([]);
  await run('save', {});
  expect(writes).toEqual(['original.xlsx']);
});

it('段落继承文档行距与段距，显式格式只作用于该段', async () => {
  const { run, xml } = await start('doc', 'sample.docx', undefined, { preset: 'chinese-academic' });
  await run('add_paragraph', { text: '预设' });
  await run('set_style', {
    defaultFont: 'Sample',
    defaultFontSize: 14,
    defaultColor: '223344',
    defaultFirstLineIndentChars: 1,
    defaultLineHeight: 2,
    defaultSpaceBefore: 3,
    defaultSpaceAfter: 4,
  });
  await run('add_paragraph', { text: '默认' });
  await run('add_paragraph', {
    runs: [{ text: '继承字体' }, { text: '单独设置', color: '112233', font: 'Other', size: 9, highlight: 'yellow' }],
    lineHeight: 1,
    spacing: { before: 1, after: 2 },
    firstLineIndentChars: 2,
  });
  await run('save', {});
  const [preset, first, second] = xml(/^word\/document\.xml$/)
    .split('<w:p>')
    .slice(1);
  for (const attr of ['SimSun', 'w:sz w:val="24"']) expect(preset).toContain(attr);
  for (const attr of ['w:line="480"', 'w:before="60"', 'w:after="80"', '默认', 'Sample', '223344', 'w:firstLine="280"'])
    expect(first).toContain(attr);
  for (const attr of ['w:line="240"', 'w:before="20"', 'w:after="40"', 'w:firstLine="560"', '单独设置'])
    expect(second).toContain(attr);
  for (const attr of ['Sample', 'Other', '112233', 'w:sz w:val="18"', 'yellow']) expect(second).toContain(attr);
});

it('幻灯片保存母版、富文本、形状和图表格式', async () => {
  const { run, xml } = await start('ppt', 'sample.pptx', undefined, { template: 'clean' });
  await run('set_master', {
    name: 'sample',
    objects: [
      { type: 'text', text: '页眉', fontSize: 17, color: '123ABC' },
      { type: 'rect', fill: '654321' },
    ],
  });
  await run('add_slide', { masterName: 'sample', background: { color: '123456' } });
  await run('add_text', {
    richText: [{ text: '强调', bold: true, fontFace: 'Sample', fontSize: 13, color: '112233' }],
  });
  for (const shape of ['arrow', 'ellipse']) await run('add_shape', { shape });
  await run('add_chart', { chartType: 'line', data: [{ name: '甲', labels: ['乙'], values: [1] }] });
  await run('save', {});
  const slide = xml(/slides\/slide1\.xml$/);
  for (const shape of ['rightArrow', 'ellipse']) expect(slide).toContain(`prst="${shape}"`);
  for (const attr of ['123456', '强调', 'Sample', '112233', 'sz="1300"']) expect(slide).toContain(attr);
  const layout = xml(/slideLayouts\/slideLayout\d+\.xml$/);
  for (const attr of ['页眉', '123ABC', 'sz="1700"', '654321']) expect(layout).toContain(attr);
  const chart = xml(/charts\/chart1\.xml$/);
  for (const tag of ['<c:lineChart>', '<c:legend>', '<c:showVal val="0"/>']) expect(chart).toContain(tag);
});
it('幻灯片右下越界的文字框向内平移，保留宽高', async () => {
  const { run, xml, size } = await start('ppt');
  await run('add_slide', {});
  await run('add_text', { text: '正文', x: 10, y: 6, w: 2, h: 1 });
  await run('save', {});
  const slide = xml(/^ppt\/slides\/slide1\.xml$/);
  // 文档坐标系每英寸有 914400 个单位。
  expect(slide).toContain(`x="${size('cx') - 1828800}" y="${size('cy') - 914400}"`);
  expect(slide).toContain('cx="1828800" cy="914400"');
});

it('写入数字与布尔值时单元格保留原类型', async () => {
  const { run, cell } = await start();
  await run('set_cells', { data: [[0, false]] });
  expect([cell('A1').value, cell('B1').value]).toEqual([0, false]);
});

it('区域样式修改范围内的每一行和每一列', async () => {
  const { run, doc, cell } = await start();
  await run('set_style', { range: 'D4:B2', columnWidth: 22, rowHeight: 31 });
  const style = { font: { bold: true }, alignment: { wrapText: true } };
  await run('set_style', { range: 'B2', ...style, fill: { color: 'FFEEDDCC' }, numberFormat: '0.00' });
  expect(cell('B2')).toMatchObject({ ...style, fill: { fgColor: { argb: 'FFEEDDCC' } }, numFmt: '0.00' });
  const sheet = (
    doc as { worksheets: { getColumn(n: number): { width: number }; getRow(n: number): { height: number } }[] }
  ).worksheets[0];
  expect([2, 3, 4].map(n => [sheet.getColumn(n).width, sheet.getRow(n).height])).toEqual([
    [22, 31],
    [22, 31],
    [22, 31],
  ]);
  expect(sheet.getColumn(5).width).toBeUndefined();
  expect(sheet.getRow(5).height).toBeUndefined();
});
type StyledSheet = { getColumn(n: number): { width?: number }; getRow(n: number): { height?: number } };
it.each([
  [{ columnWidth: -1 }, '列宽不能为负'],
  [{ rowHeight: -1 }, '行高不能为负'],
  [{ font: { size: -1 } }, '字号不能为负'],
])('区域样式拒绝负的列宽、行高与字号 %o，不改任何一格', async (args, message) => {
  const { run, doc, cell } = await start();
  await expect(run('set_style', { range: 'A1:B2', fill: { color: 'FFEEDDCC' }, ...args })).rejects.toThrow(message);
  const sheet = (doc as { worksheets: StyledSheet[] }).worksheets[0];
  expect([cell('A1'), cell('B2')].map(c => (c as { fill?: unknown }).fill)).toEqual([undefined, undefined]);
  expect([sheet.getColumn(1).width, sheet.getRow(1).height]).toEqual([undefined, undefined]);
});
it('区域样式的参数表写明列宽、行高与字号的下限 0；列宽、行高可以是 0，字号 0 按没给', async () => {
  const { run, doc, cell, tools } = await start();
  const { properties } = tools.get('excel_set_style')!.definition.function.parameters;
  const font = properties.font as { properties: Record<string, unknown> };
  for (const value of [properties.columnWidth, properties.rowHeight, font.properties.size])
    expect(value).toMatchObject({ minimum: 0 });
  await run('set_style', { range: 'A1', columnWidth: 0, rowHeight: 0, font: { size: 0, bold: true } });
  const sheet = (doc as { worksheets: StyledSheet[] }).worksheets[0];
  expect([sheet.getColumn(1).width, sheet.getRow(1).height]).toEqual([0, 0]);
  expect((cell('A1') as { font?: object }).font).toEqual({ bold: true });
});
it('列表项含换行时仍只写一个段落', async () => {
  const { run, doc } = await start('doc');
  const { state } = doc as { state: { sections: unknown[] } };
  const before = state.sections.length;
  await run('add_list', { items: ['第一行\r\n第二行'] });
  expect(state.sections).toHaveLength(before + 1);
});
it.each([
  ['excel', 'set_cells', { data: [['迟到']] }],
  ['ppt', 'add_slide', {}],
  ['doc', 'add_list', { items: ['迟到'] }],
  ['pdf', 'add_page', {}],
] as const)('保存 %s 写文件期间拒绝编辑与重复保存，成功后释放会话', async (kind, op, args) => {
  const entered = deferred(),
    release = deferred();
  const { run, writes } = await start(kind, 'sample', undefined, {}, undefined, async () => {
    entered.resolve();
    await release.promise;
  });
  if (kind === 'ppt') await run('add_slide', {});
  const saving = run('save', {});
  await entered.promise;
  try {
    await expect(run(op, args)).rejects.toThrow(/保存/);
    await expect(run('save', {})).rejects.toThrow(/保存/);
  } finally {
    release.resolve();
    await saving;
  }
  expect(writes).toEqual(['sample']);
  await expect(run(op, args)).rejects.toThrow(/不存在/);
});
it.each(['excel', 'ppt', 'doc', 'pdf'])('保存 %s 之后换个位置再保存：文档已释放，不交判定', async kind => {
  const approve = vi.fn(async () => {});
  const { run } = await start(kind, 'sample', approve);
  await run('save', {});
  await expect(run('save', { filename: 'other' })).rejects.toThrow(/不存在/);
  expect(approve).toHaveBeenCalledOnce();
});
it.each([
  ['excel', 'set_cells', { data: [['后加']] }, /sharedStrings\.xml$/, '<t>后加</t>'],
  ['ppt', 'add_text', { text: '后加' }, /slide1\.xml$/, '<a:t>后加</a:t>'],
  ['doc', 'add_list', { items: ['后加'] }, /word\/document\.xml$/, '>后加</w:t>'],
] as const)('保存 %s 等待许可期间加的内容一并存进文件', async (kind, op, args, part, text) => {
  let edit = async () => {};
  const { run, xml } = await start(kind, 'sample', () => edit());
  if (kind === 'ppt') await run('add_slide', {});
  edit = async () => void (await run(op, args));
  await run('save', {});
  expect(xml(part)).toContain(text);
});
it('写文件失败的保存：文档留着，改过再存照样成', async () => {
  let full = true;
  const { run, writes } = await start('excel', 'sample', undefined, {}, undefined, async () => {
    if (full) throw new Error('磁盘满了');
  });
  await expect(run('save', {})).rejects.toThrow('磁盘满了');
  full = false;
  await run('set_cells', { data: [['再改']] });
  await run('save', {});
  expect(writes).toEqual(['sample']);
});
it('往没有的一页放图片当场报错，不交判定', async () => {
  const approve = vi.fn(async () => {});
  const { run } = await start('ppt', 'sample', approve);
  await expect(run('add_image', { source: 'sample.png' })).rejects.toThrow('幻灯片 0 不存在');
  expect(approve).not.toHaveBeenCalled();
});
it('等图片的许可期间又加了一页：没写页码的仍放在叫的那一刻的最后一页', async () => {
  let addSlide = async () => {};
  const { run, xml } = await start('ppt', 'sample', () => addSlide());
  await run('add_slide', {});
  addSlide = async () => void (await run('add_slide', {}));
  await run('add_image', { source: 'sample.png' });
  addSlide = async () => {};
  await run('save', {});
  expect([xml(/slides\/slide1\.xml$/), xml(/slides\/slide2\.xml$/)].map(slide => slide.includes('<p:pic>'))).toEqual([
    true,
    false,
  ]);
});
it('保存 pdf 等待许可期间加的一页一并存进文件', async () => {
  let edit = async () => {};
  const { run } = await start('pdf', 'sample', () => edit());
  edit = async () => void (await run('add_page', {}));
  expect(await run('save', {})).toMatchObject({ pages: 2 });
});
it.each(['XFE1', 'A0', 'A1:B1048577', 'A1:B1:C1'])('条件格式拒绝非法区域 %s 且不留下规则', async range => {
  const { run, xml } = await start();
  await expect(run('set_conditional_format', { range, rule: 'greaterThan', values: [1] })).rejects.toThrow(/地址|区域/);
  await run('set_conditional_format', { range: 'A1:XFD1048576', rule: 'greaterThan', values: [2] });
  await run('save', {});
  const sheet = xml(/sheet1\.xml$/);
  expect(sheet).toContain('sqref="A1:XFD1048576"');
  expect(sheet.match(/<cfRule /g)).toHaveLength(1);
});
it('幻灯片短表保留指定位置，含表头的多行表按高度向上移', async () => {
  const { run, xml, size } = await start('ppt');
  await run('add_slide', {});
  const { position } = await run('add_table', { rows: [['A']], y: 4 });
  expect(position).toMatchObject({ y: 4 });
  const tall = await run('add_table', { headers: ['标题'], rows: Array(9).fill(['A']), y: 4 });
  const large = await run('add_table', { rows: [['A'], ['B']], fontSize: 60, y: 4 });
  expect((large.position as { y: number }).y).toBeLessThan(4);
  await run('save', {});
  expect((tall.position as { y: number }).y).toBeCloseTo(size('cy') / 914400 - 10 * (12 / 72 + 0.1), 6);
  const savedY = Number(xml(/slides\/slide1\.xml$/).match(/<p:xfrm><a:off x="\d+" y="(\d+)"/)?.[1]) / 914400;
  expect(savedY).toBe(4);
});
it('PDF 一行写不进下边距之上时换页，新页的首行同样在上边距之下', async () => {
  const { run, doc } = await start('pdf', 'a.pdf', undefined, { margin: 0 });
  const state = doc as {
    cursorY: number;
    pdfDoc: { getPageCount(): number; getPage(i: number): { getContentStream(): { getContentsString(): string } } };
  };
  const height = 12 * 0.718;
  state.cursorY = height + 0.01;
  await run('add_text', { text: 'fits' });
  expect(state.pdfDoc.getPageCount()).toBe(1);
  state.cursorY = height - 0.01;
  await run('add_text', { text: 'next' });
  expect(state.pdfDoc.getPageCount()).toBe(2);
  const stream = state.pdfDoc.getPage(1).getContentStream().getContentsString();
  expect(Number(/1 0 0 1 0 (\S+) Tm/.exec(stream)![1])).toBeCloseTo(841.89 - height, 2);
});

/** PDF 一页上画出的各行：pdf-lib 的 drawText 每行一段 Tm（横坐标在第 5 项）后跟 <hex> Tj */
function drawnRows(page: { getContentStream(): { getContentsString(): string } }) {
  const stream = page.getContentStream().getContentsString();
  return [...stream.matchAll(/1 0 0 1 (\S+) \S+ Tm\s*<([0-9A-Fa-f]*)> Tj/g)].map(m => ({
    x: Number(m[1]),
    text: Buffer.from(m[2], 'hex').toString('latin1'),
  }));
}
type PdfState = {
  cursorY: number;
  pageWidth: number;
  margin: number;
  pdfDoc: {
    getPageCount(): number;
    getPage(i: number): { getContentStream(): { getContentsString(): string } };
    embedFont(name: string): Promise<{ widthOfTextAtSize(text: string, size: number): number }>;
  };
};

it('PDF 文字按正文区宽度折行：在空格处断、断处的空格不画，每行尽量写满，比一行还长的词逐字断，右端都在右边距之内', async () => {
  const { run, doc } = await start('pdf', 'a.pdf');
  const state = doc as PdfState;
  const paragraph = 'The quick brown fox jumps over the lazy dog. '.repeat(9).trim();
  const long = 'x'.repeat(200);
  const out = await run('add_text', { text: `${paragraph}\n${long}` });
  const font = await state.pdfDoc.embedFont('Helvetica');
  const right = state.pageWidth - state.margin;
  const rows = drawnRows(state.pdfDoc.getPage(0));
  expect(out.message).toBe(`已写入 ${rows.length} 行文本`);
  for (const { x, text } of rows) {
    expect(x).toBe(state.margin);
    expect(x + font.widthOfTextAtSize(text, 12), text).toBeLessThanOrEqual(right);
  }
  const words = rows.filter(row => !/^x+$/.test(row.text)).map(row => row.text);
  expect(words.length).toBeGreaterThan(1);
  expect(words.join(' ')).toBe(paragraph);
  for (const [i, row] of words.slice(0, -1).entries()) {
    const next = words[i + 1].split(' ')[0];
    expect(state.margin + font.widthOfTextAtSize(`${row} ${next}`, 12), '下一行的头一个词放不进这一行').toBeGreaterThan(
      right,
    );
  }
  const pieces = rows.filter(row => /^x+$/.test(row.text)).map(row => row.text);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces.join('')).toBe(long);
  for (const piece of pieces.slice(0, -1)) {
    expect(state.margin + font.widthOfTextAtSize(`${piece}x`, 12), '逐字断时每行写满').toBeGreaterThan(right);
  }
});

it('PDF 文字从给的 x 起写到右边距处折行；x 为负、字号不大于 0、一个字也放不下、一行高过正文区时报错，什么都不画', async () => {
  const { run, doc } = await start('pdf', 'a.pdf');
  const state = doc as PdfState;
  const font = await state.pdfDoc.embedFont('Helvetica');
  await run('add_text', { text: 'alpha beta gamma delta epsilon zeta eta theta', x: 400, fontSize: 20 });
  const rows = drawnRows(state.pdfDoc.getPage(0));
  expect(rows.length).toBeGreaterThan(1);
  for (const { x, text } of rows) {
    expect(x).toBe(400);
    expect(x + font.widthOfTextAtSize(text, 20)).toBeLessThanOrEqual(state.pageWidth - state.margin);
  }
  const before = { cursorY: state.cursorY, pages: state.pdfDoc.getPageCount(), rows: rows.length };
  const refused: Array<[Record<string, number>, RegExp]> = [
    [{ x: -1 }, /x 不能为负/],
    [{ fontSize: -12 }, /字号 -12 须大于 0/],
    [{ fontSize: 0 }, /字号 0 须大于 0/],
    [{ x: state.pageWidth - state.margin }, /一行放不下一个字/],
    [{ fontSize: 2000 }, /一行高过页面的正文区/],
  ];
  for (const [args, reason] of refused) {
    await expect(run('add_text', { text: 'a', ...args })).rejects.toThrow(reason);
  }
  expect({
    cursorY: state.cursorY,
    pages: state.pdfDoc.getPageCount(),
    rows: drawnRows(state.pdfDoc.getPage(0)).length,
  }).toEqual(before);
});

it('PDF 一行的宽度正好写到右边距时不折', async () => {
  const { run, doc } = await start('pdf', 'a.pdf');
  const state = doc as PdfState;
  const font = await state.pdfDoc.embedFont('Helvetica');
  // 字号 125 时 'ab' 宽 139 磅，减出的 x 在浮点上能还原出这个宽度
  const width = font.widthOfTextAtSize('ab', 125);
  await run('add_text', { text: 'ab', fontSize: 125, x: state.pageWidth - state.margin - width });
  expect(drawnRows(state.pdfDoc.getPage(0)).map(row => row.text)).toEqual(['ab']);
});

it('幻灯片表格的表头或数据行较短时补空格子，列数按最长的一行', async () => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  await run('add_table', { headers: ['商品'], rows: [['茶', 10, null], ['水']], headerColor: 'ABCDEF' });
  await run('add_table', { headers: ['商品', '数量'], rows: [['茶']] });
  await run('save', {});
  const slide = xml(/slide1\.xml$/);
  const rows = Array.from(slide.matchAll(/<a:tr .*?<\/a:tr>/gs), r => r[0]);
  expect(rows.map(row => row.match(/<a:tc[ >]/g)?.length)).toEqual([3, 3, 3, 2, 2]);
  expect(slide.match(/<a:gridCol /g), '两张表各自的列数').toHaveLength(3 + 2);
  expect(rows[0].match(/ABCDEF/g), '补的表头格子同样有底色').toHaveLength(3);
});
it('幻灯片表格的表头颜色没给时是蓝底白字', async () => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  await run('add_table', { headers: ['商品'], rows: [['茶']] });
  await run('save', {});
  const [header] = xml(/slide1\.xml$/).match(/<a:tc>.*?<\/a:tc>/s)!;
  expect(Array.from(header.matchAll(/<a:srgbClr val="([^"]+)"/g), m => m[1])).toEqual(
    expect.arrayContaining(['FFFFFF', '4472C4']),
  );
});
it('幻灯片表格一列也没有（没有表头，数据行都是空的）时拒绝，不写表格', async () => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  for (const rows of [[[]], [], [[], []]]) await expect(run('add_table', { rows })).rejects.toThrow(/一列/);
  await run('save', {});
  expect(xml(/slide1\.xml$/)).not.toContain('<a:tbl>');
});

it('幻灯片文字的颜色给空串、字号给零时按没给算', async () => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  await run('add_text', { text: '甲', color: '', fontSize: 0 });
  await run('add_text', { richText: [{ text: '乙', color: '', fontSize: 0 }] });
  await run('save', {});
  expect(xml(/slide1\.xml$/)).not.toMatch(/srgbClr val=""|sz="0"/);
});

it('幻灯片母版重名时拒绝，已定义的和模板自带的都算', async () => {
  const { run, xml } = await start('ppt', 'sample.pptx', undefined, { template: 'clean' });
  await run('set_master', { name: '模板', objects: [{ type: 'text', text: '旧版' }] });
  for (const name of ['模板', 'title']) await expect(run('set_master', { name })).rejects.toThrow(/已定义/);
  await run('add_slide', { masterName: '模板' });
  await run('save', {});
  expect(xml(/slideLayouts\/.*\.xml$/)).toContain('旧版');
});

it('Word 目录的最大标题级别限一到六，省略时取三', async () => {
  const { run, xml, tools } = await start('doc');
  for (const maxLevel of [0, 7]) await expect(run('add_toc', { maxLevel })).rejects.toThrow(/级别/);
  await run('add_toc', { maxLevel: 6 });
  await run('add_toc', {});
  await run('save', {});
  expect(Array.from(xml(/word\/document\.xml$/).matchAll(/&quot;1-(\d+)&quot;/g), m => m[1])).toEqual(['6', '3']);
  expect(tools.get('doc_add_toc')!.definition.function.parameters).toHaveProperty(
    'properties.maxLevel.type',
    'integer',
  );
});

it.each(['doc', 'excel', 'ppt', 'pdf'])('创建 %s 拒绝空白文件名', async kind => {
  for (const name of ['', '  ']) await expect(start(kind, name)).rejects.toThrow(/路径/);
});

it.each(['doc', 'ppt'])('保存 %s 后才读完的图片不能追加到已释放的文档', async kind => {
  const entered = deferred(),
    release = deferred();
  let first = true;
  const { run } = await start(kind, 'sample', async () => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
  });
  if (kind === 'ppt') await run('add_slide', {});
  const insert = run('add_image', { source: 'sample.png' });
  await entered.promise;
  await run('save', {});
  release.resolve();
  await expect(insert).rejects.toThrow(/不存在/);
});
it('嵌入字体期间开始保存，写入 PDF 的文字不能报成功', async () => {
  const entered = deferred(),
    release = deferred();
  const { run, doc } = await start('pdf', 'sample', undefined, {}, undefined, async () => {
    entered.resolve();
    await release.promise;
  });
  const { pdfDoc } = doc as { pdfDoc: { embedFont(name: string): Promise<unknown> } };
  const embed = pdfDoc.embedFont.bind(pdfDoc);
  vi.spyOn(pdfDoc, 'embedFont').mockImplementation(async name => {
    await entered.promise;
    return embed(name);
  });
  const edit = run('add_text', { text: 'text' });
  const saving = run('save', {});
  await expect(edit).rejects.toThrow(/保存/);
  release.resolve();
  await saving;
});

it('只加粗本次写入的表头并保留字体，数据行的空值写为空文本', async () => {
  const { run, cell, xml } = await start();
  await run('set_cells', { data: [['原文']] });
  await run('set_style', { range: 'A1', font: { name: 'Courier New', italic: true } });
  await run('set_style', { range: 'B1', font: { name: 'Sample', italic: true } });
  await run('set_cells', { startCol: 2, headers: ['新列'], data: [[null]] });
  expect(cell('A1')).toMatchObject({ value: '原文', font: { name: 'Courier New', italic: true } });
  expect(cell('A1')).not.toMatchObject({ font: { bold: true } });
  expect(cell('B1')).toMatchObject({ value: '新列', font: { name: 'Sample', italic: true, bold: true } });
  expect(cell('B2')).not.toMatchObject({ font: { bold: true } });
  expect(cell('B2').value).toBe('');
  await run('save', {});
  expect(xml(/styles\.xml$/)).toContain('Courier New');
});

it('表头跳过合并区域的非首格时不改首格的内容和字体', async () => {
  const { run, cell } = await start();
  await run('set_cells', { data: [['原文']] });
  await run('merge_cells', { range: 'A1:B1' });
  await run('set_cells', { startCol: 2, headers: ['', '新列'], data: [] });
  expect(cell('A1').value).toBe('原文');
  expect(cell('A1')).not.toMatchObject({ font: { bold: true } });
  expect(cell('C1')).toMatchObject({ value: '新列', font: { bold: true } });
});

it('表格须有单元格，回执按表头与数据行中最长的一行报告列数', async () => {
  const { run, xml } = await start('doc');
  for (const rows of [[], [[]], [[], []]]) await expect(run('add_table', { rows })).rejects.toThrow(/单元格/);
  expect((await run('add_table', { headers: ['表头'], rows: [] })).message).toContain('1 列');
  expect((await run('add_table', { rows: [[], ['数据'], []] })).message).toContain('1 列');
  expect((await run('add_table', { headers: ['甲'], rows: [['甲', '乙']] })).message).toContain('2 列');
  await run('save', {});
  const body = xml(/word\/document\.xml$/);
  expect(body.match(/<w:tbl>/g)).toHaveLength(3);
  expect(body).toContain('数据');
});

it('表头和数据行逐列写入指定的百分比宽度', async () => {
  const { run, xml } = await start('doc');
  for (const width of [-1, 101, Number.NaN])
    await expect(run('add_table', { rows: [['无效']], columnWidths: [width] })).rejects.toThrow(/列宽/);
  for (const columnWidths of [
    [20, 80],
    [80, 20],
  ]) {
    await run('add_table', { headers: ['甲', '乙'], rows: [['A', 'B']], columnWidths });
  }
  await run('add_table', { rows: [['默认列宽']] });
  await run('save', {});
  const cells = xml(/^word\/document\.xml$/).matchAll(/<w:tcW(?=[^>]* w:type="pct")[^>]* w:w="([^"]+)"/g);
  expect(Array.from(cells, m => m[1])).toEqual(['20%', '80%', '20%', '80%', '80%', '20%', '80%', '20%']);
});

it('列表只接受 0 到 4 的整数缩进级别，拒绝的项不写入文档', async () => {
  const { run, xml } = await start('doc');
  for (const level of [-1, 5]) await expect(run('add_list', { level, items: ['越界'] })).rejects.toThrow(/级别/);
  for (const level of [0, 4]) await run('add_list', { level, ordered: level === 4, items: ['正常'] });
  await run('save', {});
  const doc = xml(/^word\/document\.xml$/);
  expect(doc).not.toContain('越界');
  const numbering = xml(/word\/numbering\.xml$/);
  const [plain, ordered] = Array.from(doc.matchAll(/<w:numId w:val="(\d+)"/g), ([, id]) => {
    const ref = numbering.match(new RegExp(`<w:num [^>]*w:numId="${id}"[^>]*><w:abstractNumId w:val="(\\d+)"`))![1];
    return numbering.match(new RegExp(`<w:abstractNum [^>]*w:abstractNumId="${ref}".*?</w:abstractNum>`))![0];
  });
  expect(plain.match(/w:val="bullet"/g)).toHaveLength(5);
  expect(ordered).toContain('w:val="%5."');
  expect(doc.match(/<w:ilvl w:val="[04]"/g)).toHaveLength(2);
});

it('列表逐级缩进：第 0 级的符号、编号在左边界，每深一级往右一格，换行的文字与首行对齐', async () => {
  const { run, xml } = await start('doc');
  await run('add_list', { level: 1, ordered: true, items: ['一项'] });
  await run('save', {});
  const levels = [420, 840, 1260, 1680, 2100].map(left => `<w:ind w:left="${left}" w:hanging="420"/>`);
  const defined = xml(/word\/numbering\.xml$/).match(/<w:abstractNum .*?<\/w:abstractNum>/g)!;
  // 符号列表与编号列表各一份定义；docx 自己另带的一份不用
  const own = defined.filter(definition => definition.match(/<w:lvl /g)!.length === levels.length);
  expect(own.map(definition => definition.match(/<w:ind [^>]*>/g))).toEqual([levels, levels]);
});

/** 按 Word 的计数规则算文档里每个列表项显示的编号：按编号定义（abstractNum）与级别计数，用到上一级时下面各级重新计 */
function listNumbers(xml: (name: RegExp) => string): string[] {
  const numbering = xml(/word\/numbering\.xml$/);
  const counts = new Map<string, number[]>();
  return Array.from(
    xml(/^word\/document\.xml$/).matchAll(/<w:ilvl w:val="(\d)"\/><w:numId w:val="(\d+)"\/>.*?<w:t[^>]*>(.*?)<\/w:t>/g),
    ([, level, numId, text]) => {
      const id = numbering.match(new RegExp(`<w:num [^>]*w:numId="${numId}"[^>]*><w:abstractNumId w:val="(\\d+)"`))![1];
      const count = (counts.get(id) ?? []).slice(0, Number(level) + 1);
      count[Number(level)] = (count[Number(level)] ?? 0) + 1;
      counts.set(id, count);
      const definition = numbering.match(
        new RegExp(`<w:abstractNum [^>]*w:abstractNumId="${id}".*?</w:abstractNum>`),
      )![0];
      return definition.includes('w:val="decimal"') ? `${text} ${count[Number(level)]}` : text;
    },
  );
}

/** 一次 doc_add_list：级别（负的是符号列表的那一级，如 -1 是第 0 级的符号）与各项；字符串是隔在中间的别的内容，写工具名 */
type ListStep = readonly [level: number, ...items: string[]] | string;
const bullet = (level: number) => -1 - level;
it.each<[string, ListStep[], string[]]>([
  [
    '紧接着添加的接着编号；隔了别的内容的各从 1 起',
    [
      [0, '一'],
      [0, '二'],
      'add_paragraph',
      [0, '重新一', '重新二'],
      'add_page_break',
      [bullet(0), '符号'],
      [1, '从第二级起'],
    ],
    ['一 1', '二 2', '重新一 1', '重新二 2', '符号', '从第二级起 1'],
  ],
  [
    '编号项下面各挂一个编号子列表：子列表各从 1 起，上一级接着编',
    [
      [0, '安装'],
      [1, '下载', '解压'],
      [0, '配置'],
      [1, '改端口', '重启'],
    ],
    ['安装 1', '下载 1', '解压 2', '配置 2', '改端口 1', '重启 2'],
  ],
  [
    '符号项下面各挂一个编号子列表：子列表各从 1 起',
    [
      [bullet(0), '安装'],
      [1, '下载', '解压'],
      [bullet(0), '配置'],
      [1, '改端口', '重启'],
    ],
    ['安装', '下载 1', '解压 2', '配置', '改端口 1', '重启 2'],
  ],
  [
    '隔着更深的项，这一级接着编',
    [
      [0, '一'],
      [bullet(1), '符号'],
      [2, '孙'],
      [0, '二'],
    ],
    ['一 1', '符号', '孙 1', '二 2'],
  ],
  [
    '同一级里隔着符号项，照旧接着编',
    [
      [0, '一'],
      [bullet(0), '符号'],
      [0, '二'],
    ],
    ['一 1', '符号', '二 2'],
  ],
  [
    '三级：只有更深的各级重新编',
    [
      [bullet(0), '甲'],
      [1, '子一'],
      [2, '孙一', '孙二'],
      [1, '子二'],
      [2, '孙三'],
      [bullet(1), '子符号'],
      [2, '孙四'],
      [bullet(0), '乙'],
      [2, '孙五'],
      [1, '子三'],
    ],
    ['甲', '子一 1', '孙一 1', '孙二 2', '子二 2', '孙三 1', '子符号', '孙四 1', '乙', '孙五 1', '子三 1'],
  ],
])('Word 列表的编号：%s', async (_label, steps, expected) => {
  const { run, xml } = await start('doc');
  for (const step of steps) {
    if (typeof step === 'string') await run(step, { text: '隔开' });
    else {
      const [level, ...items] = step;
      await run('add_list', { items, ordered: level >= 0, level: level < 0 ? bullet(level) : level });
    }
  }
  await run('save', {});
  expect(listNumbers(xml)).toEqual(expected);
});

it.each([
  'containsText',
  'between',
  'lessThan',
  'greaterThan',
  'equal',
])('条件格式 %s 只写入参数个数匹配的规则', async rule => {
  const { run, xml } = await start();
  const set = (values: number[]) => run('set_conditional_format', { range: 'A1', rule, values });
  const args = rule === 'between' ? [1, 2] : [1];
  await expect(set(args.slice(1))).rejects.toThrow(/参数/);
  await expect(set([...args, 3])).rejects.toThrow(/参数/);
  await set(args);
  await run('save', {});
  const sheet = xml(/sheet1\.xml$/);
  expect(sheet.match(/<cfRule /g)).toHaveLength(1);
  expect(sheet.match(/<formula>/g)).toHaveLength(args.length);
});

it.each(['excel', 'pdf', 'ppt', 'doc'])('保存 %s 等待判定期间中止或清空会话，判定通过也不写文件', async kind => {
  for (const cancel of ['abort', 'clear']) {
    const { run, controller, sessions, writes } = await start(kind, 'sample', async () => {
      if (cancel === 'abort') controller.abort();
      else sessions.clear();
    });
    if (kind === 'ppt') await run('add_slide', {});
    await expect(run('save', {})).rejects.toThrow();
    expect(writes).toEqual([]);
  }
});

it('图表系列要求名称、标签和数据值，数据为空或数量不符时不写入幻灯片', async () => {
  const { run, tools, xml } = await start('ppt');
  expect(tools.get('ppt_add_chart')!.definition.function.parameters.properties.data).toMatchObject({
    items: { required: ['name', 'labels', 'values'] },
  });
  await run('add_slide', {});
  await run('add_text', { text: '保留' });
  const first = { name: '甲', labels: ['一'], values: [1] };
  for (const data of [
    [],
    [{ name: '甲', labels: [], values: [] }],
    [{ ...first, values: [] }],
    [first, { name: '乙', labels: [], values: [] }],
    [first, { name: '乙', labels: ['一'], values: [1, 2] }],
  ]) {
    await expect(run('add_chart', { chartType: 'bar', data })).rejects.toThrow(/系列/);
  }
  await run('save', {});
  expect(xml(/slide1\.xml$/)).toContain('保留');
  expect(xml(/charts\/.*\.xml$/)).toBe('');
});
it('标题只接受一到六级整数，省略时写一级', async () => {
  const { run, xml } = await start('doc');
  for (const level of [0, 1.5, 7]) await expect(run('add_heading', { level, text: '越界' })).rejects.toThrow(/级别/);
  await run('add_heading', { text: '默认' });
  await run('add_heading', { text: '末级', level: 6 });
  await run('save', {});
  const body = xml(/document\.xml$/);
  expect(body).not.toContain('越界');
  expect(body.match(/Heading\d/g)).toEqual(['Heading1', 'Heading6']);
});
it.each(['doc', 'ppt', 'excel'])('%s 将竖直制表和换页写成换行，去除非法 XML 字符并保留扩展汉字', async kind => {
  const text = '甲\v乙\f丙\0\u0008\u000e\u001f\ud800\ufffe\uffff𠀀丁';
  const { run, xml } = await start(kind, 'sample', undefined, { author: text, title: text });
  if (kind === 'doc') {
    await run('add_paragraph', { text });
    await run('set_header_footer', { header: text, footer: text });
    await run('add_toc', { title: text });
  } else if (kind === 'ppt') {
    await run('set_master', { name: '自定义', objects: [{ type: 'text', text }] });
    await run('add_slide', { masterName: '自定义' });
    await run('add_text', { text });
    await run('add_shape', { shape: 'ellipse', text });
    await run('add_table', { headers: [text], rows: [[text]] });
    await run('add_chart', { chartType: 'bar', title: text, data: [{ name: text, labels: [text], values: [1] }] });
  } else {
    await run('add_sheet', { name: text });
    await run('set_cells', { sheet: text, headers: [text], data: [[text]] });
    await run('set_formula', { cell: 'B1', formula: `"${text}"` });
    await run('set_validation', { range: 'A1', type: 'list', values: [text], prompt: text, error: text });
    await run('set_conditional_format', { range: 'A1', rule: 'containsText', values: [text] });
  }
  await run('save', {});
  const all = xml(/\.xml$/);
  for (const ch of '\0\u0008\v\f\u000e\u001f\ufffd\ufffe\uffff') expect(all).not.toContain(ch);
  expect(xml(/core\.xml$/).match(/丙𠀀丁<\/dc:(?:creator|title)>/g)).toHaveLength(kind === 'excel' ? 1 : 2);
  if (kind === 'doc') {
    const margins = [xml(/header\d*\.xml$/), xml(/footer\d*\.xml$/)];
    for (const part of [xml(/document\.xml$/), ...margins]) expect(part).toMatch(/甲.*<w:br\/>.*乙.*<w:br\/>.*丙𠀀丁/s);
    for (const part of margins) expect(part).toContain('w:jc w:val="center"');
  } else if (kind === 'ppt') expect(xml(/slide1\.xml$/)).toMatch(/甲.*<\/a:p>.*乙.*<\/a:p>.*丙𠀀丁/s);
  else expect(xml(/sharedStrings\.xml$/)).toContain('甲\n乙\n丙𠀀丁');
});
it('合并区域非首格有值时指出所有冲突格，整批不写入', async () => {
  const { run, cell, xml } = await start();
  await run('set_cells', { data: [[42]] });
  await run('merge_cells', { range: 'A1:B1' });
  await expect(run('set_cells', { data: [[42, 17]] })).rejects.toThrow(/B1/);
  await run('merge_cells', { range: 'C3:D4' });
  await expect(
    run('set_cells', {
      startRow: 2,
      startCol: 2,
      headers: ['表头'],
      data: [
        [1, 2, 0],
        [3, false, '内容'],
      ],
    }),
  ).rejects.toThrow(/D3.*C4.*D4/);
  expect([cell('B2').value, cell('B3').value, cell('C3').value]).toEqual([null, null, null]);
  await run('save', {});
  expect(xml(/sheet1\.xml$/).match(/<v>\d+<\/v>/g)).toEqual(['<v>42</v>']);
});
it('合并区域非首格为空时保留首格并照常写相邻单元格', async () => {
  const { run, cell } = await start();
  await run('merge_cells', { range: 'B2:D2' });
  await run('set_cells', { startRow: 2, startCol: 2, data: [[42, null, '', 17]] });
  expect([cell('B2').value, cell('E2').value]).toEqual([42, 17]);
});
it('初始和追加的工作表名都不能超过 31 个字符', async () => {
  const name = '表'.repeat(31);
  await expect(start('excel', 'a.xlsx', undefined, { sheetName: `${name}甲` })).rejects.toThrow(/31/);
  const { run, xml } = await start('excel', 'a.xlsx', undefined, { sheetName: name });
  await expect(run('add_sheet', { name: '季度汇总'.repeat(8) })).rejects.toThrow(/31/);
  await run('add_sheet', { name: '甲'.repeat(31) });
  await run('save', {});
  const book = xml(/workbook\.xml$/);
  expect(book.match(/<sheet /g)).toHaveLength(2);
  expect(book).toContain(name);
});
it.each([
  [png(), { width: 200 }, 200, 200],
  [sizedPng(3, 2), { width: 150 }, 150, 100],
  [sizedPng(3, 2), { height: 100 }, 150, 100],
  [sizedPng(2, 1), {}, 400, 200],
  [sizedPng(2, 1), { width: 90, height: 100 }, 90, 100],
  [png().subarray(0, 24), { width: 123 }, 123, 300],
  [png().subarray(0, 24), { height: 120 }, 400, 120],
  // 文件头里宽或高写 0 的图读不出比例，按读不出尺寸算
  [sizedPng(0, 50), {}, 400, 300],
  [sizedPng(50, 0), { height: 200 }, 400, 200],
] as const)('文档插图按指定尺寸或原图比例写入，第 %# 组', async (image, size, w, h) => {
  const { run, xml } = await start('doc', 'a.docx', undefined, {}, image);
  const readSize = vi.spyOn(signature, 'completeImageSize');
  onTestFinished(readSize.mockRestore);
  await run('add_image', { source: 'sample.png', ...size });
  expect(readSize).toHaveBeenCalledTimes('width' in size && 'height' in size ? 0 : 1);
  await run('save', {});
  const extent = xml(/document\.xml$/).match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
  expect(extent?.slice(1).map(Number)).toEqual([w * 9525, h * 9525]);
});
it.each([
  ['doc', 'add_paragraph', 'runs'],
  ['ppt', 'add_text', 'richText'],
])('%s 空富文本数组使用纯文本，有片段时优先使用富文本', async (kind, op, key) => {
  const { run, xml } = await start(kind);
  if (kind === 'ppt') await run('add_slide', {});
  await run(op, { text: '出席名单', [key]: [] });
  await run(op, { text: '不显示', [key]: [{ text: '姓名\u0001栏' }] });
  await run('save', {});
  const body = xml(/document\.xml$|slide1\.xml$/);
  expect(body).toContain('出席名单');
  expect(body).toContain('姓名栏');
  expect(body).not.toContain('不显示');
});

it('合并区域只允许首格写公式，拒绝写入时保留首格的值', async () => {
  const { run, cell, xml } = await start();
  await run('set_cells', { data: [[73], [12]] });
  await run('merge_cells', { range: 'A1:B1' });
  await run('merge_cells', { range: 'A2:B2' });
  await expect(run('set_formula', { cell: '$b$1', formula: '2+2' })).rejects.toThrow(/非首格.*B1/);
  expect(cell('A1').value).toBe(73);
  await run('set_formula', { cell: 'A2', formula: '2+2' });
  await run('save', {});
  const sheet = xml(/sheet1\.xml$/);
  expect(sheet).toContain('<c r="A1"><v>73</v></c>');
  expect(sheet).toContain('<c r="A2"><f>2+2</f></c>');
});

it('公式正文清理后为空或全是空白时保留原值', async () => {
  const { run, cell, xml } = await start();
  await run('set_cells', { data: [[73]] });
  for (const formula of ['', ' \t\n ', '\u0001']) {
    await expect(run('set_formula', { cell: 'A1', formula })).rejects.toThrow(/公式/);
    expect(cell('A1').value).toBe(73);
  }
  await run('save', {});
  expect(xml(/sheet1\.xml$/)).toContain('<v>73</v>');
});

it('条件格式把引用形状的文本和带引号的文字写成字符串，数字保持数值', async () => {
  const { run, sheetXml } = await start();
  await run('set_conditional_format', { range: 'B2:B3', rule: 'equal', values: ['A1'] });
  await run('set_conditional_format', { range: 'C1', rule: 'between', values: ['甲"乙"丙', 12] });
  await run('save', {});
  const formulas = sheetXml().match(/<formula>.*?<\/formula>/g);
  expect(formulas).toEqual(['<formula>"A1"</formula>', '<formula>"甲""乙""丙"</formula>', '<formula>12</formula>']);
});

it.each(['whole', 'decimal', 'textLength'])('%s 验证允许相等的界值，逆序时不写入', async type => {
  const { run, xml } = await start();
  await expect(run('set_validation', { range: 'A1', type, min: 10, max: 1 })).rejects.toThrow(/最小值/);
  await run('set_validation', { range: 'B1', type, min: 0, max: 0 });
  await run('save', {});
  expect(xml(/sheet1\.xml$/).match(/<formula[12]>.*?<\/formula[12]>/g)).toEqual([
    '<formula1>0</formula1>',
    '<formula2>0</formula2>',
  ]);
});

it.each([
  ['excel', 'excel_set_cells', 'data'],
  ['ppt', 'ppt_add_table', 'rows'],
])('%s 单元格只收字符串、数字、布尔和空值，执行器拒绝对象和数组', async (kind, name, key) => {
  const { run, docId, tools, cell } = await start(kind);
  if (kind === 'ppt') await run('add_slide', {});
  else await run('set_cells', { data: [['原值']] });
  const registry = makeToolRegistry(silentLogger());
  registry.register(tools.get(name)!, 'office', 'office');
  const write = (rows: unknown[][]) =>
    registry.execute(name, { docId, headers: ['表头'], [key]: rows }, toolRequest({ sessionId: 's' }));
  for (const value of [{ name: '样本' }, ['样本']]) {
    expect((await write([[2], ['首列', value]])).content).toContain(`${key}[1][1]`);
  }
  if (kind === 'excel') {
    expect([cell('A1').value, cell('A2').value, cell('A3').value]).toEqual(['原值', null, null]);
    expect(JSON.parse((await write([[], [null]])).content).message).toContain('3 行');
  }
  expect(JSON.parse((await write([['文字', 12, false, null]])).content)).toMatchObject({ success: true });
});

it.each(['pie', 'doughnut'])('%s 只接受一个系列，拒绝时不写图表', async chartType => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  const data = ['甲', '乙'].map(name => ({ name, labels: ['一月'], values: [1] }));
  await expect(run('add_chart', { chartType, data })).rejects.toThrow(/只能有一个.*系列/);
  await run('save', {});
  expect(xml(/charts\/.*\.xml$/)).toBe('');
});

it('折线图要求各系列的分类标签数量、文字和顺序相同，拒绝时不写图表', async () => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  const first = { name: '甲', labels: ['01', '02'], values: [1, 2] };
  for (const labels of [['01'], ['01', '02', '03'], ['01', '2'], ['02', '01']]) {
    const data = [first, { name: '乙', labels, values: labels.map(() => 41) }];
    await expect(run('add_chart', { chartType: 'line', data })).rejects.toThrow(/分类标签/);
  }
  await run('save', {});
  expect(xml(/charts\/.*\.xml$/)).toBe('');
});

it.each([
  'bar',
  'bar3d',
  'line',
  'pie',
  'doughnut',
  'area',
  'scatter',
])('%s 的图表缓存和内嵌数据表都保留数值零', async chartType => {
  const { run, saved, xml } = await start('ppt');
  await run('add_slide', {});
  const data = [{ name: '甲', labels: ['0', '2'], values: [0, 41] }];
  if (chartType === 'line') data.push({ name: '乙', labels: ['0', '2'], values: [41, 0] });
  await run('add_chart', { chartType, data });
  await run('save', {});
  const [book] = readZipBuffers(saved(), /\.xlsx$/);
  const [sheet] = readZipEntries(book, /sheet1\.xml$/);
  expect(sheet).toContain('<c r="B2"><v>0</v></c>');
  expect(sheet).toContain('<c r="B3"><v>41</v></c>');
  if (chartType === 'line') expect(sheet).toContain('<c r="C3"><v>0</v></c>');
  if (chartType === 'scatter') expect(sheet).toContain('<c r="A2"><v>0</v></c>');
  const chart = xml(/charts\/chart\d+\.xml$/);
  const caches = chart.match(/<c:numCache>.*?<\/c:numCache>/gs) ?? [];
  expect(caches.map(cache => cache.match(/<c:v>.*?<\/c:v>/g))).toEqual(
    (chartType === 'scatter' ? [[0, 2], data[0].values] : data.map(d => d.values)).map(values =>
      values.map(v => `<c:v>${v}</c:v>`),
    ),
  );
});

it.each([1, 2])('散点图以数值标签为横坐标，保留全部 %i 个纵轴系列', async count => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  const data = [
    { name: '甲', labels: ['-1.5', '0', '2e1'], values: [4, 9, 16] },
    { name: '乙', labels: ['-1.50', '0', '20'], values: [8, 18, 32] },
  ].slice(0, count);
  await run('add_chart', { chartType: 'scatter', data });
  await run('save', {});
  const series = xml(/charts\/chart\d+\.xml$/).match(/<c:ser>.*?<\/c:ser>/gs) ?? [];
  expect(series).toHaveLength(count);
  for (const [i, item] of series.entries()) {
    expect([...item.matchAll(/<c:v>(.*?)<\/c:v>/g)].map(m => m[1])).toEqual([
      data[i].name,
      '-1.5',
      '0',
      '20',
      ...data[i].values.map(String),
    ]);
  }
});
it('散点图要求所有系列的标签为相同的一组数值，拒绝时不写图表', async () => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  const first = { name: '甲', labels: ['0', '2'], values: [4, 9] };
  await expect(
    run('add_chart', { chartType: 'scatter', data: [{ ...first, labels: ['Infinity', '2'] }] }),
  ).rejects.toThrow(/散点图.*标签.*数值/);
  for (const labels of [['甲', '2'], ['   ', '2'], ['0', 'Infinity'], ['0', '3'], ['0'], ['0', '2', '3']]) {
    const data = [first, { name: '乙', labels, values: labels.map(() => 1) }];
    await expect(run('add_chart', { chartType: 'scatter', data })).rejects.toThrow(/散点图.*标签.*数值/);
  }
  await run('save', {});
  expect(xml(/charts\/.*\.xml$/)).toBe('');
});

it('母版和两种字体名称按 XML 属性转义，幻灯片仍使用指定母版，正文和图表只转义一次', async () => {
  const name = 'R&D<"样本">\'\u0001';
  const encoded = 'R&amp;D&lt;&quot;样本&quot;&gt;&apos;';
  const { run, xml } = await start('ppt', 'sample.pptx', undefined, { title: name, author: name });
  await run('set_master', { name, objects: [{ type: 'text', text: name }] });
  await run('add_slide', { masterName: name });
  await run('add_text', { text: name, fontFace: `常规${name}` });
  await run('add_text', { richText: [{ text: name, fontFace: `强调${name}` }] });
  await run('add_chart', { chartType: 'line', title: name, data: [{ name, labels: [name], values: [1] }] });
  await run('save', {});
  const layout = xml(/slide1\.xml\.rels$/).match(/Target="\.\.\/slideLayouts\/(slideLayout\d+)\.xml"/)![1];
  expect(xml(new RegExp(`/${layout}\\.xml$`))).toContain(`<p:cSld name="${encoded}">`);
  const slide = xml(/slide1\.xml$/);
  for (const prefix of ['常规', '强调']) expect(slide).toContain(`typeface="${prefix}${encoded}"`);
  for (const part of [slide, xml(/core\.xml$/), xml(/chart\d+\.xml$/)]) {
    expect(part).toContain(encoded);
    expect(part).not.toContain('&amp;amp;');
  }
});

it.each(['doc', 'ppt'])('%s 本机或网络图片读取期间中止，文档不含迟到的图片', async kind => {
  for (const source of ['sample.png', 'https://example.invalid/sample.png']) {
    const { run, docId, xml, controller, tools, readImage } = await start(kind);
    if (kind === 'ppt') await run('add_slide', {});
    readImage.mockImplementationOnce(async () => {
      controller.abort();
      return Buffer.from(png());
    });
    await expect(run('add_image', { source })).rejects.toMatchObject({ name: 'AbortError' });
    await callWithin(3000, tools.get(`${kind}_save`)!, { docId });
    expect(xml(/word\/document\.xml$|ppt\/slides\/slide1\.xml$/)).not.toMatch(/<w:drawing>|<p:pic>/);
  }
});
it.each([
  ['doc', 'width', 'height'],
  ['ppt', 'w', 'h'],
])('%s 显式宽高必须为有限正数，尺寸无效时不读取图片', async (kind, w, h) => {
  const { run, readImage } = await start(kind);
  if (kind === 'ppt') await run('add_slide', {});
  const source = 'sample.png';
  for (const field of [w, h])
    for (const value of [-100, 0, Infinity]) {
      await expect(run('add_image', { source, [field]: value })).rejects.toThrow(/正数/);
    }
  expect(readImage).not.toHaveBeenCalled();
  expect(await run('add_image', { source, [w]: 1, [h]: 2 })).toMatchObject({ success: true });
});

it('段落片段的高亮只收 Word 的高亮色名：照颜色写的十六进制被执行器拒掉，色名照写', async () => {
  const { run, docId, tools, xml } = await start('doc');
  const registry = makeToolRegistry(silentLogger());
  registry.register(tools.get('doc_add_paragraph')!, 'office', 'office');
  const add = (highlight: string) =>
    registry.execute(
      'doc_add_paragraph',
      { docId, runs: [{ text: '重点', highlight }] },
      toolRequest({ sessionId: 's' }),
    );
  for (const hex of ['FFFF00', '#FFFF00']) expect((await add(hex)).content).toContain('runs[0].highlight');
  expect(JSON.parse((await add('darkYellow')).content)).toMatchObject({ success: true });
  await run('save', {});
  expect(xml(/word\/document\.xml$/).match(/<w:highlight w:val="[^"]*"/g)).toEqual(['<w:highlight w:val="darkYellow"']);
});

it('Excel 的颜色收 RRGGBB 与 AARRGGBB（可带 #），按 8 位 ARGB 写；别的写法报错、不改工作簿', async () => {
  const { run, cell, doc } = await start();
  const workbook = doc as {
    getWorksheet(name: string): { properties: { tabColor?: { argb: string } } } | undefined;
    worksheets: Array<{ conditionalFormattings: Array<{ rules: Array<{ style: unknown }> }> }>;
  };
  await run('set_style', { range: 'A1', font: { color: '#ff0000' }, fill: { color: '80AbCdEf' } });
  await run('add_sheet', { name: 'B', tabColor: '123456' });
  await run('set_conditional_format', {
    range: 'A1',
    rule: 'equal',
    values: [1],
    style: { fontColor: '#00FF00', bgColor: 'ABCDEF' },
  });
  const a1 = cell('A1') as unknown as { font: { color: { argb: string } }; fill: { fgColor: { argb: string } } };
  expect([a1.font.color.argb, a1.fill.fgColor.argb]).toEqual(['FFFF0000', '80ABCDEF']);
  expect(workbook.getWorksheet('B')?.properties.tabColor).toEqual({ argb: 'FF123456' });
  expect(workbook.worksheets[0].conditionalFormattings[0].rules[0].style).toMatchObject({
    font: { color: { argb: 'FF00FF00' } },
    fill: { bgColor: { argb: 'FFABCDEF' } },
  });
  for (const color of ['red', '#12345', 'FF12345G']) {
    await expect(run('set_style', { range: 'A2', fill: { color } })).rejects.toThrow(/颜色/);
    await expect(run('set_style', { range: 'A2', font: { color } })).rejects.toThrow(/颜色/);
    await expect(run('add_sheet', { name: `C${color}`, tabColor: color })).rejects.toThrow(/颜色/);
    await expect(
      run('set_conditional_format', { range: 'A2', rule: 'equal', values: [1], style: { bgColor: color } }),
    ).rejects.toThrow(/颜色/);
  }
  const a2 = cell('A2') as unknown as { fill?: unknown; font?: unknown };
  expect([a2.fill, a2.font]).toEqual([undefined, undefined]);
  expect(workbook.worksheets[0].conditionalFormattings).toHaveLength(1);
  expect(workbook.getWorksheet('Cred')).toBeUndefined();
});

it.each<[place: string, tool: string, args: (color: string) => Record<string, unknown>]>([
  ['幻灯片背景', 'add_slide', color => ({ background: { color } })],
  ['文本框文字', 'add_text', color => ({ text: '甲', color })],
  ['富文本片段', 'add_text', color => ({ richText: [{ text: '甲', color }] })],
  ['形状填充', 'add_shape', color => ({ shape: 'rect', fill: color })],
  ['形状边线', 'add_shape', color => ({ shape: 'rect', line: { color, width: 1 } })],
  ['表头底色', 'add_table', color => ({ headers: ['甲'], rows: [['1']], headerColor: color })],
  ['表头文字', 'add_table', color => ({ headers: ['甲'], rows: [['1']], headerFontColor: color })],
  ['母版背景', 'set_master', color => ({ name: color, background: { color } })],
  ['母版文字', 'set_master', color => ({ name: color, objects: [{ type: 'text', text: '甲', color }] })],
  ['母版色块', 'set_master', color => ({ name: color, objects: [{ type: 'rect', fill: color }] })],
])('PPT 的颜色参数（%s）收 RRGGBB 与简写的 RGB，可带 #，写成六位；别的写法报错、不改文稿', async (_place, tool, args) => {
  const write = async (wrong: string[]) => {
    const { run, xml } = await start('ppt');
    await run('add_slide', {});
    for (const color of wrong) await expect(run(tool, args(color)), color).rejects.toThrow(/颜色要写成.*RRGGBB/);
    for (const color of ['a1b2c3', '#D4E5F6', '1b3', '#C5d']) await run(tool, args(color));
    await run('save', {});
    return xml(/ppt\/(slides|slideLayouts|slideMasters)\/[^/]*\.xml$/);
  };
  const saved = await write(['white', 'rgb(255,0,0)', '#12345', 'A1B2C3FF', 'accent1']);
  for (const color of ['A1B2C3', 'D4E5F6', '11BB33', 'CC55DD']) expect(saved).toContain(`<a:srgbClr val="${color}"`);
  expect(saved).toBe(await write([]));
});
