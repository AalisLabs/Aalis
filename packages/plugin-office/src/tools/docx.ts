import type { Network } from '@aalis/api-network';
import type { BoundTools } from '@aalis/api-tools';
import { completeImageSize, type MediaFormatName } from '@aalis/util-file-signature';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  HighlightColor,
  ImageRun,
  type IRunOptions,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  Table,
  TableCell,
  TableOfContents,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import type { DocSessionManager } from '../session.js';
import {
  approveSave,
  checkImageSize,
  documentPath,
  loadImage,
  type OfficeLocal,
  saveParameters,
  xmlText,
} from '../utils.js';

/** Word 文档能嵌入的图片格式（文件头判定的格式名）→ docx 的图片类型；别的（WebP、AVIF、HEIC）嵌进去打不开，报错 */
const DOCX_IMAGE_TYPES: Partial<Record<MediaFormatName, 'png' | 'jpg' | 'gif' | 'bmp'>> = {
  PNG: 'png',
  JPEG: 'jpg',
  GIF: 'gif',
  BMP: 'bmp',
};

interface WordDocument {
  state: DocState;
  title?: string;
  author?: string;
  headerFooter?: {
    header?: string;
    footer?: string;
    headerAlignment?: 'left' | 'center' | 'right';
    footerAlignment?: 'left' | 'center' | 'right';
    showPageNumber?: boolean;
  };
}

interface DocState {
  sections: SectionChildren[];
  /** 列表的个数，各级分开算，见 listReference */
  lists: number;
  /** 各级正在接着添加的是第几个列表。添加某一级的项时比它深的各级都结束，隔了别的内容时全部结束 */
  numbering: number[];
  /** 最近一次添加列表项之后 sections 的长度 */
  listEnd?: number;
  styles: DocStyles;
}

interface ParagraphDefaults {
  /** 首行缩进字符数（中文习惯，1 字符 ≈ 字号磅值）。0 = 不缩进。 */
  firstLineIndentChars?: number;
  /** 行距倍数（如 1.5 = 1.5 倍行距）。 */
  lineHeight?: number;
  /** 段前距（磅）。 */
  spaceBefore?: number;
  /** 段后距（磅）。 */
  spaceAfter?: number;
}

interface DocStyles {
  defaultFontFamily?: string;
  defaultFontSize?: number;
  defaultColor?: string;
  paragraphDefaults: ParagraphDefaults;
}

type SectionChildren = Paragraph | Table;

/**
 * 文档排版预设。一键应用整套样式，避免 agent 逐项配置。
 * - chinese-report: 中文报告（微软雅黑、12pt、1.5 倍行距、首行缩进 2 字符、段后 6pt）
 * - chinese-academic: 中文学术（宋体、12pt、1.5 倍行距、首行缩进 2 字符、段后 0pt）
 * - minimal: 极简（无首行缩进、1.15 倍行距）
 */
const DOC_PRESETS = {
  'chinese-report': {
    defaultFontFamily: 'Microsoft YaHei',
    defaultFontSize: 12,
    paragraphDefaults: {
      firstLineIndentChars: 2,
      lineHeight: 1.5,
      spaceBefore: 0,
      spaceAfter: 6,
    } satisfies ParagraphDefaults,
  },
  'chinese-academic': {
    defaultFontFamily: 'SimSun',
    defaultFontSize: 12,
    paragraphDefaults: {
      firstLineIndentChars: 2,
      lineHeight: 1.5,
      spaceBefore: 0,
      spaceAfter: 0,
    } satisfies ParagraphDefaults,
  },
  minimal: {
    defaultFontFamily: undefined,
    defaultFontSize: 11,
    paragraphDefaults: {
      firstLineIndentChars: 0,
      lineHeight: 1.15,
      spaceBefore: 0,
      spaceAfter: 6,
    } satisfies ParagraphDefaults,
  },
} as const;

type DocPresetName = keyof typeof DOC_PRESETS;

/**
 * 把含 \n 的纯文本拆成多个 TextRun，行间用 break: 1（软换行，保持同一段落）。
 * 修复 agent 传 "第一行\n第二行" 时 Word 渲染为同一行的问题。
 */
function splitTextToRuns(text: string, runOpts: Omit<IRunOptions, 'text' | 'break'>): TextRun[] {
  const lines = xmlText(text).split(/\r\n?|\n/);
  return lines.map(
    (line, i) =>
      new TextRun({
        ...runOpts,
        text: line,
        break: i > 0 ? 1 : undefined,
      }),
  );
}

const LIST_LEVELS = 5;
/** 列表项的编号定义：无序的共用第 0 份；第 n 个列表里有序的用第 n 份，各级都从 1 起 */
const listReference = (n: number) => `aalis-list-${n}`;
type FontDefaults = { defaultFont?: string; defaultFontSize?: number; defaultColor?: string };
const headingMap: Record<string, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
  '1': HeadingLevel.HEADING_1,
  '2': HeadingLevel.HEADING_2,
  '3': HeadingLevel.HEADING_3,
  '4': HeadingLevel.HEADING_4,
  '5': HeadingLevel.HEADING_5,
  '6': HeadingLevel.HEADING_6,
};

const alignMap: Record<string, (typeof AlignmentType)[keyof typeof AlignmentType]> = {
  left: AlignmentType.LEFT,
  center: AlignmentType.CENTER,
  right: AlignmentType.RIGHT,
  justify: AlignmentType.JUSTIFIED,
};

/** author 是没给作者时写进文档属性的作者 */
export function registerDocxTools(
  tools: BoundTools,
  sessions: DocSessionManager,
  local: OfficeLocal,
  network: Pick<Network, 'fetchUntrusted'>,
  author: string,
) {
  function documentOf(id: string) {
    return sessions.require(id, 'docx').doc as WordDocument;
  }

  // ---- doc_create ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_create',
        description:
          '创建一个新的 Word 文档会话，返回 docId 用于后续操作。该 docId 全局共享，子代理直接用任务指令里给的 docId，不另建。\n' +
          '【排版建议】中文文档强烈建议传 preset="chinese-report"（自动应用：微软雅黑、12pt、1.5 倍行距、首行缩进 2 字符、段后 6pt）。' +
          '不设 preset 时 Word 会用 Times New Roman + Calibri 默认，中文混排显示不佳。',
        parameters: {
          type: 'object',
          properties: {
            filename: {
              type: 'string',
              description: '保存到哪：文件名或相对当前目录的路径（如 report.docx），或绝对路径',
            },
            title: { type: 'string', description: '文档标题（元数据）' },
            author: { type: 'string', description: '作者' },
            preset: {
              type: 'string',
              enum: Object.keys(DOC_PRESETS),
              description:
                '排版预设：chinese-report=中文报告(微软雅黑/1.5行距/首行缩进2字符/段后6pt，推荐)；chinese-academic=中文学术(宋体/1.5行距/首行缩进2字符)；minimal=极简(无缩进/1.15行距)。不传则保留 Word 空默认。',
            },
            defaultFont: { type: 'string', description: '默认字体（覆盖 preset 设置）' },
            defaultColor: { type: 'string', description: '默认文字颜色（十六进制如 "000000"）' },
            defaultFontSize: { type: 'number', description: '默认字号（磅，覆盖 preset 设置）' },
          },
          required: ['filename'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args, callCtx) {
      type Create = FontDefaults & { filename: string; preset?: DocPresetName; title?: string; author?: string };
      const { filename, preset: presetName, title, author, ...defaults } = args as Create;
      const path = documentPath(await local.reach.forCall(callCtx), filename);
      const preset = presetName && DOC_PRESETS[presetName];
      const state: DocState = {
        sections: [],
        lists: 0,
        numbering: [],
        styles: {
          defaultFontFamily: defaults.defaultFont || preset?.defaultFontFamily,
          defaultFontSize: defaults.defaultFontSize || preset?.defaultFontSize,
          defaultColor: defaults.defaultColor || undefined,
          paragraphDefaults: { ...preset?.paragraphDefaults },
        },
      };
      const docId = sessions.create('docx', path, { state, title, author } satisfies WordDocument);
      return JSON.stringify({
        docId,
        filename,
        preset: presetName,
        message: `Word 文档已创建${presetName ? `（预设：${presetName}）` : ''}，使用 docId="${docId}" 进行后续操作`,
      });
    },
  });

  // ---- doc_add_heading ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_add_heading',
        description: '向 Word 文档添加标题。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            text: { type: 'string', description: '标题文本' },
            level: { type: 'integer', description: '标题级别 1-6，默认 1' },
            alignment: { type: 'string', enum: ['left', 'center', 'right'], description: '对齐方式' },
          },
          required: ['docId', 'text'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type HeadingArgs = { docId: string; text: string; alignment?: string; level?: number };
      const { docId, text, alignment, level = 1 } = args as HeadingArgs;
      const { state } = documentOf(docId);
      const heading = headingMap[level];
      if (!heading) throw new Error('标题级别须为 1 到 6 的整数');
      const para = new Paragraph({
        heading,
        alignment: alignment ? alignMap[alignment] : undefined,
        children: splitTextToRuns(text, {
          font: state.styles.defaultFontFamily,
        }),
      });
      state.sections.push(para);
      return JSON.stringify({ success: true, message: `标题已添加：「${text}」` });
    },
  });

  // ---- doc_add_paragraph ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_add_paragraph',
        description:
          '向 Word 文档添加段落。支持富文本（粗体、斜体、颜色等）。\n' +
          '【换行】text 或 runs[].text 中的 \\n 会自动转为软换行（同段落内的换行）。多个段落请多次调用本工具。\n' +
          '【排版】未传 alignment/firstLineIndentChars/spacing 时，会自动应用 doc_create 的 preset 或 doc_set_style 设置的默认值。' +
          '中文正文建议：firstLineIndentChars=2（首行缩进 2 字符）、lineHeight=1.5（1.5 倍行距）、段后 6pt。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            text: { type: 'string', description: '纯文本内容（与 runs 二选一）。支持 \\n 软换行。' },
            runs: {
              type: 'array',
              description: '富文本片段数组（与 text 二选一）。每个片段的 text 也支持 \\n 软换行。',
              items: {
                type: 'object',
                properties: {
                  text: { type: 'string' },
                  bold: { type: 'boolean' },
                  italics: { type: 'boolean' },
                  underline: { type: 'boolean' },
                  color: { type: 'string', description: '十六进制颜色如 "FF0000"' },
                  size: { type: 'number', description: '字号（磅）' },
                  font: { type: 'string', description: '字体名' },
                  highlight: {
                    type: 'string',
                    enum: Object.values(HighlightColor),
                    description: `高亮色，只收 Word 的高亮色名：${Object.values(HighlightColor).join('、')}；不收十六进制`,
                  },
                  strike: { type: 'boolean' },
                  superScript: { type: 'boolean' },
                  subScript: { type: 'boolean' },
                },
                required: ['text'],
              },
            },
            alignment: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
            firstLineIndentChars: {
              type: 'number',
              description: '首行缩进字符数（中文习惯，1 字符≈字号磅值；中文正文常用 2）。覆盖全局默认。',
            },
            lineHeight: {
              type: 'number',
              description: '行距倍数（1.0=单倍，1.5=1.5 倍，2.0=双倍）。覆盖全局默认。',
            },
            spacing: {
              type: 'object',
              description: '段落间距（磅），覆盖全局默认。',
              properties: {
                before: { type: 'number', description: '段前距（磅）' },
                after: { type: 'number', description: '段后距（磅，中文正文常用 6）' },
              },
            },
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type Run = Pick<
        IRunOptions,
        'bold' | 'italics' | 'color' | 'strike' | 'superScript' | 'subScript' | 'highlight'
      > & { text: string; font?: string; size?: number; underline?: boolean };
      type ParagraphArgs = {
        docId: string;
        runs?: Run[];
        text?: string;
        alignment?: string;
        spacing?: { before?: number; after?: number };
        lineHeight?: number;
        firstLineIndentChars?: number;
      };
      const { docId, runs: parts, text, alignment, spacing, lineHeight, firstLineIndentChars } = args as ParagraphArgs;
      const { state } = documentOf(docId);
      const runs: TextRun[] = [];
      const defaultSizeHalf = state.styles.defaultFontSize ? state.styles.defaultFontSize * 2 : undefined;

      if (parts?.length) {
        for (const r of parts) {
          const runOpts = {
            bold: r.bold,
            italics: r.italics,
            underline: r.underline ? {} : undefined,
            color: r.color || state.styles.defaultColor,
            size: r.size ? r.size * 2 : defaultSizeHalf,
            font: r.font || state.styles.defaultFontFamily,
            strike: r.strike,
            superScript: r.superScript,
            subScript: r.subScript,
            highlight: r.highlight,
          } satisfies Omit<IRunOptions, 'text' | 'break'>;
          runs.push(...splitTextToRuns(r.text, runOpts));
        }
      } else if (text !== undefined) {
        runs.push(
          ...splitTextToRuns(text, {
            font: state.styles.defaultFontFamily,
            size: defaultSizeHalf,
            color: state.styles.defaultColor,
          }),
        );
      }

      // 计算行距 / 首行缩进 / 段距：调用时显式参数 > paragraphDefaults > 不设置
      const paraDef = state.styles.paragraphDefaults;
      const effLineHeight = lineHeight ?? paraDef.lineHeight;
      const effSpaceBefore = spacing?.before ?? paraDef.spaceBefore;
      const effSpaceAfter = spacing?.after ?? paraDef.spaceAfter;
      const effFirstLineChars = firstLineIndentChars ?? paraDef.firstLineIndentChars;

      // 首行缩进：字符数 × 字号磅值 = 磅；转 twip（1 磅 = 20 twip）
      const baseFontSize = state.styles.defaultFontSize ?? 12;
      const firstLineTwip =
        effFirstLineChars && effFirstLineChars > 0 ? Math.round(effFirstLineChars * baseFontSize * 20) : undefined;

      // 倍数行距的 spacing.line 以单倍行距的 1/240 为单位，与字号无关。
      const lineTwip = effLineHeight ? Math.round(effLineHeight * 240) : undefined;

      const para = new Paragraph({
        children: runs,
        alignment: alignment ? alignMap[alignment] : undefined,
        indent: firstLineTwip ? { firstLine: firstLineTwip } : undefined,
        spacing:
          effSpaceBefore !== undefined || effSpaceAfter !== undefined || lineTwip !== undefined
            ? {
                before: effSpaceBefore !== undefined ? effSpaceBefore * 20 : undefined,
                after: effSpaceAfter !== undefined ? effSpaceAfter * 20 : undefined,
                line: lineTwip,
              }
            : undefined,
      });
      state.sections.push(para);
      return JSON.stringify({ success: true, message: '段落已添加' });
    },
  });

  // ---- doc_add_table ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_add_table',
        description: '向 Word 文档添加表格。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            headers: { type: 'array', items: { type: 'string' }, description: '表头行' },
            rows: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: '数据行' },
            columnWidths: { type: 'array', items: { type: 'number' }, description: '列宽百分比数组' },
            headerBold: { type: 'boolean', description: '表头加粗，默认 true' },
            borders: { type: 'boolean', description: '显示边框，默认 true' },
          },
          required: ['docId', 'rows'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type TableArgs = {
        docId: string;
        headers?: string[];
        rows: string[][];
        headerBold?: boolean;
        columnWidths?: number[];
        borders?: boolean;
      };
      const { docId, headers = [], rows, headerBold = true, columnWidths: widths, borders = true } = args as TableArgs;
      const { state } = documentOf(docId);
      const columns = rows.reduce((max, row) => Math.max(max, row.length), headers.length);
      if (!columns) throw new Error('表格至少需要一个单元格');
      if (widths?.some(w => !Number.isFinite(w) || w < 0 || w > 100)) throw new Error('列宽百分比须在 0 到 100 之间');

      const borderStyle = borders
        ? { style: BorderStyle.SINGLE, size: 1, color: '000000' }
        : { style: BorderStyle.NONE, size: 0 };
      const border = { top: borderStyle, bottom: borderStyle, left: borderStyle, right: borderStyle };

      const makeRow = (cells: string[], bold = false) =>
        new TableRow({
          children: cells.map(
            (text, col) =>
              new TableCell({
                width: widths?.[col] === undefined ? undefined : { size: widths[col], type: WidthType.PERCENTAGE },
                children: [
                  new Paragraph({
                    children: splitTextToRuns(text, {
                      bold,
                      font: state.styles.defaultFontFamily,
                    }),
                  }),
                ],
                borders: border,
              }),
          ),
        });

      const tableRows: TableRow[] = [];
      if (headers.length > 0) tableRows.push(makeRow(headers, headerBold));
      for (const row of rows) tableRows.push(makeRow(row));

      state.sections.push(
        new Table({
          rows: tableRows,
          width: { size: 100, type: WidthType.PERCENTAGE },
        }),
      );
      return JSON.stringify({
        success: true,
        message: `表格已添加 (${columns} 列, ${rows.length} 行)`,
      });
    },
  });

  // ---- doc_add_image ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_add_image',
        description: '向 Word 文档添加图片（PNG、JPEG、GIF、BMP）。来源是网址，或本机的绝对路径、相对当前目录的路径。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            source: { type: 'string', description: '图片网址，或本机的绝对路径、相对当前目录的路径' },
            width: {
              type: 'number',
              description: '宽度（像素），默认 400。只给高度且能读出尺寸时按原图比例计算',
            },
            height: { type: 'number', description: '高度（像素），默认按原图比例计算，读不出尺寸时用 300' },
            alignment: { type: 'string', enum: ['left', 'center', 'right'] },
          },
          required: ['docId', 'source'],
        },
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:read', 'local:network'],
    async handler(args, callCtx) {
      type ImageArgs = { docId: string; source: string; width?: number; height?: number; alignment?: string };
      const { docId, source, width: w, height: h, alignment } = args as ImageArgs;
      documentOf(docId);
      checkImageSize(w, h);
      const { buffer, format } = await loadImage(local, network, source, callCtx);
      callCtx.signal?.throwIfAborted();
      const imgType = DOCX_IMAGE_TYPES[format.format];
      if (!imgType) throw new Error(`Word 文档不支持 ${format.format} 图片`);
      const size = w && h ? null : completeImageSize(buffer);
      const width = w || (h && size ? (h * size.width) / size.height : 400);
      const height = h || (size ? (width * size.height) / size.width : 300);

      const para = new Paragraph({
        alignment: alignment ? alignMap[alignment] : AlignmentType.CENTER,
        children: [new ImageRun({ data: buffer, transformation: { width, height }, type: imgType })],
      });
      (sessions.addImage(docId, 'docx', buffer.length) as WordDocument).state.sections.push(para);
      return JSON.stringify({ success: true, message: `图片已添加 (${width}×${height})` });
    },
  });

  // ---- doc_add_list ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_add_list',
        description:
          '向 Word 文档添加有序或无序列表。紧接着再添加的同级项接着编号，换 level 可以拼出多级列表；中间隔了上级的项，或段落、标题等别的内容的，另从 1 编号。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            items: { type: 'array', items: { type: 'string' }, description: '列表项' },
            ordered: { type: 'boolean', description: '是否有序列表，默认 false' },
            level: { type: 'integer', description: `缩进级别 0-${LIST_LEVELS - 1}，默认 0` },
          },
          required: ['docId', 'items'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type ListArgs = { docId: string; items: string[]; ordered?: boolean; level?: number };
      const { docId, items, ordered, level = 0 } = args as ListArgs;
      const { state } = documentOf(docId);
      if (level < 0 || level >= LIST_LEVELS) throw new Error(`缩进级别须为 0 到 ${LIST_LEVELS - 1} 的整数`);
      state.numbering.splice(state.listEnd === state.sections.length ? level + 1 : 0);
      state.numbering[level] ??= ++state.lists;
      const reference = listReference(ordered ? state.numbering[level] : 0);

      for (const item of items) {
        state.sections.push(
          new Paragraph({
            children: splitTextToRuns(item, {
              font: state.styles.defaultFontFamily,
              size: state.styles.defaultFontSize ? state.styles.defaultFontSize * 2 : undefined,
            }),
            numbering: { reference, level },
          }),
        );
      }
      state.listEnd = state.sections.length;
      return JSON.stringify({ success: true, message: `${ordered ? '有序' : '无序'}列表已添加 (${items.length} 项)` });
    },
  });

  // ---- doc_add_page_break ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_add_page_break',
        description: '在 Word 文档中插入分页符。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const { state } = documentOf(args.docId as string);
      state.sections.push(new Paragraph({ children: [new PageBreak()] }));
      return JSON.stringify({ success: true, message: '分页符已插入' });
    },
  });

  // ---- doc_add_toc ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_add_toc',
        description: '向 Word 文档添加目录（Table of Contents）。需在 Word 中打开后更新域。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            title: { type: 'string', description: '目录标题，默认「目录」' },
            maxLevel: { type: 'integer', description: '最大标题级别 1-6，默认 3' },
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const { docId, title, maxLevel = 3 } = args as { docId: string; title?: string; maxLevel?: number };
      const { state } = documentOf(docId);
      if (maxLevel < 1 || maxLevel > 6) throw new Error('最大标题级别须为 1 到 6 的整数');
      state.sections.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          children: splitTextToRuns(title || '目录', {}),
        }),
      );
      state.sections.push(
        new TableOfContents('TOC', {
          hyperlink: true,
          headingStyleRange: `1-${maxLevel}`,
        }),
      );
      return JSON.stringify({ success: true, message: '目录已添加（在 Word 中打开后请更新域以显示页码）' });
    },
  });

  // ---- doc_set_header_footer ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_set_header_footer',
        description:
          '设置 Word 文档的页眉、页脚与页码，只改给了的项，没给的保持先前的设置。去掉页眉或页脚的文字传空串，去掉页码传 showPageNumber=false。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            header: { type: 'string', description: '页眉文本' },
            footer: { type: 'string', description: '页脚文本' },
            headerAlignment: { type: 'string', enum: ['left', 'center', 'right'] },
            footerAlignment: { type: 'string', enum: ['left', 'center', 'right'] },
            showPageNumber: { type: 'boolean', description: '页脚显示页码，默认 false' },
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const { docId, ...headerFooter } = args as { docId: string } & WordDocument['headerFooter'];
      const doc = documentOf(docId);
      doc.headerFooter = { ...doc.headerFooter, ...headerFooter };
      return JSON.stringify({ success: true, message: '页眉/页脚设置已保存' });
    },
  });

  // ---- doc_set_style ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_set_style',
        description:
          '设置 Word 文档的全局默认样式。影响后续添加的内容；已添加的段落不受影响。\n' +
          '【典型用法】中文报告：defaultFont="Microsoft YaHei", defaultFontSize=12, defaultFirstLineIndentChars=2, defaultLineHeight=1.5, defaultSpaceAfter=6。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            defaultFont: { type: 'string', description: '默认字体（中文常用 "Microsoft YaHei"/"SimSun"/"SimHei"）' },
            defaultFontSize: { type: 'number', description: '默认字号（磅，中文正文常用 12=小四 或 10.5=五号）' },
            defaultColor: { type: 'string', description: '默认文字颜色（十六进制如 "000000"）' },
            defaultFirstLineIndentChars: {
              type: 'number',
              description: '默认首行缩进字符数（中文正文常用 2；0=不缩进）',
            },
            defaultLineHeight: { type: 'number', description: '默认行距倍数（1.0/1.5/2.0；中文常用 1.5）' },
            defaultSpaceBefore: { type: 'number', description: '默认段前距（磅，常用 0）' },
            defaultSpaceAfter: { type: 'number', description: '默认段后距（磅，中文正文常用 6）' },
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type StyleArgs = FontDefaults & {
        docId: string;
        defaultFirstLineIndentChars?: number;
        defaultLineHeight?: number;
        defaultSpaceBefore?: number;
        defaultSpaceAfter?: number;
      };
      const { docId, defaultFont, defaultFontSize, defaultColor, ...paragraph } = args as StyleArgs;
      const { state } = documentOf(docId);
      if (defaultFont) state.styles.defaultFontFamily = defaultFont;
      if (defaultFontSize) state.styles.defaultFontSize = defaultFontSize;
      if (defaultColor) state.styles.defaultColor = defaultColor;
      const pd = state.styles.paragraphDefaults;
      if (paragraph.defaultFirstLineIndentChars !== undefined)
        pd.firstLineIndentChars = paragraph.defaultFirstLineIndentChars;
      if (paragraph.defaultLineHeight !== undefined) pd.lineHeight = paragraph.defaultLineHeight;
      if (paragraph.defaultSpaceBefore !== undefined) pd.spaceBefore = paragraph.defaultSpaceBefore;
      if (paragraph.defaultSpaceAfter !== undefined) pd.spaceAfter = paragraph.defaultSpaceAfter;
      return JSON.stringify({ success: true, message: '样式已更新', styles: { ...state.styles } });
    },
  });

  // ---- doc_save ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'doc_save',
        description: '保存 Word 文档到文件并释放文档会话。在子代理里不调用，由派发方在全部子代理完成后保存。',
        parameters: saveParameters(),
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:write'],
    async handler(args, callCtx) {
      const { docId, filename } = args as { docId: string; filename?: string };
      const write = await approveSave(local, callCtx, sessions.require(docId, 'docx'), filename);
      using session = sessions.beginSave(docId, 'docx');
      const { state, title, author: creator, headerFooter = {} } = session.doc as WordDocument;
      const { header, footer, headerAlignment = 'center', footerAlignment = 'center', showPageNumber } = headerFooter;
      const headers: Record<string, Header> = {};
      const footers: Record<string, Footer> = {};

      if (header) {
        headers.default = new Header({
          children: [
            new Paragraph({
              alignment: alignMap[headerAlignment],
              children: splitTextToRuns(header, { italics: true, size: 18 }),
            }),
          ],
        });
      }
      if (footer || showPageNumber) {
        const footerChildren = footer ? splitTextToRuns(footer, { size: 18 }) : [];
        // 页码是 Word 域，打开时按所在页渲染；与页脚文字同处一行时用分隔符隔开
        if (showPageNumber) {
          if (footer) footerChildren.push(new TextRun({ text: ' | ', size: 18 }));
          footerChildren.push(new TextRun({ children: [PageNumber.CURRENT], size: 18 }));
        }
        footers.default = new Footer({
          children: [
            new Paragraph({
              alignment: alignMap[footerAlignment],
              children: footerChildren,
            }),
          ],
        });
      }

      const doc = new Document({
        title: title ? xmlText(title) : undefined,
        creator: xmlText(creator || author),
        numbering: {
          config: Array.from({ length: state.lists + 1 }, (_, n) => ({
            reference: listReference(n),
            levels: Array.from({ length: LIST_LEVELS }, (_, level) => ({
              level,
              format: n ? LevelFormat.DECIMAL : LevelFormat.BULLET,
              text: n ? `%${level + 1}.` : '\u2022',
              alignment: AlignmentType.LEFT,
              // 420 缇是两个五号字宽：第 0 级的编号在左边界，每深一级往右一格
              style: { paragraph: { indent: { left: 420 * (level + 1), hanging: 420 } } },
            })),
          })),
        },
        sections: [
          {
            headers,
            footers,
            children: state.sections,
          },
        ],
      });

      const buffer = await Packer.toBuffer(doc);
      const path = await write(buffer);
      sessions.remove(docId);
      return JSON.stringify({ success: true, path, size: buffer.length, message: `文档已保存：${path}` });
    },
  });
}
