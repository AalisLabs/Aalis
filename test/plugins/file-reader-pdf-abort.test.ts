import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import {
  type ExecResult,
  type ProcessService,
  processService,
  type SpawnOptions,
} from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { textPdf } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { accepted } from '../helpers/accepted.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// read_uploaded_file 解析 PDF 时经 process 服务起子进程逐页取文字，子进程的堆有上限：pdf.js 解出的内容与取出的文字项都在
// 子进程里，宿主的堆不随之涨。取出的文字合计超过读取上限（maxFileSizeMB）时不交回正文，撑满子进程的堆时它中止，两种都写
// 读不出「PDF 解压后超过大小限制」。调用的中止信号断开、本插件关闭时 process 服务停掉子进程，以中止原因落定，不按解析失败
// 报、不记解析失败的告警，取到的文字不交回；上传时内联解析接本插件这次激活的信号，停用时同样中止。process 服务不在时 PDF
// 读不出，写明要启用它。
// 逐页取的文字照 unpdf 的 extractText（mergePages）规整空白，与它一次取全部页的结果相同。
// process 服务是本机真的那个，外包一层记下起过几个子进程、还有几个没退出、各自怎样退出。文件默认在群里上传（受众里有别人，
// 上传时不解析），读的时候才解析；上传时内联解析的几条在不在会话表里的会话上传（判不出受众，按内联算）。
// ════════════════════════════════════════════════════════════

const local = new LocalProcessService({} as never);
const children = { started: 0, running: 0, options: [] as SpawnOptions[], ended: [] as ExecResult[] };
const recordedProcess = {
  async execFile(...args: Parameters<ProcessService['execFile']>) {
    children.started++;
    children.options.push(args[2] ?? {});
    children.running++;
    try {
      const result = await local.execFile(...args);
      children.ended.push(result);
      return result;
    } catch (err) {
      // 本机的 process 服务按非 0 退出 reject 时带上结果
      children.ended.push((err as { result: ExecResult }).result);
      throw err;
    } finally {
      children.running--;
    }
  },
} as ProcessService;

const GROUP = 'onebot:<机器人账号>:group:<占位群号>';

/** count 页，第 n 页写「zz-page-<n>」 */
const numberedPages = (count: number) => textPdf(Array.from({ length: count }, (_, i) => `zz-page-${i + 1}`));

/**
 * pages 页的 PDF，各页共用一份内容流：decodedMB MiB 的文字操作（两行来回挪，文字都在页面里），按 FlateDecode 压缩，文件只有
 * 几十 KiB
 */
function flatePdf(decodedMB: number, pages = 1): Buffer {
  const unit = `(${'A'.repeat(42)}) Tj 0 -14 Td\n(${'B'.repeat(42)}) Tj 0 14 Td\n`;
  const content = `BT /F1 12 Tf 72 700 Td\n${unit.repeat(Math.floor((decodedMB * 2 ** 20) / unit.length))}ET\n`;
  const stream = deflateSync(Buffer.from(content), { level: 9 });
  const pageIds = Array.from({ length: pages }, (_, i) => i + 5);
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages} >>`,
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pageIds.map(
      () =>
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R /Resources << /Font << /F1 4 0 R >> >> >>',
    ),
  ];
  const parts = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let length = parts[0].length;
  objs.forEach((o, i) => {
    offsets.push(length);
    const part =
      o === null
        ? Buffer.concat([
            Buffer.from(`${i + 1} 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`),
            stream,
            Buffer.from('\nendstream\nendobj\n'),
          ])
        : Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`);
    parts.push(part);
    length += part.length;
  });
  parts.push(
    Buffer.from(
      `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}` +
        `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

const apps: App[] = [];
/** 宿主记下的告警与错误 */
const warns: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  warns.length = 0;
  children.options.length = 0;
  children.ended.length = 0;
});

/**
 * 在 sessionId 里（默认在群里）上传一份 PDF（输入阶段的信号是 agentSignal，本插件的配置是 config，withProcess 为假时不提供
 * process 服务），交回读它的调用。上传时内联解析的，等上传处理落定才交回
 */
async function uploaded(
  data: Buffer,
  { sessionId = GROUP, agentSignal = new AbortController().signal, config = {}, withProcess = true } = {},
) {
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
  const { handlers, service } = recordToolCalls();
  host.provide.use(tools, service);
  if (withProcess) host.provide.use(processService, recordedProcess);
  await registerNetwork(app);
  await app.plugins.register(fileReaderPlugin, config);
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
  return (signal?: AbortSignal) => handlers.get('read_uploaded_file')!({ ref }, { sessionId, signal });
}

/** 上传到不在会话表里的会话（上传时内联解析），交回上传的处理 */
function uploadedInline(data: Buffer, agentSignal?: AbortSignal) {
  return uploaded(data, { sessionId: 'zz-不在会话表里', agentSignal });
}

/** 等这次取文字的子进程起来：解出 10 MiB 内容的那一页要取一秒多 */
async function childStarted(before: number) {
  await vi.waitFor(() => expect(children.started).toBe(before + 1));
}

describe('read_uploaded_file 解析 PDF 时理会停下', () => {
  // 子进程的环境整份由 env 给（替换宿主的，不叠加）：给空的，宿主环境里的密钥带不过去。时限按读取上限算：缺省 20 MiB 时
  // (10 + 2 × 20) 秒
  it('不停下时取出全部页的文字，读完子进程退出；子进程拿不到宿主的环境变量，时限按读取上限算', async () => {
    const read = await uploaded(numberedPages(3));

    expect(await read()).toContain('zz-page-1\nzz-page-2\nzz-page-3');
    expect(children.running).toBe(0);
    expect(children.options.map(({ env, timeout }) => ({ env, timeout }))).toEqual([{ env: {}, timeout: 50_000 }]);
  });

  it('取文字途中停下：停掉子进程，以中止原因落定，不记解析失败', async () => {
    const read = await uploaded(flatePdf(10));
    const ac = new AbortController();
    const stop = new Error('zz-停下');
    const before = children.started;
    const reading = read(ac.signal);
    await childStarted(before);
    ac.abort(stop);

    await expect(within(reading, 500)).rejects.toBe(stop);
    expect(warns.join('\n')).not.toContain('PDF 解析失败');
    expect(children.running).toBe(0);
  });

  it('本插件关闭时停掉读工具还没取完的子进程：那次读以本次激活的中止原因落定，不记解析失败', async () => {
    const read = await uploaded(flatePdf(10));
    const before = children.started;
    const reading = read(new AbortController().signal);
    await childStarted(before);
    await within(accepted(apps[0].plugins.disable(fileReaderPlugin.name)), 500);

    await expect(within(reading, 500)).rejects.toMatchObject({ name: 'AbortError' });
    expect(warns.join('\n')).not.toContain('PDF 解析失败');
    expect(children.running).toBe(0);
  });
});

it('上传时内联解析 PDF、这时停用本插件：解析随之中止，子进程退出，不记解析失败，上传的处理落定', async () => {
  const before = children.started;
  const uploading = uploadedInline(flatePdf(10));
  await childStarted(before);
  await within(accepted(apps[0].plugins.disable(fileReaderPlugin.name)), 500);

  await within(uploading, 500);
  expect(warns.join('\n')).not.toContain('PDF 解析失败');
  expect(children.running).toBe(0);
});

it('上传时内联解析 PDF、这时 agent 停下（输入阶段的信号断开）：解析随之中止，子进程退出，不记解析失败，上传的处理落定', async () => {
  const agentStop = new AbortController();
  const before = children.started;
  const uploading = uploadedInline(flatePdf(10), agentStop.signal);
  await childStarted(before);
  agentStop.abort();

  await within(uploading, 500);
  expect(warns.join('\n')).not.toContain('PDF 解析失败');
  expect(warns.join('\n'), '中止不按处理失败记').not.toContain('文件处理失败');
  expect(children.running).toBe(0);
});

// pdf.js 的告警（读到不规整的文件）默认经 console.warn 打到子进程的标准错误，与标准输出合计占 process 服务收输出的上限
it('pdf.js 不打告警：startxref 指错、要重建索引的 PDF 照样读出，子进程的标准错误是空的', async () => {
  const pdfText = numberedPages(1).toString('latin1');
  const broken = Buffer.from(
    pdfText.replace(/startxref\n(\d+)/, (_, at: string) => `startxref\n${Number(at) + 7}`),
    'latin1',
  );
  expect(broken.equals(numberedPages(1)), '防空跑：startxref 确实改了').toBe(false);
  const read = await uploaded(broken);

  expect(await read()).toMatch(/zz-page-1$/);
  expect(children.ended.map(({ stderr }) => stderr)).toEqual(['']);
});

it('没有 process 服务时 PDF 读不出，写明要启用它', async () => {
  const read = await uploaded(numberedPages(1), { withProcess: false });

  await expect(read()).rejects.toThrow(
    '读不出 zz.pdf 的内容：PDF 解析需要 process 服务，请启用 @aalis/plugin-process-local',
  );
});

describe('read_uploaded_file 逐页取 PDF 的文字', () => {
  // pdf.js 自己把页里的空白压成一个、去掉行尾的空格；字体的 ToUnicode 把一个字映射成带空格的几个字时它照原样交出
  it('照 unpdf 合并多页的写法规整空白：行内多余的空白压成一个空格，换行两边的空格去掉，连续空行至多留一行', async () => {
    const read = await uploaded(textPdf(['A', 'B', '', '', 'C'], { A: 'zz  a', B: 'zz-b ' }));

    expect(await read()).toMatch(/\n--- 内容 ---\nzz a\nzz-b\n\nC$/);
  });
});

// 几十 KiB 的 PDF 能解出几百 MiB 的内容，按文件大小把关挡不住：取出的文字与取文字用的堆都按读取上限算
describe('read_uploaded_file 按取出的内容给 PDF 把关', () => {
  it('取出的文字合计超过 maxFileSizeMB：不交回正文，写读不出「PDF 解压后超过大小限制」', async () => {
    const pdf = flatePdf(2);
    expect(pdf.length).toBeLessThan(2 ** 20);
    const read = await uploaded(pdf, { config: { maxFileSizeMB: 1 } });

    await expect(read()).rejects.toThrow('读不出 zz.pdf 的内容：PDF 解压后超过大小限制 (> 1 MiB)');
    expect(children.ended.map(({ code }) => code)).toEqual([0]);
  });

  // 共用一份内容流的页，每页都按它取出的文字算：只数解出的内容挡不住
  it('各页取出的文字合计超过 maxFileSizeMB：每页都不超也写读不出', async () => {
    const single = await uploaded(flatePdf(1), { config: { maxFileSizeMB: 1 } });
    expect(await single(), '防空跑：一页不超').toContain(`${'A'.repeat(42)}\n${'B'.repeat(42)}`);
    const read = await uploaded(flatePdf(1, 2), { config: { maxFileSizeMB: 1 } });

    await expect(read()).rejects.toThrow('读不出 zz.pdf 的内容：PDF 解压后超过大小限制 (> 1 MiB)');
  });

  // 字体把每个字形映射成 50 个汉字：取出的文字没有要规整的空白，交回的正文就是取出的全部文字。读取上限按字节给，配置可以是小数
  it('取出的文字按 UTF-8 字节数正好等于读取上限时照常交回，多一个字节就写读不出', async () => {
    const pdf = textPdf(['A'.repeat(30)], { A: '中'.repeat(50) });
    const whole = await (await uploaded(pdf))();
    const text = whole.slice(whole.indexOf('--- 内容 ---\n') + '--- 内容 ---\n'.length);
    const bytes = Buffer.byteLength(text);
    expect(pdf.length, '防空跑：文件本身没超上限').toBeLessThan(bytes - 1);

    expect(await (await uploaded(pdf, { config: { maxFileSizeMB: bytes / 2 ** 20 } }))()).toBe(whole);
    await expect((await uploaded(pdf, { config: { maxFileSizeMB: (bytes - 1) / 2 ** 20 } }))()).rejects.toThrow(
      'PDF 解压后超过大小限制',
    );
  });

  // 标准输出是 JSON，经 process 服务收；它缺省只收 10 MiB，文字多过这些的照样要收全
  it('取出的文字超过 10 MiB、没超 maxFileSizeMB：照常交回', async () => {
    const read = await uploaded(flatePdf(16));

    const length = Number((await read()).match(/原始长度: (\d+) 字符/)?.[1]);
    expect(length).toBeGreaterThan(10 * 2 ** 20);
    expect(children.ended.map(({ code }) => code)).toEqual([0]);
  });

  it('解出的内容撑满子进程的堆：子进程中止，同样写读不出「PDF 解压后超过大小限制」，宿主照常', async () => {
    const read = await uploaded(flatePdf(50), { config: { maxFileSizeMB: 1 } });

    await expect(read()).rejects.toThrow('读不出 zz.pdf 的内容：PDF 解压后超过大小限制 (> 1 MiB)');
    // V8 撑满堆时中止进程（SIGABRT）
    expect(children.ended.map(({ signal }) => signal)).toEqual(['SIGABRT']);
    expect(warns.join('\n')).not.toContain('PDF 解析失败');
    expect(await uploaded(numberedPages(1)).then(again => again())).toMatch(/zz-page-1$/);
  });
});
