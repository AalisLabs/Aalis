import { afterEach, describe, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { textPdf } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { accepted } from '../helpers/accepted.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// read_uploaded_file 解析 PDF 时理会调用的中止信号：逐页取文字，页与页之间让出事件循环、看信号；中止时销毁文档，调用以
// 中止原因落定，不按解析失败报、不记解析失败的告警，这次取到的文字不交回。pdf.js 在 Node 里经微任务传消息，一次取
// 全部页时整份解析都不让出事件循环，从 I/O 来的停下要等整份解析完才进得来。上传时内联解析接本插件这次激活的信号，停用时
// 同样中止。
// 逐页取的文字照 unpdf 的 extractText（mergePages）规整空白，与它一次取全部页的结果相同。
// unpdf 是真的，文档对象外包一层：记下取了哪几页、销毁了几次，取页时调 onPage；hangPage 那一页的取页文字一直不回，销毁时
// 按已经取到的交回、不失败（同 pdf.js：等着字体、CMap 时文档被销毁，它把这一页已取到的文字交回），替身交回「zz-截断」。
// 文件默认在群里上传（受众里有别人，上传时不解析），读的时候才解析；上传时内联解析那一条在不在会话表里的会话上传（判不出
// 受众，按内联算）。
// ════════════════════════════════════════════════════════════

const pdf = vi.hoisted(() => ({
  pages: [] as number[],
  onPage: (_n: number) => {},
  destroyed: 0,
  hangPage: 0,
  hung: [] as Array<() => void>,
}));

vi.mock('../../packages/plugin-file-reader/node_modules/unpdf/dist/index.mjs', async importOriginal => {
  type Page = { getTextContent(): Promise<unknown> };
  type Doc = { getPage(n: number): Promise<Page>; loadingTask: { destroy(): Promise<void> } };
  const actual = await importOriginal<{ getDocumentProxy(data: Uint8Array, options?: object): Promise<Doc> }>();
  return {
    ...actual,
    getDocumentProxy: async (data: Uint8Array, options?: object) => {
      const doc = await actual.getDocumentProxy(data, options);
      const getPage = doc.getPage.bind(doc);
      doc.getPage = async n => {
        pdf.pages.push(n);
        pdf.onPage(n);
        if (n !== pdf.hangPage) return getPage(n);
        return {
          getTextContent: () =>
            new Promise(resolve => pdf.hung.push(() => resolve({ items: [{ str: 'zz-截断', hasEOL: false }] }))),
        };
      };
      const destroy = doc.loadingTask.destroy.bind(doc.loadingTask);
      doc.loadingTask.destroy = () => {
        pdf.destroyed++;
        for (const settle of pdf.hung.splice(0)) settle();
        return destroy();
      };
      return doc;
    },
  };
});

const GROUP = 'onebot:<机器人账号>:group:<占位群号>';

/** count 页，第 n 页写「zz-page-<n>」 */
const numberedPages = (count: number) => textPdf(Array.from({ length: count }, (_, i) => `zz-page-${i + 1}`));

const apps: App[] = [];
/** 宿主记下的告警与错误 */
const warns: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  warns.length = 0;
  Object.assign(pdf, { pages: [], onPage: () => {}, destroyed: 0, hangPage: 0, hung: [] });
});

/** 在 sessionId 里（默认在群里）上传一份 PDF（输入阶段的信号是 agentSignal），交回读它的调用 */
async function uploaded(data: Buffer, sessionId = GROUP, agentSignal = new AbortController().signal) {
  const logHub = new LogHub();
  logHub.onEntry(entry => void warns.push(entry.message));
  const app = new App({ logger: new DefaultLogger('app', 'warn', logHub) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  const store = memoryStorage(new Map());
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(sessionManager, sessionTableManager([storedRoom(GROUP)]));
  const handlers: Record<string, (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<unknown>> = {};
  host.provide.use(tools, {
    register: (t: { definition: { function: { name: string } }; handler: (typeof handlers)[string] }) => {
      handlers[t.definition.function.name] = t.handler;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  await app.plugins.register(fileReaderPlugin, {});
  const message: IncomingMessage = {
    content: '看看这个',
    sessionId,
    platform: 'onebot',
    attachments: [
      {
        kind: 'file',
        name: 'zz.pdf',
        mimeType: 'application/pdf',
        data: `data:application/pdf;base64,${data.toString('base64')}`,
      },
    ],
  };
  await host.hooks.use.run('agent:input:before', { message, signal: agentSignal }, async () => {});
  const ref = message.attachments?.[0]?.data;
  return (signal?: AbortSignal) =>
    handlers.read_uploaded_file({ ref }, toolContext({ sessionId, signal })) as Promise<string>;
}

describe('read_uploaded_file 解析 PDF 时理会停下', () => {
  it('不停下时逐页取全部文字，读完销毁文档', async () => {
    const read = await uploaded(numberedPages(3));

    expect(await read()).toContain('zz-page-1\nzz-page-2\nzz-page-3');
    expect(pdf.pages).toEqual([1, 2, 3]);
    expect(pdf.destroyed).toBe(1);
  });

  it('取第一页时从事件循环来的停下：不再取后面的页，以中止原因落定，销毁文档', async () => {
    const read = await uploaded(numberedPages(20));
    const ac = new AbortController();
    const stop = new Error('zz-停下');
    pdf.onPage = n => {
      if (n === 1) setImmediate(() => ac.abort(stop));
    };

    await expect(within(read(ac.signal), 500)).rejects.toBe(stop);
    expect(warns.join('\n')).not.toContain('PDF 解析失败');
    expect(pdf.pages).toEqual([1]);
    expect(pdf.destroyed).toBeGreaterThan(0);
  });

  // 销毁时最后一页的取页文字按已取到的交回，取完全部页之后的那次看信号停下
  it('取最后一页的文字一直不回时停下：销毁文档，以中止原因落定；截断的正文不交回，再读拿到完整正文', async () => {
    const read = await uploaded(numberedPages(2));
    pdf.hangPage = 2;
    const ac = new AbortController();
    const stop = new Error('zz-停下');
    const reading = read(ac.signal);
    await vi.waitFor(() => expect(pdf.hung).toHaveLength(1));
    ac.abort(stop);

    await expect(within(reading, 200)).rejects.toBe(stop);
    expect(warns.join('\n')).not.toContain('PDF 解析失败');
    expect(pdf.destroyed).toBeGreaterThan(0);
    pdf.hangPage = 0;
    expect(await read()).toMatch(/\nzz-page-1\nzz-page-2$/);
  });
});

it('上传时内联解析 PDF、这时停用本插件：解析随之中止，销毁文档，不记解析失败，上传的处理落定', async () => {
  pdf.hangPage = 2;
  const uploading = uploaded(numberedPages(2), 'zz-不在会话表里');
  await vi.waitFor(() => expect(pdf.hung).toHaveLength(1));
  await within(accepted(apps[0].plugins.disable(fileReaderPlugin.name)), 500);

  await within(uploading, 500);
  expect(warns.join('\n')).not.toContain('PDF 解析失败');
  expect(pdf.destroyed).toBeGreaterThan(0);
});

it('上传时内联解析 PDF、这时 agent 停下（输入阶段的信号断开）：解析随之中止，销毁文档，不记解析失败，上传的处理落定', async () => {
  pdf.hangPage = 2;
  const agentStop = new AbortController();
  const uploading = uploaded(numberedPages(2), 'zz-不在会话表里', agentStop.signal);
  await vi.waitFor(() => expect(pdf.hung).toHaveLength(1));
  agentStop.abort();

  await within(uploading, 500);
  expect(warns.join('\n')).not.toContain('PDF 解析失败');
  expect(warns.join('\n'), '中止不按处理失败记').not.toContain('文件处理失败');
  expect(pdf.destroyed).toBeGreaterThan(0);
});

// pdf.js 的告警（读到不规整的文件，停下时销毁文档、在途的取页文字被打断）默认经 console.warn 打到宿主的终端，弄乱终端界面
it('pdf.js 的告警不打到宿主的终端：startxref 指错、要重建索引的 PDF 照样读出，不打告警', async () => {
  const pdfText = numberedPages(1).toString('latin1');
  const broken = Buffer.from(
    pdfText.replace(/startxref\n(\d+)/, (_, at: string) => `startxref\n${Number(at) + 7}`),
    'latin1',
  );
  expect(broken.equals(numberedPages(1)), '防空跑：startxref 确实改了').toBe(false);
  const read = await uploaded(broken);
  const consoleWarn = vi.spyOn(console, 'warn');
  try {
    expect(await read()).toMatch(/zz-page-1$/);
    expect(consoleWarn.mock.calls.filter(([line]) => String(line).startsWith('Warning:'))).toEqual([]);
  } finally {
    consoleWarn.mockRestore();
  }
});

describe('read_uploaded_file 逐页取 PDF 的文字', () => {
  // pdf.js 自己把页里的空白压成一个、去掉行尾的空格；字体的 ToUnicode 把一个字映射成带空格的几个字时它照原样交出
  it('照 unpdf 合并多页的写法规整空白：行内多余的空白压成一个空格，换行两边的空格去掉，连续空行至多留一行', async () => {
    const read = await uploaded(textPdf(['A', 'B', '', '', 'C'], { A: 'zz  a', B: 'zz-b ' }));

    expect(await read()).toMatch(/\n--- 内容 ---\nzz a\nzz-b\n\nC$/);
  });
});
