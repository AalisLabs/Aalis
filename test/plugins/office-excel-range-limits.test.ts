import { describe, expect, it, vi } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { DocSessionManager } from '../../packages/plugin-office/src/session.js';
import { registerExcelTools } from '../../packages/plugin-office/src/tools/xlsx.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';
import { callWithin } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 按区域逐格处理的 Excel 工具全程同步：区域不设上限时 "A1:XFD1048576" 要建 170 亿个单元格，占住整个进程直到内存耗尽。
// 区域先按 Excel 自身的行列上限校验，再限单次处理的格数。单次的上限挡不住一次次累积，往工作簿里写格的工具另按打开的
// 工作簿合计的格数把关：从 A1 起算，空着的格也算（保存时库要逐格走过）。文档会话是全局的，分在几本里写同样累积。
// ════════════════════════════════════════════════════════════

interface Sheet {
  getCell(address: string): {
    isMerged: boolean;
    master: { address: string };
    font: { bold?: boolean };
    dataValidation?: { type: string };
    value: unknown;
  };
  getColumn(column: string): { width?: number };
  getRow(row: number): { height?: number };
  findRow(row: number): unknown;
}

interface Book {
  worksheets: Sheet[];
  xlsx: { writeBuffer(): Promise<unknown> };
}

async function workbook() {
  const tools = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  const sessions = new DocSessionManager();
  registerExcelTools(
    stubBoundTools({ onRegister: tool => tools.set(tool.definition.function.name, tool) }),
    sessions,
    localDeps('/w'),
  );
  const tool = (name: string) => {
    const found = tools.get(name);
    if (!found) throw new Error(`${name} 未注册`);
    return found;
  };
  /** 在同一份文档会话里另建一本，交回它的 docId */
  const create = async () => String((await callWithin(1000, tool('excel_create'), { filename: 'a.xlsx' })).docId);
  const docId = await create();
  const book = () => sessions.require(docId).doc as Book;
  const sheet = () => book().worksheets[0];
  return { tool, docId, sheet, book, sessions, create };
}

type Oversize = (range: string, cells: number) => string;

const batchable: Oversize = (range, cells) => `区域 ${range} 有 ${cells} 格，超过单次上限 100000 格，请分批处理`;

/** 工具名、其余参数、区域过大时的报错：逐格设置的可以分批；合并要一整块合成，分批合出来是几块小的 */
const RANGE_TOOLS: [string, Record<string, unknown>, Oversize][] = [
  ['excel_set_style', { font: { bold: true } }, batchable],
  ['excel_set_validation', { type: 'list', values: ['a', 'b'] }, batchable],
  ['excel_merge_cells', {}, (range, cells) => `区域 ${range} 过大：有 ${cells} 格，合并最多 100000 格`],
];

describe('Excel 区域工具限规模', () => {
  it.each(RANGE_TOOLS)('%s：整表区域当场报错，不逐格处理', async (name, extra, oversize) => {
    const { tool, docId } = await workbook();
    await expect(callWithin(1000, tool(name), { docId, range: 'A1:XFD1048576', ...extra })).rejects.toThrow(
      oversize('A1:XFD1048576', 17179869184),
    );
  });

  it.each(RANGE_TOOLS)('%s：单次最多 100000 格', async (name, extra, oversize) => {
    const { tool, docId } = await workbook();
    await expect(callWithin(1000, tool(name), { docId, range: 'A1:J10001', ...extra })).rejects.toThrow(
      oversize('A1:J10001', 100010),
    );
    expect(await callWithin(1000, tool(name), { docId, range: 'A1:J10000', ...extra })).toMatchObject({
      success: true,
    });
  });

  it.each(
    RANGE_TOOLS.flatMap(([name, extra]) =>
      ['A0', 'A1048577', 'XFE1', 'A1:A1048577'].map(range => [name, range, extra] as const),
    ),
  )('%s：超出 Excel 行列上限的地址 %s 报错', async (name, range, extra) => {
    const { tool, docId } = await workbook();
    await expect(callWithin(1000, tool(name), { docId, range, ...extra })).rejects.toThrow(
      /^单元格地址超出 Excel 的范围（行 1–1048576，列 A–XFD）: /,
    );
  });

  it.each(RANGE_TOOLS)('%s：多于一个冒号的区域（A1:B2:C3）报错，工作表不动', async (name, extra) => {
    const { tool, docId, sheet } = await workbook();
    await expect(callWithin(1000, tool(name), { docId, range: 'A1:B2:C3', ...extra })).rejects.toThrow(
      '无效的区域: A1:B2:C3',
    );
    expect(sheet().getCell('A1').isMerged).toBe(false);
    expect(sheet().getCell('A1').font).toBeUndefined();
    expect(sheet().getCell('A1').dataValidation).toBeUndefined();
  });

  it('上限以内的区域照常处理：绝对引用的 $、小写的列字母、单个格', async () => {
    const { tool, docId, sheet } = await workbook();
    await callWithin(1000, tool('excel_merge_cells'), { docId, range: '$A$1:$D$1' });
    expect(sheet().getCell('D1').isMerged).toBe(true);
    expect(sheet().getCell('D1').master.address).toBe('A1');

    await callWithin(1000, tool('excel_merge_cells'), { docId, range: 'a5:c5' });
    expect(sheet().getCell('C5').master.address).toBe('A5');

    await callWithin(1000, tool('excel_set_style'), { docId, range: 'A2:B3', font: { bold: true } });
    expect(sheet().getCell('B3').font.bold).toBe(true);
    expect(sheet().getCell('C3').font).toBeUndefined();

    await callWithin(1000, tool('excel_set_style'), { docId, range: '$C$3', font: { bold: true } });
    expect(sheet().getCell('C3').font.bold).toBe(true);
  });

  it('两角写反的区域（B3:A2）三个工具都按同一块区域 A2:B3 处理，列宽和行高作用于整个区域', async () => {
    const { tool, docId, sheet } = await workbook();
    await callWithin(1000, tool('excel_set_style'), {
      docId,
      range: 'B3:A2',
      font: { bold: true },
      columnWidth: 20,
      rowHeight: 30,
    });
    expect(sheet().getColumn('A').width).toBe(20);
    expect(sheet().getColumn('B').width).toBe(20);
    expect(sheet().getRow(2).height).toBe(30);
    expect(sheet().getRow(3).height).toBe(30);
    await callWithin(1000, tool('excel_set_validation'), { docId, range: 'B3:A2', type: 'list', values: ['a', 'b'] });
    for (const address of ['A2', 'B2', 'A3', 'B3']) {
      expect(sheet().getCell(address).font).toMatchObject({ bold: true });
      expect(sheet().getCell(address).dataValidation).toMatchObject({ type: 'list' });
    }
    expect(sheet().getCell('C3').dataValidation).toBeUndefined();

    await callWithin(1000, tool('excel_merge_cells'), { docId, range: 'B3:A2' });
    expect(sheet().getCell('B3').master.address).toBe('A2');
  });

  it('excel_set_validation 最多设到 XFC 列：碰到最后一列 XFD 的区域报错、不改工作簿，工作簿照常保存', async () => {
    const { tool, docId, sheet, book } = await workbook();
    const list = { type: 'list', values: ['a', 'b'] };
    for (const range of ['XFD1', 'XFC2:XFD3', 'A4:XFD4']) {
      await expect(callWithin(1000, tool('excel_set_validation'), { docId, range, ...list })).rejects.toThrow(
        `数据验证的区域超出可设的范围（列 A–XFC）: ${range}`,
      );
    }
    for (const address of ['XFD1', 'XFC2', 'A4']) expect(sheet().getCell(address).dataValidation).toBeUndefined();

    await callWithin(1000, tool('excel_set_validation'), { docId, range: 'XFC1:XFC2', ...list });
    expect(sheet().getCell('XFC2').dataValidation).toMatchObject({ type: 'list' });
    await expect(book().xlsx.writeBuffer()).resolves.toBeDefined();
  });
});

const TOO_BIG =
  '打开的工作簿过大：写入后合计超过 1000000 格（各本从 A1 起算，空着的格也算），没有写入；请先保存一些工作簿（保存后释放）再写';

/** 先铺到 999424 格：XFD1:XFD61 只有 61 格，每行从 A 列算到 XFD，按 61 × 16384 算 */
async function nearlyFull() {
  const book = await workbook();
  await callWithin(1000, book.tool('excel_set_style'), {
    docId: book.docId,
    range: 'XFD1:XFD61',
    font: { bold: true },
  });
  return book;
}

describe('Excel 打开的工作簿合计限规模', () => {
  it.each(RANGE_TOOLS)('%s：区域每行算到右边界，正好 1000000 格收下，多一列报错、不改工作簿', async (name, extra) => {
    const { tool, docId, sheet } = await nearlyFull();
    // 余 576：第 62、63 两行各写到 KC 列（第 289 列）是 578，超出；各写到 KB 列（第 288 列）是 576，正好
    await expect(callWithin(1000, tool(name), { docId, range: 'A62:KC63', ...extra })).rejects.toThrow(TOO_BIG);
    expect(sheet().findRow(62)).toBeUndefined();
    expect(await callWithin(1000, tool(name), { docId, range: 'A62:KB63', ...extra })).toMatchObject({ success: true });
  });

  it('excel_set_formula 按它写的那一格算到这一行，地址与区域工具同一写法（列字母不分大小写）', async () => {
    const { tool, docId, sheet } = await nearlyFull();
    // 余 576：VE 是第 577 列，VD 是第 576 列
    await expect(callWithin(1000, tool('excel_set_formula'), { docId, cell: 'VE62', formula: '1+1' })).rejects.toThrow(
      TOO_BIG,
    );
    expect(sheet().findRow(62)).toBeUndefined();
    await callWithin(1000, tool('excel_set_formula'), { docId, cell: 'vd62', formula: '1+1' });
    expect(sheet().getCell('VD62').value).toEqual({ formula: '1+1' });
    for (const cell of ['A0', 'A1048577', 'XFE1']) {
      await expect(callWithin(1000, tool('excel_set_formula'), { docId, cell, formula: '1+1' })).rejects.toThrow(
        /^单元格地址超出 Excel 的范围（行 1–1048576，列 A–XFD）: /,
      );
    }
  });

  it('改已有的格不另算：铺满之后照样能改、能合并已有的格', async () => {
    const { tool, docId } = await nearlyFull();
    await callWithin(1000, tool('excel_set_style'), { docId, range: 'A62:VD62', font: { bold: true } });
    for (const [name, args] of [
      ['excel_set_style', { range: 'XFD1:XFD61', font: { italic: true } }],
      ['excel_set_validation', { range: 'A1:B2', type: 'list', values: ['a'] }],
      ['excel_merge_cells', { range: 'C62:D62' }],
      ['excel_set_cells', { startRow: 61, data: [[1, 2]], headers: ['h'] }],
      ['excel_set_formula', { cell: 'VD62', formula: '1+1' }],
    ] as const) {
      expect(await callWithin(1000, tool(name), { docId, ...args }), name).toMatchObject({ success: true });
    }
  });

  it('excel_set_cells 按每行实际写到的列算：表头单占一行，空行算一格', async () => {
    const { tool, docId, sheet } = await nearlyFull();
    const setCells = (args: Record<string, unknown>) => callWithin(1000, tool('excel_set_cells'), { docId, ...args });
    const row = (n: number) => Array.from({ length: n }, (_, i) => i);
    // 余 576：第 62 行 500 格、第 63 行 1 格，合计 501；按最宽的一行算每行是 1000，会超出
    expect(await setCells({ startRow: 62, data: [row(500), row(1)] })).toMatchObject({ success: true });
    // 余 75：表头占第 64 行（1 格），数据在第 65 行（75 格），合计 76，超出；把数据算进表头那一行是 75，会漏过
    await expect(setCells({ startRow: 64, headers: ['h'], data: [row(75)] })).rejects.toThrow(TOO_BIG);
    expect(sheet().findRow(64)).toBeUndefined();
    // 第 64 行空着（1 格），第 65 行从第 50 列写到第 74 列（74 格），正好 75
    expect(await setCells({ startRow: 64, startCol: 50, data: [[], row(25)] })).toMatchObject({ success: true });
  });

  it('空行也算一格：空工作簿写在第 1000000 行收下，写在第 1000001 行与更远的行当场报错', async () => {
    const { tool, docId } = await workbook();
    for (const startRow of [1_000_001, 2_000_000_000]) {
      await expect(callWithin(1000, tool('excel_set_cells'), { docId, startRow, data: [[1]] })).rejects.toThrow(
        TOO_BIG,
      );
    }
    expect(await callWithin(1000, tool('excel_set_cells'), { docId, startRow: 1_000_000, data: [[1]] })).toMatchObject({
      success: true,
    });
  });

  it('一本按各张表合计，一次写入只算在它写的那张表上', async () => {
    const { tool, docId } = await workbook();
    await callWithin(1000, tool('excel_set_style'), { docId, range: 'A1:A100000', font: { bold: true } });
    await callWithin(1000, tool('excel_add_sheet'), { docId, name: 'B' });
    // 100000 + 54 × 16384 = 984736；把 B 的写入也算到第一张表的前 54 行上会超出
    expect(
      await callWithin(1000, tool('excel_set_style'), { docId, sheet: 'B', range: 'XFD1:XFD54', font: { bold: true } }),
    ).toMatchObject({ success: true });
    await expect(
      callWithin(1000, tool('excel_set_style'), { docId, sheet: 'B', range: 'XFD55', font: { bold: true } }),
    ).rejects.toThrow(TOO_BIG);
  });

  it('各本合计（开着的别类文档不算）：一本铺到 999424 格，另一本最多再写 576 格，多一格报错、不改那本', async () => {
    const { tool, create, sessions } = await nearlyFull();
    const other = await create();
    sessions.create('docx', 'zz.docx', {});
    const style = (range: string) =>
      callWithin(1000, tool('excel_set_style'), { docId: other, range, font: { bold: true } });
    await expect(style('A1:VE1')).rejects.toThrow(TOO_BIG);
    expect((sessions.require(other).doc as Book).worksheets[0].findRow(1)).toBeUndefined();
    expect(await style('A1:VD1')).toMatchObject({ success: true });
  });

  // 合计按还开着的会话算：一本铺到 999424 格，第三本写 576 格把合计写满，这时第二本一格也写不进；第三本关掉之后，第二本
  // 正好写得下它空出的 576 格，铺满的那本照旧占着，再多一格不行
  it.each([
    ['保存（释放会话）', async ({ sessions }: Opened, third: string) => sessions.remove(third)],
    [
      '30 分钟没动过期',
      async ({ tool, docId }: Opened, _third: string, second: string) => {
        vi.advanceTimersByTime(29 * 60 * 1000);
        for (const id of [docId, second]) await callWithin(1000, tool('excel_add_sheet'), { docId: id, name: 'zz' });
        vi.advanceTimersByTime(60 * 1000);
      },
    ],
    [
      '超过 50 份时作为最久没动的被逐出',
      async ({ tool, docId, create }: Opened, _third: string, second: string) => {
        for (const id of [docId, second]) await callWithin(1000, tool('excel_add_sheet'), { docId: id, name: 'zz' });
        for (let i = 0; i < 48; i++) await create();
      },
    ],
  ])('关掉的一本空出它占的格，不多不少：%s', async (_, close) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const opened = await nearlyFull();
      const { tool, create, sessions } = opened;
      const second = await create();
      const third = await create();
      const style = (docId: string, range: string) =>
        callWithin(1000, tool('excel_set_style'), { docId, range, font: { bold: true } });
      expect(await style(third, 'A1:VD1')).toMatchObject({ success: true });
      await expect(style(second, 'A1')).rejects.toThrow(TOO_BIG);

      await close(opened, third, second);
      expect(() => sessions.require(third)).toThrow('文档不存在或已过期');
      await expect(style(second, 'A1:VE1')).rejects.toThrow(TOO_BIG);
      expect(await style(second, 'A1:VD1')).toMatchObject({ success: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

type Opened = Awaited<ReturnType<typeof workbook>>;
