import { dirname, join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ProcessService } from '@aalis/api-process';
import { prepareCommand, type SandboxService } from '@aalis/api-sandbox';
import type { BoundTools } from '@aalis/api-tools';
import type { Logger, ServiceSelection } from '@aalis/core';
import { detectDocumentFormat } from '@aalis/util-file-signature';
import { PageSizes, PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import type { DocSessionManager } from '../session.js';
import { approveSave, documentPath, type OfficeLocal, saveParameters } from '../utils.js';

// Helvetica 和 Helvetica-Bold 使用 WinAnsi 编码，中文等需要嵌入字体。
// 这里提供基础 PDF 生成，复杂排版建议先生成 docx/pptx/xlsx 后通过 pdf_convert 转换。

interface PdfState {
  pdfDoc: PDFDocument;
  margin: number;
  /** 下一行文字的上沿 */
  cursorY: number;
  pageWidth: number;
  pageHeight: number;
}

/**
 * 把一行折成几行，每行 fits：在空格处断，断处的空格不画；一个词比一整行还宽时逐字断，一个字也放不下时报错。标准字体只写得了
 * 西文（中日韩文字编码时就报错），所以只在空格处断
 */
function wrap(line: string, fits: (row: string) => boolean): string[] {
  const rows: string[] = [];
  let row = '';
  for (const word of line.match(/ *[^ ]+/g) ?? []) {
    if (fits(row + word)) {
      row += word;
      continue;
    }
    const rest = row ? word.trimStart() : word;
    if (row) rows.push(row);
    row = '';
    for (const char of rest) {
      if (row && !fits(row + char)) {
        rows.push(row);
        row = '';
      }
      if (!row && !fits(char)) throw new Error('字号过大或 x 太靠右，一行放不下一个字');
      row += char;
    }
  }
  return [...rows, row];
}

export function registerPdfTools(
  tools: BoundTools,
  sessions: DocSessionManager,
  local: OfficeLocal,
  /** process 服务的选择层，调用时现查 */
  proc: Pick<ServiceSelection<ProcessService>, 'present' | 'use'>,
  /** 沙箱；不在时转换要在沙箱外执行，按档位要问 */
  sandbox: Pick<ServiceSelection<SandboxService>, 'present' | 'use'>,
  logger: Logger,
) {
  function addPage(state: PdfState) {
    const page = state.pdfDoc.addPage([state.pageWidth, state.pageHeight]);
    state.cursorY = state.pageHeight - state.margin;
    return page;
  }

  // ---- pdf_create ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'pdf_create',
        description: '创建新的 PDF 文档会话。适合简单文本报告。复杂排版建议先创建 Word/PPT 文档再用 pdf_convert 转换。',
        parameters: {
          type: 'object',
          properties: {
            filename: {
              type: 'string',
              description: '保存到哪：文件名或相对当前目录的路径（如 report.pdf），或绝对路径',
            },
            title: { type: 'string', description: '文档标题（元数据）' },
            author: { type: 'string', description: '作者' },
            pageSize: { type: 'string', enum: ['A4', 'Letter', 'Legal'], description: '页面大小，默认 A4' },
            margin: { type: 'number', description: '页边距（点），默认 50' },
          },
          required: ['filename'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args, callCtx) {
      type Create = {
        filename: string;
        title?: string;
        author?: string;
        pageSize?: 'A4' | 'Letter' | 'Legal';
        margin?: number;
      };
      const { filename, title, author, pageSize = 'A4', margin = 50 } = args as Create;
      const path = documentPath(await local.reach.forCall(callCtx), filename);
      const [w, h] = PageSizes[pageSize];
      if (margin < 0 || margin * 2 >= Math.min(w, h))
        throw new Error('页边距不能为负，两侧之和必须小于页面的宽度和高度');
      const pdfDoc = await PDFDocument.create();
      if (title) pdfDoc.setTitle(title);
      if (author) pdfDoc.setAuthor(author);
      pdfDoc.setCreationDate(new Date());

      const state: PdfState = {
        pdfDoc,
        margin,
        cursorY: h - margin,
        pageWidth: w,
        pageHeight: h,
      };

      // 添加第一页
      pdfDoc.addPage([w, h]);

      const docId = sessions.create('pdf', path, state);
      return JSON.stringify({ docId, filename, message: 'PDF 文档已创建' });
    },
  });

  // ---- pdf_add_text ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'pdf_add_text',
        description:
          '向 PDF 添加文本。按正文区宽度自动折行：在空格处断，比一行还长的词逐字断；写到页底另起一页。' +
          '注意：标准字体能写英文、带重音的西欧字母与常见符号（如 €），写不了中文，中文请使用 pdf_convert 方案。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            text: { type: 'string', description: '文本内容' },
            fontSize: { type: 'number', exclusiveMinimum: 0, description: '字号（磅），默认 12' },
            bold: { type: 'boolean', description: '加粗' },
            x: { type: 'number', description: '左端的 X 坐标（磅，不小于 0，覆盖左边距）；文字从这里写到右边距处折行' },
            color: {
              type: 'string',
              description: '六位十六进制颜色（如 #FF0000），或 red、black、white、green、blue、yellow',
            },
          },
          required: ['docId', 'text'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type TextArgs = { docId: string; text: string; fontSize?: number; bold?: boolean; color?: string; x?: number };
      const { docId, text, fontSize: size, bold, color: ink = 'black', x: left } = args as TextArgs;
      const state = sessions.require(docId, 'pdf').doc as PdfState;

      const fontSize = size ?? 12;
      if (!(fontSize > 0)) throw new Error(`字号 ${fontSize} 须大于 0`);
      const fontKey = bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica;
      const font = await state.pdfDoc.embedFont(fontKey);
      sessions.require(docId);

      const colors: Record<string, string> = {
        red: 'ff0000',
        black: '000000',
        white: 'ffffff',
        green: '008000',
        blue: '0000ff',
        yellow: 'ffff00',
      };
      const input = ink.toLowerCase();
      const hex = colors[input] ?? input.replace(/^#/, '');
      if (!/^[0-9a-f]{6}$/.test(hex)) throw new Error('无效的文字颜色');
      const value = Number.parseInt(hex, 16);
      const color = rgb((value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255);
      const x = left ?? state.margin;
      if (x < 0) throw new Error('x 不能为负');
      const ascent = font.heightAtSize(fontSize, { descender: false });
      if (ascent > state.pageHeight - 2 * state.margin) throw new Error(`字号 ${fontSize} 过大，一行高过页面的正文区`);
      // 全部行都折好（量宽时逐字编码，写不了的字在这里报错）之后才翻页和绘制
      const width = state.pageWidth - state.margin - x;
      const rows = text
        .split(/\r\n?|\n/)
        .flatMap(line => wrap(line, row => font.widthOfTextAtSize(row, fontSize) <= width));
      let page = state.pdfDoc.getPage(state.pdfDoc.getPageCount() - 1);
      for (const row of rows) {
        if (state.cursorY - ascent < state.margin) page = addPage(state);
        page.drawText(row, { x, y: state.cursorY - ascent, size: fontSize, font, color });
        state.cursorY -= fontSize * 1.4;
      }

      return JSON.stringify({ success: true, message: `已写入 ${rows.length} 行文本` });
    },
  });

  // ---- pdf_add_page ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'pdf_add_page',
        description: '向 PDF 添加新页面。',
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
      const session = sessions.require(args.docId as string, 'pdf');
      const state = session.doc as PdfState;
      addPage(state);
      return JSON.stringify({ success: true, message: '新页面已添加' });
    },
  });

  // ---- pdf_save ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'pdf_save',
        description: '保存 PDF 文档到文件并释放会话。',
        parameters: saveParameters(),
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:write'],
    async handler(args, callCtx) {
      const { docId, filename } = args as { docId: string; filename?: string };
      const write = await approveSave(local, callCtx, sessions.require(docId, 'pdf'), filename);
      using session = sessions.beginSave(docId, 'pdf');
      const state = session.doc as PdfState;
      const pdfBytes = await state.pdfDoc.save();
      const path = await write(pdfBytes);
      sessions.remove(docId);
      return JSON.stringify({
        success: true,
        path,
        pages: state.pdfDoc.getPageCount(),
        size: pdfBytes.length,
        message: `PDF 已保存：${path}`,
      });
    },
  });

  // ---- pdf_convert ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'pdf_convert',
        description: '将 Office 文档（docx/pptx/xlsx）转换为 PDF。需要系统安装 LibreOffice（soffice 命令）。',
        parameters: {
          type: 'object',
          properties: {
            inputPath: { type: 'string', description: '输入文件：绝对路径，或相对当前目录的路径' },
            outputDir: {
              type: 'string',
              description: '输出目录：绝对路径，或相对当前目录的路径；默认与输入文件同目录',
            },
          },
          required: ['inputPath'],
        },
      },
    },
    // 转换大文档可能很久：等多久由执行器的让出时限管，停只认执行器给这次调用的中止信号。失败一律抛出，执行器转成 error
    background: {},
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:exec', 'local:read', 'local:write', 'local:network'],
    sandboxed: true,
    async handler(args, ctx) {
      const { inputPath, outputDir } = args as { inputPath: string; outputDir?: string };
      if (!proc.present) throw new Error('没有进程服务，转换不了 PDF，请启用 @aalis/plugin-process-local');
      // 写许可只认批过的路径，输出目录和文件都要随命令一起交判定。
      const credential = await local.reach.forCall(ctx);
      const { sessionTmp } = credential;
      if (sessionTmp === undefined) throw new Error('这个会话没有本地效果，不能转换');
      const input = credential.at(inputPath);
      const outDir = outputDir ? credential.at(outputDir) : dirname(input);
      const pdfName = (path: string) => `${parse(path).name}.pdf`;
      const targetName = pdfName(input);
      // LibreOffice 启动时要在 /tmp 或 /var/tmp 里建一个 socket，不看 TMPDIR；Linux 的沙箱里两处都写不进，起不来。macOS 的沙箱里批了写
      // 也建不出 socket（它另有一份许建的目录），不申请
      const socketDir = process.platform === 'linux' ? ['/var/tmp'] : [];
      const start = await prepareCommand(
        { sandbox, proc: proc.use },
        {
          credential,
          approve: ctx.approveFor,
          escape: { ...ctx.escape, write: [...(ctx.escape?.write ?? []), ...socketDir] },
          requests: [
            { effect: 'read', path: input },
            { effect: 'write', path: outDir },
            { effect: 'write', path: join(outDir, targetName) },
          ],
        },
      );
      const files = local.storage.local(credential);
      const inputLocal = (await files.stat(input)).path;
      const outDirLocal = await files.mkdir(outDir);
      // 每次转换独用一个临时目录。进程以零退出也可能没有产物，不能把目标位置的同名文件当成本次结果。
      const staging = await files.mkdir(join(sessionTmp, `pdf-${crypto.randomUUID()}`));
      const profile = `-env:UserInstallation=${pathToFileURL(join(staging, 'profile')).href}`;
      // 命令的错误输出，转换成了也交回：沙箱在里面写明改了哪些文件的名、没联网
      let said = '';

      try {
        const child = await start({
          cmd: 'soffice',
          args: [profile, '--headless', '--convert-to', 'pdf', '--outdir', staging, inputLocal],
          cwd: outDirLocal,
          signal: ctx.signal,
        });
        const result = await child.wait();
        said = result.stderr.trim();
        if (result.code !== 0) {
          said ||= result.stdout.trim();
          throw new Error(`退出码 ${result.code ?? result.signal}`);
        }
        const bytes = await files.readFile(join(staging, pdfName(inputLocal)));
        if (typeof bytes === 'string' || detectDocumentFormat(bytes.subarray(0, 5)) !== 'PDF')
          throw new Error('未生成 PDF');
        ctx.signal?.throwIfAborted();
        const pdf = await files.writeFile(join(outDirLocal, targetName), bytes);
        return JSON.stringify({
          success: true,
          path: pdf,
          message: `已转换为 PDF：${pdf}`,
          ...(said && { stderr: said }),
        });
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        const why = ctx.signal?.aborted
          ? 'PDF 转换已中止'
          : `PDF 转换失败。请确保已安装 LibreOffice 且 soffice 命令可用。错误：${detail}`;
        throw new Error(said ? `${why}：${said}` : why);
      } finally {
        // 删不掉临时目录不改这次的结果：PDF 已写好的照回成功，转换失败的照回原因
        await files.delete(staging).catch((e: unknown) => {
          logger.warn(`PDF 转换的临时目录 ${staging} 没删掉：${e instanceof Error ? e.message : String(e)}`);
        });
      }
    },
  });
}
