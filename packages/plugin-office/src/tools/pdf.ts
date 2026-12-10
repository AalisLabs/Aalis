import { basename, dirname, join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExecResult, ProcessService } from '@aalis/api-process';
import { prepareCommand, type SandboxService } from '@aalis/api-sandbox';
import type { BoundTools } from '@aalis/api-tools';
import type { ServiceSelection } from '@aalis/core';
import { PageSizes, PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import type { DocSessionManager } from '../session.js';
import { type OfficeLocal, SAVE_FILENAME, saveLocal } from '../utils.js';

// pdf-lib 仅支持 ASCII 标准字体，中文等需要嵌入字体。
// 这里提供基础 PDF 生成，复杂排版建议先生成 docx/pptx/xlsx 后通过 pdf_convert 转换。

interface PdfState {
  pdfDoc: PDFDocument;
  fontSize: number;
  margin: number;
  cursorY: number;
  pageWidth: number;
  pageHeight: number;
}

export function registerPdfTools(
  tools: BoundTools,
  sessions: DocSessionManager,
  local: OfficeLocal,
  /** process 服务的选择层，调用时现查 */
  proc: Pick<ServiceSelection<ProcessService>, 'present' | 'use'>,
  /** 沙箱；不在时转换要在沙箱外执行，按档位要问 */
  sandbox: Pick<ServiceSelection<SandboxService>, 'present' | 'use'>,
) {
  // 辅助：获取或新建页面
  function ensurePage(state: PdfState): ReturnType<PDFDocument['addPage']> {
    const pages = state.pdfDoc.getPages();
    if (pages.length === 0 || state.cursorY < state.margin) {
      const page = state.pdfDoc.addPage([state.pageWidth, state.pageHeight]);
      state.cursorY = state.pageHeight - state.margin;
      return page;
    }
    return pages[pages.length - 1];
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
    async handler(args) {
      const pdfDoc = await PDFDocument.create();
      if (args.title) pdfDoc.setTitle(String(args.title));
      if (args.author) pdfDoc.setAuthor(String(args.author));
      pdfDoc.setCreationDate(new Date());

      const sizes: Record<string, [number, number]> = {
        A4: PageSizes.A4,
        Letter: PageSizes.Letter,
        Legal: PageSizes.Legal,
      };
      const [w, h] = sizes[String(args.pageSize || 'A4')] || PageSizes.A4;
      const margin = args.margin != null ? Number(args.margin) : 50;

      const state: PdfState = {
        pdfDoc,
        fontSize: 12,
        margin,
        cursorY: h - margin,
        pageWidth: w,
        pageHeight: h,
      };

      // 添加第一页
      pdfDoc.addPage([w, h]);

      const docId = sessions.create('pdf', String(args.filename || 'document.pdf'), state);
      return JSON.stringify({ docId, filename: args.filename, message: 'PDF 文档已创建' });
    },
  });

  // ---- pdf_add_text ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'pdf_add_text',
        description: '向 PDF 添加文本。注意：标准字体仅支持 ASCII/Latin 字符，中文请使用 pdf_convert 方案。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            text: { type: 'string', description: '文本内容' },
            fontSize: { type: 'number', description: '字号（磅），默认 12' },
            bold: { type: 'boolean', description: '加粗' },
            x: { type: 'number', description: '自定义 X 坐标（覆盖默认边距）' },
            color: { type: 'string', description: '颜色：hex如 "#FF0000" 或名称 "red"' },
          },
          required: ['docId', 'text'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      const session = sessions.require(String(args.docId));
      const state = session.doc as PdfState;
      let page = ensurePage(state);

      const fontSize = args.fontSize ? Number(args.fontSize) : state.fontSize;
      const fontKey = args.bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica;
      const font = await state.pdfDoc.embedFont(fontKey);

      let color = rgb(0, 0, 0);
      if (args.color) {
        const hex = String(args.color).replace('#', '');
        if (hex.length === 6) {
          color = rgb(
            parseInt(hex.slice(0, 2), 16) / 255,
            parseInt(hex.slice(2, 4), 16) / 255,
            parseInt(hex.slice(4, 6), 16) / 255,
          );
        }
      }

      const text = String(args.text);
      const lines = text.split('\n');
      const x = args.x != null ? Number(args.x) : state.margin;

      for (const line of lines) {
        if (state.cursorY < state.margin) {
          page = state.pdfDoc.addPage([state.pageWidth, state.pageHeight]);
          state.cursorY = state.pageHeight - state.margin;
        }
        page.drawText(line, { x, y: state.cursorY, size: fontSize, font, color });
        state.cursorY -= fontSize * 1.4;
      }

      return JSON.stringify({ success: true, message: `已写入 ${lines.length} 行文本` });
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
      const session = sessions.require(String(args.docId));
      const state = session.doc as PdfState;
      state.pdfDoc.addPage([state.pageWidth, state.pageHeight]);
      state.cursorY = state.pageHeight - state.margin;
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
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            filename: SAVE_FILENAME,
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:write'],
    async handler(args, callCtx) {
      const session = sessions.require(String(args.docId));
      const state = session.doc as PdfState;
      const pdfBytes = await state.pdfDoc.save();
      const path = await saveLocal(local, callCtx, String(args.filename || session.filename), Buffer.from(pdfBytes));
      sessions.remove(session.id);
      return JSON.stringify({
        success: true,
        path,
        pages: state.pdfDoc.getPageCount(),
        size: pdfBytes.length,
        message: `PDF 已保存: ${path}`,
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
      if (!proc.present) throw new Error('PDF 转换需要 process 服务，请启用 @aalis/plugin-process-local。');
      // 转换与 exec 同一类，按档位在沙箱里或本机跑：命令本身、出沙箱的申请、读输入、写输出目录一起交判定；准了经本机文件
      // 视图（认这次批过的目标）取真实路径、建出输出目录，再起转换
      const credential = await local.reach.forCall(ctx);
      const { sessionTmp } = credential;
      if (sessionTmp === undefined) throw new Error('这个会话没有本地效果，不能转换');
      const input = credential.at(String(args.inputPath));
      const outDir = args.outputDir ? credential.at(String(args.outputDir)) : dirname(input);
      const start = await prepareCommand(
        { sandbox, proc: proc.use },
        {
          credential,
          approve: ctx.approveFor,
          escape: ctx.escape,
          requests: [
            { effect: 'read', path: input },
            { effect: 'write', path: outDir },
          ],
        },
      );
      const files = local.storage.local(credential);
      const inputLocal = (await files.stat(input)).path;
      const outDirLocal = await files.mkdir(outDir);
      // LibreOffice 的配置目录放在本会话临时区：沙箱里写得进，也不撞用户自己开着的 LibreOffice
      const profile = `-env:UserInstallation=${pathToFileURL(join(sessionTmp, 'libreoffice')).href}`;

      // 没转成：被中止的回已中止，其余回失败与原因
      const failed = (detail: string) =>
        new Error(
          ctx.signal?.aborted
            ? 'PDF 转换已中止'
            : `PDF 转换失败。请确保已安装 LibreOffice 且 soffice 命令可用。错误: ${detail}`,
        );
      let result: ExecResult;
      try {
        const child = await start({
          cmd: 'soffice',
          args: [profile, '--headless', '--convert-to', 'pdf', '--outdir', outDirLocal, inputLocal],
          cwd: outDirLocal,
          signal: ctx.signal,
        });
        result = await child.wait();
      } catch (e) {
        throw failed(e instanceof Error ? e.message : String(e));
      }
      if (result.code !== 0) throw failed(`退出码 ${result.code ?? result.signal}：${result.stderr.trim()}`);

      const pdf = join(outDirLocal, `${parse(basename(inputLocal)).name}.pdf`);
      return JSON.stringify({ success: true, path: pdf, message: `已转换为 PDF: ${pdf}` });
    },
  });
}
