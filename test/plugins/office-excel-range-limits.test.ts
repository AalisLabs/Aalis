import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { DocSessionManager } from '../../packages/plugin-office/src/session.js';
import { registerExcelTools } from '../../packages/plugin-office/src/tools/xlsx.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { callWithin } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 按区域逐格处理的 Excel 工具全程同步：区域不设上限时 "A1:XFD1048576" 要建 170 亿个单元格，占住整个进程直到内存耗尽。
// 区域先按 Excel 自身的行列上限校验，再限单次处理的格数。
// ════════════════════════════════════════════════════════════

interface Sheet {
  getCell(address: string): {
    isMerged: boolean;
    master: { address: string };
    font: { bold?: boolean };
    dataValidation?: { type: string };
  };
  getColumn(column: string): { width?: number };
  getRow(row: number): { height?: number };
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
    {} as never,
  );
  const tool = (name: string) => {
    const found = tools.get(name);
    if (!found) throw new Error(`${name} 未注册`);
    return found;
  };
  const { docId } = await callWithin(1000, tool('excel_create'), { filename: 'a.xlsx' });
  const book = () => sessions.require(String(docId)).doc as Book;
  const sheet = () => book().worksheets[0];
  return { tool, docId, sheet, book };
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

  it('两角写反的区域（B3:A2）三个工具都按同一块区域 A2:B3 处理；列宽、行高设在它的左上角', async () => {
    const { tool, docId, sheet } = await workbook();
    await callWithin(1000, tool('excel_set_style'), {
      docId,
      range: 'B3:A2',
      font: { bold: true },
      columnWidth: 20,
      rowHeight: 30,
    });
    expect(sheet().getColumn('A').width).toBe(20);
    expect(sheet().getColumn('B').width).toBeUndefined();
    expect(sheet().getRow(2).height).toBe(30);
    expect(sheet().getRow(3).height).toBeUndefined();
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
