import type { BoundTools } from '@aalis/api-tools';
import ExcelJS from 'exceljs';
import type { DocSessionManager } from '../session.js';
import {
  approveSave,
  type CellValue,
  cellRow,
  documentPath,
  hexColor,
  type OfficeLocal,
  saveParameters,
  xmlText,
} from '../utils.js';

/** 列字母转数字 A→1, B→2, ..., Z→26, AA→27 */
function colToNum(col: string): number {
  let n = 0;
  for (const ch of col.toUpperCase()) {
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n;
}

/** Excel 工作表的行列上限：1048576 行，16384 列（XFD） */
const MAX_ROW = 1_048_576;
const MAX_COL = 16_384;
/**
 * 按区域逐格处理时单次的格数上限。逐格处理全程同步，整表区域有 170 亿格，不设上限时占住整个进程直到内存耗尽。
 * 10 万格约是 100 列 × 1000 行，本机实测全套样式约 50 毫秒、堆增约 90 MB，保存约 0.5 秒；100 万格堆增约 670 MB
 */
const MAX_RANGE_CELLS = 100_000;
/**
 * 打开的工作簿合计的格数上限，挡单次上限挡不住的一次次累积。文档会话是全局的，分在几本里写同样累积，所以按开着的各本合计，
 * 一本的上限随之在内。每本从 A1 起算：每张表从第 1 行数到最后一行，每行从 A 列数到这一行最后一格，空着的格也算，空行算一格。
 * ExcelJS 保存时就是这样逐行逐格走过去的，空着的也要走：10 万行各在 XFD 列写一格，只有 10 万格，保存要走 16 亿步，本机实测
 * 近一分钟。取单次上限的十倍，分批处理有余地；100 万格全套样式本机实测：建好时堆约 620 MB，保存约 5 秒、写出时堆约 1 GB
 */
const MAX_OPEN_CELLS = 1_000_000;

/** 解析单元格地址 "A1" → { row: 1, col: 1 }，认绝对引用的 $（"$A$1"），行列须在 Excel 的上限内 */
function parseAddr(addr: string): { row: number; col: number } {
  const m = addr.match(/^\$?([A-Za-z]+)\$?(\d+)$/);
  if (!m) throw new Error(`无效的单元格地址：${addr}`);
  const col = colToNum(m[1]);
  const row = parseInt(m[2], 10);
  if (row < 1 || row > MAX_ROW || col > MAX_COL) {
    throw new Error(`单元格地址超出 Excel 的范围（行 1–${MAX_ROW}，列 A–XFD）：${addr}`);
  }
  return { col, row };
}

/** 区域可以只写一格。条件格式只记录区域，校验两端地址即可。 */
function rangeEnds(range: string) {
  const [first, last, ...extra] = range.split(':');
  if (extra.length > 0) throw new Error(`无效的区域：${range}`);
  const a = parseAddr(first);
  return { a, b: last === undefined ? a : parseAddr(last) };
}

/** 逐格操作先取左上角和右下角，再限制格数。设置可以分批，合并必须整块执行。 */
function parseRange(
  books: ExcelJS.Workbook[],
  ws: ExcelJS.Worksheet,
  range: string,
  use: 'style' | 'validation' | 'merge',
) {
  const { a, b } = rangeEnds(range);
  const start = { row: Math.min(a.row, b.row), col: Math.min(a.col, b.col) };
  const end = { row: Math.max(a.row, b.row), col: Math.max(a.col, b.col) };
  const cells = (end.row - start.row + 1) * (end.col - start.col + 1);
  if (cells > MAX_RANGE_CELLS) {
    throw new Error(
      use === 'merge'
        ? `区域 ${range} 过大：有 ${cells} 格，合并最多 ${MAX_RANGE_CELLS} 格`
        : `区域 ${range} 有 ${cells} 格，超过单次上限 ${MAX_RANGE_CELLS} 格，请分批处理`,
    );
  }
  // 保存时向右合并数据验证需要读下一列，XFD 右边没有列。
  if (use === 'validation' && end.col === MAX_COL)
    throw new Error(`数据验证的区域超出可设的范围（列 A–XFC）：${range}`);
  checkOpenCells(books, ws, start.row, Array<number>(end.row - start.row + 1).fill(end.col));
  return { start, end };
}

function forEachCell(
  books: ExcelJS.Workbook[],
  ws: ExcelJS.Worksheet,
  range: string,
  use: 'style' | 'validation',
  apply: (cell: ExcelJS.Cell) => void,
) {
  const bounds = parseRange(books, ws, range, use);
  for (let r = bounds.start.row; r <= bounds.end.row; r++) {
    for (let c = bounds.start.col; c <= bounds.end.col; c++) apply(ws.getCell(r, c));
  }
  return bounds;
}

/**
 * 写入之前按打开的工作簿 books（ws 所在的一本在内）合计的格数把关（算法见 MAX_OPEN_CELLS），超过上限就抛错，什么都不写。
 * 这次写在 ws 上，从第 top 行起逐行写到 lastCols 里的那一列（0 是这一行不写格）；已有的格再写不另算。数到超过上限即停
 */
function checkOpenCells(books: ExcelJS.Workbook[], ws: ExcelJS.Worksheet, top: number, lastCols: number[]): void {
  let cells = 0;
  for (const sheet of books.flatMap(book => book.worksheets)) {
    const target = sheet === ws;
    const rows = target ? Math.max(sheet.rowCount, top + lastCols.length - 1) : sheet.rowCount;
    for (let r = 1; r <= rows; r++) {
      // 只在 top 及以下取 lastCols：负的下标按字符串键查，写在第 100 万行时本机实测这一步要 0.3 秒，按下标取是几毫秒
      const written = target && r >= top ? (lastCols[r - top] ?? 0) : 0;
      cells += Math.max(1, sheet.findRow(r)?.cellCount ?? 0, written);
      if (cells > MAX_OPEN_CELLS) {
        throw new Error(
          `打开的工作簿过大：写入后合计超过 ${MAX_OPEN_CELLS} 格（各本从 A1 起算，空着的格也算），没有写入；请先保存一些工作簿（保存后释放）再写`,
        );
      }
    }
  }
}

// 合并区域的非首格会把赋值转给首格。只查已有格，失败时不创建行和单元格。
function mergedChild(row: ExcelJS.Row | undefined, col: number) {
  const cell = row?.findCell(col);
  return cell?.type === ExcelJS.ValueType.Merge ? cell.address : undefined;
}

function formulaText(text: string) {
  return xmlText(text).replaceAll('"', '""');
}

function worksheetName(name: string): string {
  if (name.length > 31) throw new Error('工作表名最多 31 个字符');
  return xmlText(name);
}

/** 颜色参数的写法，各个颜色参数的说明共用 */
const COLOR_FORMAT = '十六进制 RRGGBB（如 "4472C4"）或带透明度的 AARRGGBB，可带 #';

/**
 * ExcelJS 把 argb 原样写进 rgb 属性，OOXML 要 8 位十六进制（透明度在前）。收 RRGGBB 与 AARRGGBB（可带 #），交回大写的
 * AARRGGBB，六位的补上不透明的 FF；别的写法报错
 */
function argb(color: string): string {
  const hex = hexColor(color, /^([0-9A-F]{6}|[0-9A-F]{8})$/, COLOR_FORMAT);
  return hex.length === 6 ? `FF${hex}` : hex;
}

/**
 * Excel 数据验证的长度上限（字符数）：下拉列表的候选值连同分隔的逗号 255，输入提示 255，出错提示 225。超了 Excel 打开时报
 * 内容无法读取、删掉这条验证，所以超了就报错，写明哪一项超了多少
 */
function checkValidationLength(label: string, text: string, max: number) {
  if (text.length > max) {
    throw new Error(`${label}有 ${text.length} 个字符，超过 Excel 的上限 ${max}，多了 ${text.length - max} 个`);
  }
}

export function registerExcelTools(tools: BoundTools, sessions: DocSessionManager, local: OfficeLocal) {
  const openBooks = () => sessions.docs('xlsx') as ExcelJS.Workbook[];
  function worksheet(args: Record<string, unknown>, showName = false) {
    const { docId, sheet } = args as { docId: string; sheet?: string };
    const wb = sessions.require(docId, 'xlsx').doc as ExcelJS.Workbook;
    const ws = sheet ? wb.getWorksheet(xmlText(sheet)) : wb.worksheets[0];
    if (!ws) throw new Error(showName ? `工作表不存在：${sheet}` : '工作表不存在');
    return ws;
  }
  // ---- excel_create ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_create',
        description:
          '创建一个新的 Excel 工作簿会话，返回 docId。默认创建一个空 Sheet。该 docId 全局共享，子代理直接用任务指令里给的 docId，不另建。',
        parameters: {
          type: 'object',
          properties: {
            filename: {
              type: 'string',
              description: '保存到哪：文件名或相对当前目录的路径（如 data.xlsx），或绝对路径',
            },
            sheetName: { type: 'string', description: '初始工作表名，默认 "Sheet1"' },
            author: { type: 'string', description: '作者' },
          },
          required: ['filename'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args, callCtx) {
      const { filename, author, sheetName } = args as { filename: string; author?: string; sheetName?: string };
      const path = documentPath(await local.reach.forCall(callCtx), filename);
      const wb = new ExcelJS.Workbook();
      if (author) wb.creator = xmlText(author);
      wb.created = new Date();
      wb.addWorksheet(worksheetName(sheetName || 'Sheet1'));
      const docId = sessions.create('xlsx', path, wb);
      return JSON.stringify({ docId, filename, message: `Excel 工作簿已创建` });
    },
  });

  // ---- excel_add_sheet ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_add_sheet',
        description: '向 Excel 工作簿添加新的工作表。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            name: { type: 'string', description: '工作表名称' },
            tabColor: { type: 'string', description: `标签颜色：${COLOR_FORMAT}` },
          },
          required: ['docId', 'name'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const { docId, name, tabColor } = args as { docId: string; name: string; tabColor?: string };
      const wb = sessions.require(docId, 'xlsx').doc as ExcelJS.Workbook;
      const opts: Partial<ExcelJS.AddWorksheetOptions> = {};
      if (tabColor) opts.properties = { tabColor: { argb: argb(tabColor) } };
      const sheet = wb.addWorksheet(worksheetName(name), opts);
      return JSON.stringify({ success: true, message: `工作表「${sheet.name}」已添加` });
    },
  });

  // ---- excel_set_cells ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_set_cells',
        description: '向 Excel 工作表写入数据。支持批量设置单元格值。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称，默认第一个工作表' },
            startRow: { type: 'integer', description: '起始行号（从 1 开始），默认 1' },
            startCol: { type: 'integer', description: '起始列号（从 1 开始），默认 1' },
            data: {
              type: 'array',
              description: '二维数据数组，行→列',
              items: cellRow,
            },
            headers: {
              type: 'array',
              description: '表头行（使用后 data 从下一行开始）',
              items: { type: 'string' },
            },
          },
          required: ['docId', 'data'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const ws = worksheet(args, true);

      type Cells = { startRow?: number; startCol?: number; headers?: string[]; data: CellValue[][] };
      const { startRow = 1, startCol = 1, headers, data } = args as Cells;
      if (startRow < 1 || startCol < 1 || startCol > MAX_COL) throw new Error('起始行列必须是有效的正整数');
      const rows = headers ? [headers, ...data] : data;
      const lastCols = rows.map(cells => cells.length && startCol + cells.length - 1);
      if (lastCols.some(col => col > MAX_COL)) throw new Error('写入超出最后一列 XFD');
      checkOpenCells(openBooks(), ws, startRow, lastCols);

      const conflicts: string[] = [];
      const values = rows.map((row, r) => {
        const existing = ws.findRow(startRow + r);
        return row.map((v, c) => {
          const address = mergedChild(existing, startCol + c);
          if (address) {
            if (v != null && v !== '') conflicts.push(address);
            return undefined;
          }
          return typeof v === 'string' ? xmlText(v) : (v ?? '');
        });
      });
      if (conflicts.length) throw new Error(`不能写入合并区域的非首格：${conflicts.join('、')}`);
      values.forEach((cells, index) => {
        const row = ws.getRow(startRow + index);
        cells.forEach((value, i) => {
          if (value === undefined) return;
          const cell = row.getCell(startCol + i);
          cell.value = value;
          if (headers && index === 0) cell.font = { ...cell.font, bold: true };
        });
      });

      return JSON.stringify({ success: true, message: `已写入 ${lastCols.length} 行数据` });
    },
  });

  // ---- excel_merge_cells ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_merge_cells',
        description: '合并 Excel 单元格区域。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称' },
            range: { type: 'string', description: '合并范围，如 "A1:D1"' },
          },
          required: ['docId', 'range'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const ws = worksheet(args);
      const range = args.range as string;
      const { start, end } = parseRange(openBooks(), ws, range, 'merge');
      ws.mergeCells(start.row, start.col, end.row, end.col);
      return JSON.stringify({ success: true, message: `已合并：${range}` });
    },
  });

  // ---- excel_set_formula ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_set_formula',
        description: '在 Excel 单元格中设置公式。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称' },
            cell: { type: 'string', description: '单元格地址，如 "E2"' },
            formula: { type: 'string', description: '公式（不含开头的=号），如 "SUM(A1:D1)"' },
          },
          required: ['docId', 'cell', 'formula'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const ws = worksheet(args);
      const { cell, formula } = args as { cell: string; formula: string };
      const { row, col } = parseAddr(cell);
      const body = xmlText(formula);
      if (!body.trim()) throw new Error('公式正文不能为空');
      const address = mergedChild(ws.findRow(row), col);
      if (address) throw new Error(`不能写入合并区域的非首格：${address}`);
      checkOpenCells(openBooks(), ws, row, [col]);
      ws.getCell(row, col).value = { formula: body } as ExcelJS.CellFormulaValue;
      return JSON.stringify({ success: true, message: `公式已设置：${cell} = ${formula}` });
    },
  });

  // ---- excel_set_style ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_set_style',
        description: '设置 Excel 单元格或区域的样式（字体、填充、边框、对齐、列宽、行高等）。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称' },
            range: { type: 'string', description: '目标区域，如 "A1:D1" 或 "B2"' },
            font: {
              type: 'object',
              description: '字体设置',
              properties: {
                name: { type: 'string' },
                size: { type: 'number', minimum: 0 },
                bold: { type: 'boolean' },
                italic: { type: 'boolean' },
                color: { type: 'string', description: `颜色：${COLOR_FORMAT}` },
              },
            },
            fill: {
              type: 'object',
              description: '填充设置',
              properties: {
                color: { type: 'string', description: `颜色：${COLOR_FORMAT}` },
              },
            },
            alignment: {
              type: 'object',
              properties: {
                horizontal: { type: 'string', enum: ['left', 'center', 'right'] },
                vertical: { type: 'string', enum: ['top', 'middle', 'bottom'] },
                wrapText: { type: 'boolean' },
              },
            },
            border: {
              type: 'string',
              enum: ['thin', 'medium', 'thick', 'none'],
              description: '边框样式（四边统一）',
            },
            columnWidth: { type: 'number', minimum: 0, description: '设置目标列的列宽' },
            rowHeight: { type: 'number', minimum: 0, description: '设置目标行的行高' },
            numberFormat: { type: 'string', description: '数字格式，如 "#,##0.00" 或 "0%"' },
          },
          required: ['docId', 'range'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const ws = worksheet(args);

      type StyleArgs = {
        range: string;
        font?: { name?: string; size?: number; bold?: boolean; italic?: boolean; color?: string };
        fill?: { color?: string };
        alignment?: Partial<ExcelJS.Alignment>;
        border?: 'none' | 'thin' | 'medium' | 'thick';
        numberFormat?: string;
        columnWidth?: number;
        rowHeight?: number;
      };
      const { range, font, fill, alignment, border, numberFormat, columnWidth, rowHeight } = args as StyleArgs;
      // 尺寸与颜色先核，不对的不改任何一格
      if ((columnWidth ?? 0) < 0) throw new Error('列宽不能为负');
      if ((rowHeight ?? 0) < 0) throw new Error('行高不能为负');
      if ((font?.size ?? 0) < 0) throw new Error('字号不能为负');
      const fontColor = font?.color ? argb(font.color) : undefined;
      const fillColor = fill?.color ? argb(fill.color) : undefined;
      const { start: s, end: e } = forEachCell(openBooks(), ws, range, 'style', cell => {
        if (font) {
          cell.font = {
            name: font.name || undefined,
            size: font.size || undefined,
            bold: font.bold,
            italic: font.italic,
            color: fontColor ? { argb: fontColor } : undefined,
          };
        }
        if (fillColor) {
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: fillColor },
          };
        }
        if (alignment) {
          const { horizontal, vertical, wrapText } = alignment;
          cell.alignment = { horizontal, vertical, wrapText };
        }
        if (border === 'none') cell.border = {};
        else if (border) {
          const style = border;
          cell.border = {
            top: { style },
            bottom: { style },
            left: { style },
            right: { style },
          };
        }
        if (numberFormat) cell.numFmt = numberFormat;
      });

      if (columnWidth !== undefined) {
        for (let c = s.col; c <= e.col; c++) ws.getColumn(c).width = columnWidth;
      }
      if (rowHeight !== undefined) {
        for (let r = s.row; r <= e.row; r++) ws.getRow(r).height = rowHeight;
      }

      return JSON.stringify({ success: true, message: `样式已应用到 ${range}` });
    },
  });

  // ---- excel_set_validation ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_set_validation',
        description:
          '为 Excel 单元格区域设置数据验证（下拉列表、数值范围等）。Excel 的长度上限：下拉列表的候选值连同分隔的逗号最多 255 个字符，' +
          '输入提示最多 255 个字符，出错提示最多 225 个字符；超了报错，不设置。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称' },
            range: { type: 'string', description: '目标区域，如 "B2:B100"' },
            type: { type: 'string', enum: ['list', 'whole', 'decimal', 'textLength'], description: '验证类型' },
            values: {
              type: 'array',
              items: { type: 'string' },
              description: '下拉列表值（type=list 时），候选值不含逗号，连同分隔的逗号最多 255 个字符',
            },
            min: { type: 'number', description: '最小值（数值/长度验证）' },
            max: { type: 'number', description: '最大值（数值/长度验证）' },
            prompt: { type: 'string', description: '输入提示信息，最多 255 个字符' },
            error: { type: 'string', description: '出错提示信息，最多 225 个字符' },
          },
          required: ['docId', 'range', 'type'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const ws = worksheet(args);

      const { range, type, values, min, max, prompt, error } = args as {
        range: string;
        type: 'list' | 'whole' | 'decimal' | 'textLength';
        values?: string[];
        min?: number;
        max?: number;
        prompt?: string;
        error?: string;
      };
      if (prompt) checkValidationLength('输入提示', prompt, 255);
      if (error) checkValidationLength('出错提示', error, 225);
      const rule: ExcelJS.DataValidation = {
        type,
        allowBlank: true,
        formulae: [],
        showInputMessage: !!prompt,
        promptTitle: prompt ? '输入提示' : undefined,
        prompt: prompt ? xmlText(prompt) : undefined,
        // 拦不拦由它定，规范里缺省不拦；没给出错提示时用 Excel 自带的那句
        showErrorMessage: true,
        errorTitle: error ? '输入错误' : undefined,
        error: error ? xmlText(error) : undefined,
      };

      if (type === 'list') {
        if (!values?.length || values.some(v => v.includes(','))) throw new Error('请提供不含逗号的候选值列表');
        const list = values.join(',');
        checkValidationLength('下拉列表的候选值连同逗号', list, 255);
        rule.formulae.push(`"${formulaText(list)}"`);
      } else {
        const bounds = rule.formulae;
        if (min !== undefined) bounds.push(min);
        if (max !== undefined) bounds.push(max);
        if (!bounds.length || !bounds.every(Number.isFinite)) throw new Error('请提供有效的验证边界');
        if (bounds.length === 2 && bounds[0] > bounds[1]) throw new Error('最小值不能大于最大值');
        rule.operator = min === undefined ? 'lessThanOrEqual' : max === undefined ? 'greaterThanOrEqual' : 'between';
      }

      forEachCell(openBooks(), ws, range, 'validation', cell => {
        cell.dataValidation = rule;
      });

      return JSON.stringify({ success: true, message: `数据验证已设置：${range} (${type})` });
    },
  });

  // ---- excel_set_conditional_format ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_set_conditional_format',
        description: '为 Excel 区域设置条件格式（大于、小于、介于、等于或包含文本）。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称' },
            range: { type: 'string', description: '目标区域，如 "C2:C100"' },
            rule: {
              type: 'string',
              enum: ['greaterThan', 'lessThan', 'between', 'equal', 'containsText'],
              description: '规则类型',
            },
            values: {
              type: 'array',
              items: { type: ['number', 'string'] },
              description: 'between 需要两个界值，其余规则需要一个比较值或搜索词',
            },
            style: {
              type: 'object',
              description: '满足条件时的样式',
              properties: {
                fontColor: { type: 'string', description: `文字颜色：${COLOR_FORMAT}` },
                bgColor: { type: 'string', description: `底色：${COLOR_FORMAT}` },
                bold: { type: 'boolean' },
              },
            },
          },
          required: ['docId', 'range', 'rule', 'values'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const ws = worksheet(args);

      const { range, rule, values, style } = args as {
        range: string;
        rule: 'greaterThan' | 'lessThan' | 'between' | 'equal' | 'containsText';
        values: (number | string)[];
        style?: { bold?: boolean; fontColor?: string; bgColor?: string };
      };
      rangeEnds(range);
      const count = rule === 'between' ? 2 : 1;
      if (values.length !== count) throw new Error(`条件格式需要 ${count} 个参数`);
      const fontColor = style?.fontColor ? argb(style.fontColor) : undefined;
      const bgColor = style?.bgColor ? argb(style.bgColor) : undefined;
      ws.addConditionalFormatting({
        ref: range.replaceAll('$', '').toUpperCase(),
        rules: [
          {
            priority: 1,
            ...(rule === 'containsText'
              ? {
                  type: 'containsText' as const,
                  operator: 'containsText' as const,
                  // 写出时文本直接嵌进 SEARCH 的字符串字面量。
                  text: formulaText(String(values[0])).replace(/[~*?]/g, '~$&'),
                }
              : {
                  type: 'cellIs' as const,
                  operator: rule,
                  formulae: values.map(value =>
                    typeof value === 'string' ? `"${formulaText(value)}"` : String(value),
                  ),
                }),
            style: {
              font: {
                bold: style?.bold,
                color: fontColor ? { argb: fontColor } : undefined,
              },
              fill: bgColor
                ? {
                    type: 'pattern',
                    pattern: 'solid',
                    bgColor: { argb: bgColor },
                  }
                : undefined,
            },
          },
        ],
      });

      return JSON.stringify({ success: true, message: `条件格式已设置：${range}` });
    },
  });

  // ---- excel_save ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_save',
        description: '保存 Excel 工作簿到文件并释放文档会话。在子代理里不调用，由派发方在全部子代理完成后保存。',
        parameters: saveParameters(),
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:write'],
    async handler(args, callCtx) {
      const { docId, filename } = args as { docId: string; filename?: string };
      const write = await approveSave(local, callCtx, sessions.require(docId, 'xlsx'), filename);
      using session = sessions.beginSave(docId, 'xlsx');
      const wb = session.doc as ExcelJS.Workbook;
      const buffer = await wb.xlsx.writeBuffer();
      const path = await write(Buffer.from(buffer));
      sessions.remove(docId);
      return JSON.stringify({
        success: true,
        path,
        size: buffer.byteLength,
        message: `Excel 已保存：${path}`,
      });
    },
  });
}
