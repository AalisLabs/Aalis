import { expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { DocSessionManager } from '../../packages/plugin-office/src/session.js';
import { registerDocxTools } from '../../packages/plugin-office/src/tools/docx.js';
import { registerPdfTools } from '../../packages/plugin-office/src/tools/pdf.js';
import { registerPptTools } from '../../packages/plugin-office/src/tools/pptx.js';
import { registerExcelTools } from '../../packages/plugin-office/src/tools/xlsx.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { png } from '../fixtures/file-heads.js';
import { callWithin } from '../fixtures/tool-call.js';
import { readZipEntries } from '../fixtures/zip-entries.js';
import { deferred } from '../helpers/deferred.js';

async function start(kind = 'excel', filename: unknown = 'original.xlsx', approve = async () => {}) {
  const writes: string[] = [];
  let saved: Buffer;
  const local = {
    reach: {
      forCall: async () => ({
        at: (name: string) => name,
        require: async () => {
          await approve();
          return { allowed: true };
        },
      }),
    },
    storage: {
      local: () => ({
        readFile: async () => Buffer.from(png()),
        writeFile: async (path: string, data: Buffer) => {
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
  registerDocxTools(reg, sessions, local as never, {} as never, '示例应用');
  registerExcelTools(reg, sessions, local as never);
  registerPptTools(reg, sessions, local as never, {} as never);
  registerPdfTools(reg, sessions, local as never, {} as never, {} as never);
  const call = (name: string, args: Record<string, unknown>) => {
    const spec = tools.get(name);
    if (!spec) throw new Error(name);
    return callWithin(3000, spec, args);
  };
  const { docId } = await call(`${kind}_create`, { filename });
  const doc = sessions.require(String(docId)).doc;
  const cell = (addr: string) =>
    (
      doc as {
        worksheets: {
          getCell(addr: string): { value: unknown; dataValidation: { formulae: unknown; operator: string } };
        }[];
      }
    ).worksheets[0].getCell(addr);
  return {
    run: (name: string, args: Record<string, unknown>) => call(`${kind}_${name}`, { docId, ...args }),
    cell,
    doc,
    writes,
    xml: (name: RegExp) => readZipEntries(saved, name)[0],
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
it('PDF 第二行编码失败不应消耗第一行位置', async () => {
  const { run, doc } = await start('pdf');
  const state = doc as { cursorY: number };
  const before = state.cursorY;
  await expect(run('add_text', { text: 'OK\n中' })).rejects.toThrow();
  expect(state.cursorY).toBe(before);
});
it('PPT 添加的页数必须为整数', async () => {
  const { run, doc } = await start('ppt');
  await expect(run('add_slide', { count: 1.5 })).rejects.toThrow();
  expect((doc as { slides: unknown[] }).slides.length).toBe(0);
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
  const { run, xml } = await start();
  await run('set_conditional_format', { range: '$b$2:B4', rule: 'containsText', values: ['a"b"c'] });
  await run('save', {});
  const sheet = xml(/sheet1\.xml$/).replaceAll('&quot;', '"');
  expect(sheet).toContain('type="containsText"');
  expect(sheet).toContain('<formula>NOT(ISERROR(SEARCH("a""b""c",B2)))</formula>');
});
it.each([
  { w: -4 },
  { h: -1 },
  { slideNumber: 0 },
  { slideNumber: 1.5 },
])('幻灯片拒绝无效的尺寸或页码 %o', async args => {
  const { run } = await start('ppt');
  await run('add_slide', { count: 2 });
  await expect(run('add_text', { text: '内容', x: 12, ...args })).rejects.toThrow(
    'slideNumber' in args ? /幻灯片 .*不存在/ : /坐标必须有限/,
  );
});
it.each([
  ['red', '1 0 0 rg'],
  ['#00FF00', '0 1 0 rg'],
])('PDF 文字颜色 %s 写入对应绘图指令', async (color, command) => {
  const { run, doc } = await start('pdf');
  await run('add_text', { text: 'sample', color });
  const state = doc as { pdfDoc: { getPage(i: number): { getContentStream(): { getContentsString(): string } } } };
  expect(state.pdfDoc.getPage(0).getContentStream().getContentsString()).toContain(command);
});
it('图表工具不声称已核实数据', async () => {
  const { run } = await start();
  expect((await run('add_chart', { dataRange: 'A1', chartType: 'bar' })).message).not.toContain('准备就绪');
});
it('超过容量时逐出最久未用的文档并说明原因', () => {
  const sessions = new DocSessionManager();
  const ids = Array.from({ length: 51 }, () => sessions.create('pdf', 'a.pdf', {}));
  expect(() => sessions.require(ids[0])).toThrow(/50/);
  expect(sessions.require(ids[1]).id).toBe(ids[1]);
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

it.each([
  { startRow: 1.5 },
  { startCol: 0 },
  { startCol: 1.5 },
  { startCol: 16385 },
  { data: [['写入'], null] },
  { headers: '标题' },
])('整批拒绝非法起点、表头或行结构 %o', async options => {
  const { run, cell } = await start();
  await expect(run('set_cells', { data: [[1]], ...options })).rejects.toThrow(
    'headers' in options || 'data' in options ? /表头须为数组/ : /起始行列/,
  );
  expect(cell('A1').value).toBeNull();
});
it.each([
  { type: 'list', values: ['a,b'] },
  { type: 'list', values: [] },
  { type: 'list', values: [1] },
  { type: 'whole' },
  { type: 'decimal', min: null },
])('拒绝无法表达的候选项和空边界 %o', async options => {
  const { run } = await start();
  await expect(run('set_validation', { range: 'A1', ...options })).rejects.toThrow(
    options.type === 'list' ? /候选值/ : /边界/,
  );
});
it.each([0, 51, '2'])('拒绝超出范围或类型不符的页数 %o', async count => {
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
it.each(['excel', 'ppt', 'pdf', 'doc'])('保存 %s 时省略路径沿用创建位置，给出 null 时拒绝写入', async kind => {
  const { run, writes } = await start(kind);
  if (kind === 'ppt') await run('add_slide', {});
  await expect(run('save', { filename: null })).rejects.toThrow(/路径/);
  expect(writes).toEqual([]);
  await run('save', {});
  expect(writes).toEqual(['original.xlsx']);
});

it('段落继承文档行距与段距，显式格式只作用于该段', async () => {
  const { run, xml } = await start('doc');
  await run('set_style', { defaultFontSize: 12, defaultLineHeight: 2, defaultSpaceBefore: 3, defaultSpaceAfter: 4 });
  await run('add_paragraph', { text: '默认' });
  await run('add_paragraph', {
    runs: [{ text: '单独设置' }],
    lineHeight: 1,
    spacing: { before: 1, after: 2 },
    firstLineIndentChars: 2,
  });
  await run('save', {});
  const [first, second] = xml(/^word\/document\.xml$/)
    .split('<w:p>')
    .slice(1);
  for (const attr of ['w:line="480"', 'w:before="60"', 'w:after="80"', '默认']) expect(first).toContain(attr);
  for (const attr of ['w:line="240"', 'w:before="20"', 'w:after="40"', 'w:firstLine="480"', '单独设置'])
    expect(second).toContain(attr);
});

it('幻灯片右下越界的文字框向内平移，保留宽高', async () => {
  const { run, doc, xml } = await start('ppt');
  const { slideW, slideH } = doc as { slideW: number; slideH: number };
  await run('add_slide', {});
  await run('add_text', { text: '正文', x: slideW, y: slideH, w: 2, h: 1 });
  await run('save', {});
  const slide = xml(/^ppt\/slides\/slide1\.xml$/);
  // 文档坐标系每英寸有 914400 个单位。
  expect(slide).toContain(`x="${Math.round((slideW - 2) * 914400)}" y="${Math.round((slideH - 1) * 914400)}"`);
  expect(slide).toContain('cx="1828800" cy="914400"');
});

it('写入数字与布尔值时单元格保留原类型', async () => {
  const { run, cell } = await start();
  await run('set_cells', { data: [[0, false]] });
  expect([cell('A1').value, cell('B1').value]).toEqual([0, false]);
});

it('区域样式修改范围内的每一行和每一列', async () => {
  const { run, doc } = await start();
  await run('set_style', { range: 'D4:B2', columnWidth: 22, rowHeight: 31 });
  await run('set_style', { range: 'B2', font: { bold: true } });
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
it('表格后项无法写入时保留原值，不写入表头与首行', async () => {
  const { run, cell } = await start();
  await run('set_cells', { data: [['原值']] });
  await expect(run('set_cells', { headers: ['表头'], data: [[2], ['首列', { toString: 0 }]] })).rejects.toThrow();
  await expect(run('set_cells', { headers: ['表头', null], data: [] })).rejects.toThrow();
  expect([cell('A1').value, cell('A2').value, cell('A3').value]).toEqual(['原值', null, null]);
  expect((await run('set_cells', { headers: ['表头'], data: [[], [null]] })).message).toContain('3 行');
});
it('列表后项类型错误时不追加首项', async () => {
  const { run, doc } = await start('doc');
  const { state } = doc as { state: { sections: unknown[] } };
  const before = state.sections.length;
  await expect(run('add_list', { items: ['首项', null] })).rejects.toThrow();
  await expect(run('add_list', { items: '非法列表' })).rejects.toThrow(/数组/);
  await run('add_list', { items: ['第一行\r\n第二行'] });
  expect(state.sections).toHaveLength(before + 1);
});
it.each([
  ['excel', 'set_cells', { data: [['迟到']] }],
  ['ppt', 'add_slide', {}],
  ['doc', 'add_list', { items: ['迟到'] }],
  ['pdf', 'add_page', {}],
] as const)('保存 %s 等待许可期间拒绝编辑与重复保存，成功后释放会话', async (kind, op, args) => {
  const entered = deferred(),
    release = deferred();
  const { run, writes } = await start(kind, 'sample', async () => {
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
it.each(['XFE1', 'A0', 'A1:B1048577', 'A1:B1:C1', ['A1']])('条件格式拒绝非法区域 %s 且不留下规则', async range => {
  const { run, xml } = await start();
  await expect(run('set_conditional_format', { range, rule: 'greaterThan', values: [1] })).rejects.toThrow(/地址|区域/);
  await run('set_conditional_format', { range: 'A1:XFD1048576', rule: 'greaterThan', values: [2] });
  await run('save', {});
  const sheet = xml(/sheet1\.xml$/);
  expect(sheet).toContain('sqref="A1:XFD1048576"');
  expect(sheet.match(/<cfRule /g)).toHaveLength(1);
});
it('幻灯片短表保留指定位置，含表头的多行表按高度向上移', async () => {
  const { run, xml } = await start('ppt');
  await run('add_slide', {});
  const { position } = await run('add_table', { rows: [['A']], y: 4 });
  expect(position).toMatchObject({ y: 4 });
  const tall = await run('add_table', { headers: ['标题'], rows: Array(9).fill(['A']), y: 4 });
  expect((tall.position as { y: number }).y).toBeCloseTo(5.63 - 10 * (12 / 72 + 0.1));
  const large = await run('add_table', { rows: [['A'], ['B']], fontSize: 60, y: 4 });
  expect((large.position as { y: number }).y).toBeLessThan(4);
  await run('save', {});
  const savedY = Number(xml(/slides\/slide1\.xml$/).match(/<p:xfrm><a:off x="\d+" y="(\d+)"/)?.[1]) / 914400;
  expect(savedY).toBe(4);
});
it.each(['doc', 'excel', 'ppt', 'pdf'])('创建 %s 拒绝空白和非字符串文件名', async kind => {
  for (const name of ['', '  ', ['file'], null]) await expect(start(kind, name)).rejects.toThrow(/路径/);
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
  const { run } = await start('pdf');
  const edit = run('add_text', { text: 'text' });
  const saving = run('save', {});
  await expect(edit).rejects.toThrow(/保存/);
  await saving;
});

it('表格只给表头加粗，空值写为空文本', async () => {
  const { run, doc, cell } = await start();
  await run('set_cells', { headers: ['表头'], data: [[null]] });
  const sheet = (doc as { worksheets: { getRow(n: number): { font?: { bold?: boolean } } }[] }).worksheets[0];
  expect(sheet.getRow(1).font?.bold).toBe(true);
  expect(sheet.getRow(2).font?.bold).toBeUndefined();
  expect(cell('A2').value).toBe('');
});
