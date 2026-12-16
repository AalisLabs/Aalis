import type { BoundTools } from '@aalis/api-tools';
import ExcelJS from 'exceljs';
import type { DocSessionManager } from '../session.js';
import { documentPath, type OfficeLocal, saveLocal, saveParameters } from '../utils.js';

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
 * 整本工作簿的格数上限，挡单次上限挡不住的一次次累积。从 A1 起算：每张表从第 1 行数到最后一行，每行从 A 列数到这一行
 * 最后一格，空着的格也算，空行算一格。ExcelJS 保存时就是这样逐行逐格走过去的，空着的也要走：10 万行各在 XFD 列写一格，
 * 只有 10 万格，保存要走 16 亿步，本机实测近一分钟。取单次上限的十倍，分批处理有余地；100 万格全套样式本机实测：建好时
 * 堆约 620 MB，保存约 5 秒、写出时堆约 1 GB
 */
const MAX_WORKBOOK_CELLS = 1_000_000;

/** 解析单元格地址 "A1" → { row: 1, col: 1 }，认绝对引用的 $（"$A$1"），行列须在 Excel 的上限内 */
function parseAddr(addr: string): { row: number; col: number } {
  const m = addr.match(/^\$?([A-Za-z]+)\$?(\d+)$/);
  if (!m) throw new Error(`无效的单元格地址: ${addr}`);
  const col = colToNum(m[1]);
  const row = parseInt(m[2], 10);
  if (row < 1 || row > MAX_ROW || col > MAX_COL) {
    throw new Error(`单元格地址超出 Excel 的范围（行 1–${MAX_ROW}，列 A–XFD）: ${addr}`);
  }
  return { col, row };
}

/** 区域可以只写一格。条件格式只记录区域，校验两端地址即可。 */
function rangeEnds(range: string) {
  const [first, last, ...extra] = range.split(':');
  if (extra.length > 0) throw new Error(`无效的区域: ${range}`);
  const a = parseAddr(first);
  return { a, b: last === undefined ? a : parseAddr(last) };
}

/** 逐格操作先取左上角和右下角，再限制格数。设置可以分批，合并必须整块执行。 */
function parseRange(range: string, use: 'set' | 'merge') {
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
  return { start, end };
}

/**
 * 写入之前按整本的格数把关（算法见 MAX_WORKBOOK_CELLS），超过上限就抛错，什么都不写。这次写在 ws 上，从第 top 行起逐行
 * 写到 lastCols 里的那一列（0 是这一行不写格）；已有的格再写不另算。数到超过上限即停
 */
function checkWorkbookSize(wb: ExcelJS.Workbook, ws: ExcelJS.Worksheet, top: number, lastCols: number[]): void {
  let cells = 0;
  for (const sheet of wb.worksheets) {
    const target = sheet === ws;
    const rows = target ? Math.max(sheet.rowCount, top + lastCols.length - 1) : sheet.rowCount;
    for (let r = 1; r <= rows; r++) {
      // 只在 top 及以下取 lastCols：负的下标按字符串键查，写在第 100 万行时本机实测这一步要 0.3 秒，按下标取是几毫秒
      const written = target && r >= top ? (lastCols[r - top] ?? 0) : 0;
      cells += Math.max(1, sheet.findRow(r)?.cellCount ?? 0, written);
      if (cells > MAX_WORKBOOK_CELLS) {
        throw new Error(
          `工作簿过大：写入后整本超过 ${MAX_WORKBOOK_CELLS} 格（从 A1 起算，空着的格也算），其余内容请另建工作簿写入`,
        );
      }
    }
  }
}

export function registerExcelTools(tools: BoundTools, sessions: DocSessionManager, local: OfficeLocal) {
  function worksheet(args: Record<string, unknown>, showName = false) {
    const wb = sessions.require(String(args.docId), 'xlsx').doc as ExcelJS.Workbook;
    const ws = args.sheet ? wb.getWorksheet(String(args.sheet)) : wb.worksheets[0];
    if (!ws) throw new Error(showName ? `工作表不存在: ${args.sheet || '(默认)'}` : '工作表不存在');
    return { wb, ws };
  }
  // ---- excel_create ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_create',
        description:
          '创建一个新的 Excel 工作簿会话，返回 docId。默认创建一个空 Sheet。该 docId 全局共享，子任务直接用任务指令里给的 docId，不另建。',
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
    async handler(args) {
      const filename = documentPath(args.filename);
      const wb = new ExcelJS.Workbook();
      if (args.author) wb.creator = String(args.author);
      wb.created = new Date();
      wb.addWorksheet(String(args.sheetName || 'Sheet1'));
      const docId = sessions.create('xlsx', filename, wb);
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
            tabColor: { type: 'string', description: '标签颜色（十六进制）' },
          },
          required: ['docId', 'name'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const wb = sessions.require(String(args.docId), 'xlsx').doc as ExcelJS.Workbook;
      const opts: Partial<ExcelJS.AddWorksheetOptions> = {};
      if (args.tabColor) opts.properties = { tabColor: { argb: String(args.tabColor) } };
      wb.addWorksheet(String(args.name), opts);
      return JSON.stringify({ success: true, message: `工作表 "${args.name}" 已添加` });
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
            startRow: { type: 'number', description: '起始行号（从 1 开始），默认 1' },
            startCol: { type: 'number', description: '起始列号（从 1 开始），默认 1' },
            data: {
              type: 'array',
              description: '二维数据数组，行→列',
              items: { type: 'array', items: {} },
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
      const { wb, ws } = worksheet(args, true);

      const { startRow = 1, startCol = 1, headers, data } = args;
      if (
        typeof startRow !== 'number' ||
        !Number.isInteger(startRow) ||
        startRow < 1 ||
        typeof startCol !== 'number' ||
        !Number.isInteger(startCol) ||
        startCol < 1 ||
        startCol > MAX_COL
      )
        throw new Error('起始行列必须是有效的正整数');
      if (!Array.isArray(data) || !data.every(Array.isArray) || (headers !== undefined && !Array.isArray(headers)))
        throw new Error('表头须为数组，数据须为二维数组');
      if (headers && !headers.every(h => typeof h === 'string')) throw new Error('表头必须是字符串数组');
      const rows = headers ? [headers, ...data] : data;
      const lastCols = rows.map(cells => cells.length && startCol + cells.length - 1);
      if (lastCols.some(col => col > MAX_COL)) throw new Error('写入超出最后一列 XFD');
      checkWorkbookSize(wb, ws, startRow, lastCols);

      // 任一单元格转换失败时，表头与前面的行也不能写入。
      const values = rows.map(row =>
        row.map((v: unknown) => (typeof v === 'number' || typeof v === 'boolean' ? v : String(v ?? ''))),
      );
      values.forEach((cells, index) => {
        const row = ws.getRow(startRow + index);
        cells.forEach((value, i) => {
          row.getCell(startCol + i).value = value;
        });
        if (headers && index === 0) row.font = { bold: true };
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
      const { wb, ws } = worksheet(args);
      const { start, end } = parseRange(String(args.range), 'merge');
      checkWorkbookSize(wb, ws, start.row, Array<number>(end.row - start.row + 1).fill(end.col));
      ws.mergeCells(start.row, start.col, end.row, end.col);
      return JSON.stringify({ success: true, message: `已合并: ${args.range}` });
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
      const { wb, ws } = worksheet(args);
      const { row, col } = parseAddr(String(args.cell));
      checkWorkbookSize(wb, ws, row, [col]);
      ws.getCell(row, col).value = { formula: String(args.formula) } as ExcelJS.CellFormulaValue;
      return JSON.stringify({ success: true, message: `公式已设置: ${args.cell} = ${args.formula}` });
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
                size: { type: 'number' },
                bold: { type: 'boolean' },
                italic: { type: 'boolean' },
                color: { type: 'string', description: 'ARGB 颜色' },
              },
            },
            fill: {
              type: 'object',
              description: '填充设置',
              properties: {
                color: { type: 'string', description: 'ARGB 颜色，如 "FF4472C4"' },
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
            columnWidth: { type: 'number', description: '设置目标列的列宽' },
            rowHeight: { type: 'number', description: '设置目标行的行高' },
            numberFormat: { type: 'string', description: '数字格式，如 "#,##0.00" 或 "0%"' },
          },
          required: ['docId', 'range'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const { wb, ws } = worksheet(args);

      const rangeStr = String(args.range);
      const fontArg = args.font as Record<string, unknown> | undefined;
      const fillArg = args.fill as Record<string, unknown> | undefined;
      const alignArg = args.alignment as Record<string, unknown> | undefined;

      // 应用到范围内的所有单元格
      const { start: s, end: e } = parseRange(rangeStr, 'set');
      checkWorkbookSize(wb, ws, s.row, Array<number>(e.row - s.row + 1).fill(e.col));
      for (let r = s.row; r <= e.row; r++) {
        for (let c = s.col; c <= e.col; c++) {
          const cell = ws.getCell(r, c);
          if (fontArg) {
            cell.font = {
              name: fontArg.name ? String(fontArg.name) : undefined,
              size: fontArg.size ? Number(fontArg.size) : undefined,
              bold: fontArg.bold as boolean | undefined,
              italic: fontArg.italic as boolean | undefined,
              color: fontArg.color ? { argb: String(fontArg.color) } : undefined,
            };
          }
          if (fillArg?.color) {
            cell.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: String(fillArg.color) },
            };
          }
          if (alignArg) {
            cell.alignment = {
              horizontal: alignArg.horizontal as 'left' | 'center' | 'right' | undefined,
              vertical: alignArg.vertical as 'top' | 'middle' | 'bottom' | undefined,
              wrapText: alignArg.wrapText as boolean | undefined,
            };
          }
          if (args.border === 'none') cell.border = {};
          else if (args.border) {
            const style = String(args.border) as 'thin' | 'medium' | 'thick';
            cell.border = {
              top: { style },
              bottom: { style },
              left: { style },
              right: { style },
            };
          }
          if (args.numberFormat) {
            cell.numFmt = String(args.numberFormat);
          }
        }
      }

      if (args.columnWidth !== undefined) {
        const width = Number(args.columnWidth);
        for (let c = s.col; c <= e.col; c++) ws.getColumn(c).width = width;
      }
      if (args.rowHeight !== undefined) {
        const height = Number(args.rowHeight);
        for (let r = s.row; r <= e.row; r++) ws.getRow(r).height = height;
      }

      return JSON.stringify({ success: true, message: `样式已应用到 ${rangeStr}` });
    },
  });

  // ---- excel_add_chart ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_add_chart',
        description:
          '提示：ExcelJS 不原生支持图表嵌入。此工具不会创建图表，只返回手动插入图表的建议；可在 Excel 中手动创建图表或使用 PPT 图表功能。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称' },
            chartType: { type: 'string', enum: ['bar', 'line', 'pie', 'scatter', 'area'], description: '图表类型' },
            dataRange: { type: 'string', description: '数据源范围，如 "A1:D10"' },
            title: { type: 'string', description: '图表标题' },
          },
          required: ['docId', 'chartType', 'dataRange'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler() {
      return JSON.stringify({
        success: false,
        message: '暂不支持直接嵌入图表。请核对数据后手动插入图表，或使用 ppt_add_chart 生成带图表的幻灯片。',
      });
    },
  });

  // ---- excel_set_validation ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_set_validation',
        description: '为 Excel 单元格区域设置数据验证（下拉列表、数值范围等）。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            sheet: { type: 'string', description: '工作表名称' },
            range: { type: 'string', description: '目标区域，如 "B2:B100"' },
            type: { type: 'string', enum: ['list', 'whole', 'decimal', 'textLength'], description: '验证类型' },
            values: { type: 'array', items: { type: 'string' }, description: '下拉列表值（type=list 时）' },
            min: { type: 'number', description: '最小值（数值/长度验证）' },
            max: { type: 'number', description: '最大值（数值/长度验证）' },
            prompt: { type: 'string', description: '输入提示信息' },
            error: { type: 'string', description: '错误提示信息' },
          },
          required: ['docId', 'range', 'type'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const { wb, ws } = worksheet(args);

      const validation: ExcelJS.DataValidation = {
        type: String(args.type) as 'list' | 'whole' | 'decimal' | 'textLength',
        allowBlank: true,
        formulae: [],
        showInputMessage: !!args.prompt,
        promptTitle: args.prompt ? '输入提示' : undefined,
        prompt: args.prompt ? String(args.prompt) : undefined,
        showErrorMessage: !!args.error,
        errorTitle: args.error ? '输入错误' : undefined,
        error: args.error ? String(args.error) : undefined,
      };

      if (args.type === 'list') {
        if (
          !Array.isArray(args.values) ||
          !args.values.length ||
          args.values.some(v => typeof v !== 'string' || v.includes(','))
        )
          throw new Error('请提供不含逗号的候选值列表');
        validation.formulae = [`"${args.values.join(',').replaceAll('"', '""')}"`];
      } else {
        const { min, max } = args;
        const bounds = [min, max].filter(v => v !== undefined);
        if (!bounds.length || !bounds.every(Number.isFinite)) throw new Error('请提供有效的验证边界');
        validation.operator =
          min === undefined ? 'lessThanOrEqual' : max === undefined ? 'greaterThanOrEqual' : 'between';
        validation.formulae = bounds;
      }

      // 应用到范围内的所有单元格
      const { start: s, end: e } = parseRange(String(args.range), 'set');
      // ExcelJS 保存时把相同的数据验证往右合并，要取区域右边一列的列名：最后一列 XFD 右边没有列，取的时候抛错，这份工作簿
      // 之后每次保存都失败
      if (e.col === MAX_COL) throw new Error(`数据验证的区域超出可设的范围（列 A–XFC）: ${args.range}`);
      checkWorkbookSize(wb, ws, s.row, Array<number>(e.row - s.row + 1).fill(e.col));
      for (let r = s.row; r <= e.row; r++) {
        for (let c = s.col; c <= e.col; c++) {
          ws.getCell(r, c).dataValidation = validation;
        }
      }

      return JSON.stringify({ success: true, message: `数据验证已设置: ${args.range} (${args.type})` });
    },
  });

  // ---- excel_set_conditional_format ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_set_conditional_format',
        description: '为 Excel 区域设置条件格式（高亮规则、数据条等）。',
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
            values: { type: 'array', items: {}, description: '规则参数值（如阈值、比较值）' },
            style: {
              type: 'object',
              description: '满足条件时的样式',
              properties: {
                fontColor: { type: 'string', description: 'ARGB 颜色' },
                bgColor: { type: 'string', description: 'ARGB 颜色' },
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
      const { ws } = worksheet(args);

      if (typeof args.range !== 'string') throw new Error('区域必须是字符串');
      rangeEnds(args.range);
      const style = args.style as Record<string, unknown> | undefined;
      ws.addConditionalFormatting({
        ref: args.range.replaceAll('$', '').toUpperCase(),
        rules: [
          {
            priority: 1,
            ...(args.rule === 'containsText'
              ? {
                  type: 'containsText' as const,
                  operator: 'containsText' as const,
                  // 写出时文本直接嵌进 SEARCH 的字符串字面量。
                  text: String((args.values as unknown[])[0]).replaceAll('"', '""'),
                }
              : {
                  type: 'cellIs' as const,
                  operator: args.rule as 'greaterThan' | 'lessThan' | 'between' | 'equal',
                  formulae: (args.values as unknown[]).map(String),
                }),
            style: {
              font: {
                bold: style?.bold as boolean | undefined,
                color: style?.fontColor ? { argb: String(style.fontColor) } : undefined,
              },
              fill: style?.bgColor
                ? {
                    type: 'pattern',
                    pattern: 'solid',
                    bgColor: { argb: String(style.bgColor) },
                  }
                : undefined,
            },
          },
        ],
      });

      return JSON.stringify({ success: true, message: `条件格式已设置: ${args.range}` });
    },
  });

  // ---- excel_save ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'excel_save',
        description: '保存 Excel 工作簿到文件并释放文档会话。在子任务里不调用，由派发方在全部子任务完成后保存。',
        parameters: saveParameters(),
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:write'],
    async handler(args, callCtx) {
      using session = sessions.beginSave(String(args.docId), 'xlsx');
      const wb = session.doc as ExcelJS.Workbook;
      const buffer = await wb.xlsx.writeBuffer();
      const path = await saveLocal(local, callCtx, session.filename, Buffer.from(buffer), args.filename);
      sessions.remove(session.id);
      return JSON.stringify({
        success: true,
        path,
        size: buffer.byteLength,
        message: `Excel 已保存: ${path}`,
      });
    },
  });
}
