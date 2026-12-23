import { randomBytes } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type MediaService, media, sessionAttachments } from '../../packages/api-media/src/index.js';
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
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { deflatedZip, jpeg, minimalDocx, storedZip, textPdf } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { sourceProcessService } from '../fixtures/source-process.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { accepted } from '../helpers/accepted.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// read_uploaded_file 解析 PDF 与 DOCX 时经 process 服务起有堆上限的子进程：pdf.js 解出的内容、mammoth 建的元素树都在子进程里，
// 宿主的堆不随之涨。PDF 取出的文字合计、DOCX 解压出的字节合计超过读取上限（maxFileSizeMB）时不交回正文，撑满子进程的堆时它
// 中止，都写读不出「<格式> 解压后超过大小限制」。调用的中止信号断开、本插件关闭时 process 服务停掉子进程，以中止原因落定，不按
// 解析失败报、不记解析失败的告警，取到的文字不交回；上传时内联解析接本插件这次激活的信号，停用时同样中止。process 服务不在时
// PDF 与 DOCX 读不出，写明要启用它。解析的子进程同一时刻至多一个：几份同时要解析时按先后排队，排队中停下、本插件关闭的不起
// 子进程，按中止收尾。
// 逐页取的文字照 unpdf 的 extractText（mergePages）规整空白，与它一次取全部页的结果相同。
// process 服务是本机真的那个（起 node 时同仓包走源码，见 source-process），外包一层记下起过几个子进程、各自的参数、还有几个
// 没退出、各自怎样退出。文件默认在群里上传（受众里有别人，上传时不解析），读的时候才解析；上传时内联解析的几条在不在会话表里的
// 会话上传（判不出受众，按内联算）。
// ════════════════════════════════════════════════════════════

const local = sourceProcessService();
const children = {
  started: 0,
  running: 0,
  /** 这条用例里同时在跑的最多几个 */
  peak: 0,
  args: [] as (readonly string[])[],
  options: [] as SpawnOptions[],
  ended: [] as ExecResult[],
};
const recordedProcess = {
  async execFile(...args: Parameters<ProcessService['execFile']>) {
    children.started++;
    children.args.push(args[1]);
    children.options.push(args[2] ?? {});
    children.peak = Math.max(children.peak, ++children.running);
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
  children.peak = 0;
  children.args.length = 0;
  children.options.length = 0;
  children.ended.length = 0;
});

/**
 * 起一个装了本插件的应用（本插件的配置是 config，withProcess 为假时不提供 process 服务，给了 describeImage 时登记只有它的识图
 * 服务），交回上传的做法：在 sessionId 里（默认在群里）上传几份文件（输入阶段的信号是 agentSignal），交回读各份的调用。上传时
 * 内联解析的，等上传处理落定才交回
 */
async function readerApp({
  config = {},
  withProcess = true,
  describeImage = undefined as MediaService['describeImage'] | undefined,
} = {}) {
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
  if (describeImage) host.provide.use(media, { describeImage } as MediaService);
  await registerNetwork(app);
  await app.plugins.register(fileReaderPlugin, config);
  return async (
    files: { name: string; data: Buffer }[],
    { sessionId = GROUP, agentSignal = new AbortController().signal } = {},
  ) => {
    const message: IncomingMessage = {
      content: '看看这个',
      sessionId,
      platform: 'onebot',
      attachments: files.map(({ name, data }) => ({
        kind: 'file' as const,
        name,
        data: `data:application/octet-stream;base64,${data.toString('base64')}`,
      })),
    };
    await host.hooks.use.run('agent:input:before', { message, signal: agentSignal }, async () => {});
    return (message.attachments ?? []).map(
      ({ data: ref }) =>
        (signal?: AbortSignal) =>
          handlers.get('read_uploaded_file')!({ ref }, { sessionId, signal }),
    );
  };
}

/** 在 sessionId 里（默认在群里）上传一份文件，名字是 name（默认 zz.pdf），交回读它的调用；别的选项见 readerApp */
async function uploaded(
  data: Buffer,
  {
    sessionId,
    name = 'zz.pdf',
    agentSignal,
    ...options
  }: { sessionId?: string; name?: string; agentSignal?: AbortSignal } & Parameters<typeof readerApp>[0] = {},
) {
  const [read] = await (await readerApp(options))([{ name, data }], { sessionId, agentSignal });
  return read;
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
    '读不出 zz.pdf 的内容：没有进程服务，解析不了 PDF，请启用 @aalis/plugin-process-local',
  );
});

describe('read_uploaded_file 逐页取 PDF 的文字', () => {
  // pdf.js 自己把页里的空白压成一个、去掉行尾的空格；字体的 ToUnicode 把一个字映射成带空格的几个字时它照原样交出
  it('照 unpdf 合并多页的写法规整空白：行内多余的空白压成一个空格，换行两边的空格去掉，连续空行至多留一行', async () => {
    const read = await uploaded(textPdf(['A', 'B', '', '', 'C'], { A: 'zz  a', B: 'zz-b ' }));

    expect(await read()).toMatch(/\n---\nzz a\nzz-b\n\nC$/);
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
    const text = whole.slice(whole.indexOf('\n---\n') + '\n---\n'.length);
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

    const length = Number((await read()).match(/原始长度：(\d+) 字符/)?.[1]);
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

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
/** Word 写出的一段一个字：每段都有文字的写法里元素最密、最占堆的（mammoth 按元素建树，堆用量随元素个数涨） */
const ONE_CHAR = '<w:p><w:r><w:t>x</w:t></w:r></w:p>';
/** 默认命名空间写的空段落：一个元素只占 4 字节，比上面的更密 */
const EMPTY = '<p/>';

/** 解压后不超过 mib MiB、接近它的 DOCX，正文是 paragraph 的重复，按 DEFLATE 压缩，只有几 KiB 到十几 KiB */
function denseDocx(mib: number, paragraph: string): Buffer {
  // 另留 2 KiB 给文档的外壳
  const body = paragraph.repeat(Math.floor((mib * 2 ** 20 - 2048) / paragraph.length));
  return deflatedZip({
    'word/document.xml': `<w:document xmlns="${WORD_NS}" xmlns:w="${WORD_NS}"><w:body>${body}</w:body></w:document>`,
  });
}

describe('read_uploaded_file 在子进程里解析 DOCX', () => {
  // 时限按读取上限算：缺省 20 MiB 时 (10 + 5 × 20) 秒
  it('取出正文，读完子进程退出；子进程拿不到宿主的环境变量，时限按读取上限算', async () => {
    const read = await uploaded(minimalDocx(['zz-正文']), { name: 'zz.docx' });

    expect(await read()).toMatch(/\n---\nzz-正文/);
    expect(children.running).toBe(0);
    expect(children.options.map(({ env, timeout }) => ({ env, timeout }))).toEqual([{ env: {}, timeout: 110_000 }]);
  });

  // 取图片要用 mammoth 把文档再整份转一遍：没有要识别的就不转。子进程的最后一个参数是至多交回几张图片
  it.each([
    [{ recognizeDocImages: false }, true, '0'],
    [{ maxDocImages: 0 }, true, '0'],
    [{}, false, '0'],
    [{ maxDocImages: 3 }, true, '3'],
  ])('配置 %o、有识图服务 %s：子进程至多交回 %s 张图片', async (config, withMedia, images) => {
    const read = await uploaded(minimalDocx(['zz-正文'], { 'image1.png': jpeg() }), {
      name: 'zz.docx',
      config,
      describeImage: withMedia ? async () => 'zz-图' : undefined,
    });

    expect(await read()).toContain('zz-正文');
    expect(children.args.map(args => args.at(-1))).toEqual([images]);
  });

  it('解析途中停下：停掉子进程，以中止原因落定，不记解析失败', async () => {
    const read = await uploaded(denseDocx(2, ONE_CHAR), { name: 'zz.docx' });
    const ac = new AbortController();
    const stop = new Error('zz-停下');
    const before = children.started;
    const reading = read(ac.signal);
    await childStarted(before);
    ac.abort(stop);

    await expect(within(reading, 500)).rejects.toBe(stop);
    expect(warns.join('\n')).not.toContain('DOCX 解析失败');
    expect(children.running).toBe(0);
  });

  it('本插件关闭时停掉读工具还没解析完的子进程：那次读以本次激活的中止原因落定，不记解析失败', async () => {
    const read = await uploaded(denseDocx(2, ONE_CHAR), { name: 'zz.docx' });
    const before = children.started;
    const reading = read(new AbortController().signal);
    await childStarted(before);
    await within(accepted(apps[0].plugins.disable(fileReaderPlugin.name)), 500);

    await expect(within(reading, 500)).rejects.toMatchObject({ name: 'AbortError' });
    expect(warns.join('\n')).not.toContain('DOCX 解析失败');
    expect(children.running).toBe(0);
  });

  it('上传时内联解析 DOCX、这时 agent 停下（输入阶段的信号断开）：解析随之中止，子进程退出，不记解析失败，上传的处理落定', async () => {
    const agentStop = new AbortController();
    const before = children.started;
    const uploading = uploaded(denseDocx(2, ONE_CHAR), {
      sessionId: 'zz-不在会话表里',
      name: 'zz.docx',
      agentSignal: agentStop.signal,
    });
    await childStarted(before);
    agentStop.abort();

    await within(uploading, 500);
    expect(warns.join('\n')).not.toContain('DOCX 解析失败');
    expect(warns.join('\n'), '中止不按处理失败记').not.toContain('文件处理失败');
    expect(children.running).toBe(0);
  });

  it('DOCX 坏了（目录还在，一个条目的本地文件头毁了）：子进程交回原因，写读不出「DOCX 解析失败」并记告警', async () => {
    const docx = minimalDocx(['zz-正文']);
    docx.fill(0, docx.indexOf('PK\x03\x04', 4), docx.indexOf('PK\x03\x04', 4) + 4);
    const read = await uploaded(docx, { name: 'zz.docx' });

    await expect(read()).rejects.toThrow('读不出 zz.docx 的内容：DOCX 解析失败：');
    expect(warns.join('\n')).toContain('DOCX 解析失败');
    expect(children.ended.map(({ code }) => code)).toEqual([0]);
  });

  it.each([
    ['截断了、末尾没有目录的 DOCX', 'zz.docx', () => minimalDocx(['zz-正文']).subarray(0, -22)],
    ['不压缩、装着一份 DOCX 的压缩包', 'zz.zip', () => storedZip({ '报告.docx': minimalDocx(['zz-正文']) })],
  ])('%s：写读不出，不起子进程', async (_label, name, data) => {
    const before = children.started;
    const read = await uploaded(data(), { name });

    await expect(read()).rejects.toThrow(`读不出 ${name} 的内容：不是 UTF-8 文本，也不是 PDF 或完整的 DOCX`);
    expect(children.started).toBe(before);
  });

  // 有的网页版 Word 与文档库这样存，主文档由包的关系文件指到
  it('主文档叫 word/document2.xml 的：正文与内嵌图片都取得出', async () => {
    const renamed = minimalDocx(['zz-正文'], { 'image1.png': jpeg() }, entries =>
      storedZip({
        ...Object.fromEntries(
          Object.entries(entries).map(([name, content]) => [name.replace('document.xml', 'document2.xml'), content]),
        ),
        '_rels/.rels':
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" ' +
          'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document2.xml"/></Relationships>',
      }),
    );
    const text = await (await uploaded(renamed, { name: 'zz.docx', describeImage: async () => 'zz-图' }))();
    expect(text).toContain('zz-正文');
    expect(text).toContain('zz-图');
  });

  // 脚注引用指向不在的脚注：取正文时不读脚注，转 HTML 取图片时读它才出错
  it('取图片的那一遍出错：正文照常交回，记一条告警；识图关着时不转这一遍', async () => {
    const broken = minimalDocx(['zz-正文'], {}, entries =>
      storedZip({
        ...entries,
        'word/document.xml': String(entries['word/document.xml']).replace(
          '</w:body>',
          '<w:p><w:r><w:footnoteReference w:id="5"/></w:r></w:p></w:body>',
        ),
      }),
    );
    const describeImage = async () => 'zz-图';

    expect(await (await uploaded(broken, { name: 'zz.docx', describeImage }))()).toContain('zz-正文');
    expect(warns.join('\n')).toContain('DOCX 图片提取失败（仅影响图片识别，正文不受影响）');
    warns.length = 0;
    const off = await uploaded(broken, { name: 'zz.docx', describeImage, config: { recognizeDocImages: false } });
    expect(await off()).toContain('zz-正文');
    expect(warns.join('\n')).not.toContain('DOCX 图片提取失败');
  });

  // 交回的图片写成 base64，收输出的上限按张数算：同一张接近读取上限的图片在文中出现几次就交回几次，与只算正文的上限相比多出好几倍
  it('同一张接近读取上限的图片在文中出现 8 次：子进程照张数交回，8 次都送去识别', async () => {
    const big = Buffer.concat([Buffer.from(jpeg()), randomBytes(900 * 1024)]);
    const repeated = minimalDocx(['zz-正文'], { 'image1.png': big }, entries =>
      storedZip({
        ...entries,
        'word/document.xml': String(entries['word/document.xml']).replace(/<w:p><w:r><w:drawing>.*<\/w:p>/, drawing =>
          drawing.repeat(8),
        ),
      }),
    );
    let described = 0;
    const read = await uploaded(repeated, {
      name: 'zz.docx',
      config: { maxFileSizeMB: 1 },
      describeImage: async () => `zz-图${++described}`,
    });

    expect(await read()).toContain('[图片8: zz-图');
    expect(described).toBe(8);
  });

  // 识图到时或中止时交回的是缺了描述的部分结果：中止的按中止收尾，不当作识别结果为空记告警
  it('读的时候给内嵌图识图途中停下：以中止原因落定，不报识别结果为空', async () => {
    let recognizing!: () => void;
    const started = new Promise<void>(resolve => {
      recognizing = resolve;
    });
    const read = await uploaded(minimalDocx(['zz-正文'], { 'image1.png': jpeg() }), {
      name: 'zz.docx',
      describeImage: (_uri, opts) =>
        new Promise<string>((_, reject) => {
          recognizing();
          opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true });
        }),
    });
    const ac = new AbortController();
    const stop = new Error('zz-停下');
    const reading = read(ac.signal);
    await started;
    ac.abort(stop);

    await expect(within(reading, 500)).rejects.toBe(stop);
    expect(warns.join('\n')).not.toContain('识别结果为空');
  });

  it('没有 process 服务时 DOCX 读不出，写明要启用它', async () => {
    const read = await uploaded(minimalDocx(['zz-正文']), { name: 'zz.docx', withProcess: false });

    await expect(read()).rejects.toThrow(
      '读不出 zz.docx 的内容：没有进程服务，解析不了 DOCX，请启用 @aalis/plugin-process-local',
    );
  });
});

// 压缩后几 KiB 到几十 KiB 的 DOCX 能解出读取上限那么多的 XML，mammoth 建树的堆用量是 XML 的几十到一百多倍：建树放在
// 子进程里，堆上限按读取上限算，读取上限以内、Word 写出的每段都有文字的读得完，更密的撑满的只是子进程
describe('read_uploaded_file 按解析用的堆给 DOCX 把关', () => {
  it('解压后接近读取上限、满是空段落的 DOCX：元素树撑满子进程的堆，子进程中止，写读不出「DOCX 解压后超过大小限制」，宿主照常', async () => {
    const bomb = denseDocx(4, EMPTY);
    expect(bomb.length, '压缩后远小于上限').toBeLessThan(64 * 1024);
    const read = await uploaded(bomb, { name: 'zz.docx', config: { maxFileSizeMB: 4 } });

    await expect(read()).rejects.toThrow('读不出 zz.docx 的内容：DOCX 解压后超过大小限制 (> 4 MiB)');
    expect(children.ended.map(({ signal }) => signal)).toEqual(['SIGABRT']);
    expect(warns.join('\n')).not.toContain('DOCX 解析失败');
    expect(await uploaded(minimalDocx(['zz-正文']), { name: 'zz.docx' }).then(again => again())).toContain('zz-正文');
  });

  it('解压后接近读取上限、每段一个字的 DOCX：取正文与取图片的两遍都在子进程的堆上限以内，读得完', async () => {
    const read = await uploaded(denseDocx(4, ONE_CHAR), {
      name: 'zz.docx',
      config: { maxFileSizeMB: 4 },
      describeImage: async () => 'zz-图',
    });

    expect(await read()).toMatch(/\n---\nx\n\nx\n\n/);
    expect(children.args.map(args => args.at(-1))).toEqual(['8']);
    expect(warns.join('\n'), '没有内嵌图片时不报识别结果为空').not.toContain('识别结果为空');
    expect(children.ended.map(({ code }) => code)).toEqual([0]);
  });
});

/** 等后来的排进解析的队：读字节、判附件与存会话附件都在内存里，100 毫秒里早已排上 */
const queuedUp = () => new Promise(resolve => setTimeout(resolve, 100));

/** 起过的子进程各跑的是哪个脚本 */
const scripts = () => children.args.map(args => /(pdf|docx)-child/.exec(args[1])?.[0]);

// 每个解析的子进程的堆按读取上限给，模型一轮并行读几份、上传时内联解析的同时读别的，同时起几个就占几倍：同一时刻至多起一个，
// 后来的按先后排队。排队中停下的不起子进程，按中止收尾
describe('解析 PDF 与 DOCX 的子进程同一时刻至多一个', () => {
  it('读工具并行读几份 PDF 与 DOCX、其间上传时内联解析两份：子进程一个接一个起，各份照常读出', async () => {
    const upload = await readerApp();
    const reads = await upload([
      { name: 'zz-1.pdf', data: textPdf(['zz-1']) },
      { name: 'zz-2.docx', data: minimalDocx(['zz-2']) },
      { name: 'zz-3.pdf', data: textPdf(['zz-3']) },
      { name: 'zz-4.docx', data: minimalDocx(['zz-4']) },
    ]);
    const before = children.started;
    const reading = Promise.all(reads.map(read => read()));
    const inline = upload(
      [
        { name: 'zz-5.docx', data: minimalDocx(['zz-5']) },
        { name: 'zz-6.pdf', data: textPdf(['zz-6']) },
      ],
      { sessionId: 'zz-不在会话表里' },
    );

    const texts = await reading;
    await inline;
    for (const [i, text] of texts.entries()) expect(text).toContain(`\n---\nzz-${i + 1}`);
    expect(children.started, '上传时内联解析的两份也起了子进程').toBe(before + 6);
    expect(children.peak).toBe(1);
    // 排队等过的那几次轮到时摘掉自己的监听：不带信号的读排队时挂在本插件这次激活的信号上
    for (const { signal } of children.options) expect(getEventListeners(signal!, 'abort')).toEqual([]);
  });

  it('排队中的读工具调用与上传时内联解析停下：不起子进程，以中止原因落定，不记解析失败；排在后面的照常读出', async () => {
    const upload = await readerApp({ config: { maxFileSizeMB: 4 } });
    const [slow, queued, after] = await upload([
      { name: 'zz-1.docx', data: denseDocx(4, ONE_CHAR) },
      { name: 'zz-2.pdf', data: textPdf(['zz-2']) },
      { name: 'zz-3.docx', data: minimalDocx(['zz-3']) },
    ]);
    const before = children.started;
    const first = slow();
    await childStarted(before);
    const ac = new AbortController();
    const stop = new Error('zz-停下');
    const waiting = queued(ac.signal);
    const agentStop = new AbortController();
    const uploading = upload([{ name: 'zz-4.pdf', data: textPdf(['zz-4']) }], {
      sessionId: 'zz-不在会话表里',
      agentSignal: agentStop.signal,
    });
    const last = after();
    await queuedUp();
    expect(children.started, '前一份还在解析，后面的都在排队').toBe(before + 1);
    ac.abort(stop);
    agentStop.abort();

    await expect(within(waiting, 500)).rejects.toBe(stop);
    await within(uploading, 500);
    expect(await first).toContain('\n---\nx\n\nx');
    expect(await last).toContain('\n---\nzz-3');
    expect(scripts()).toEqual(['docx-child', 'docx-child']);
    expect(children.peak, '停下的不占位置，排在后面的照样等在跑的那个退出').toBe(1);
    expect(warns.join('\n')).not.toMatch(/解析失败|文件处理失败/);
  });

  it('本插件关闭时排队中的读与上传时内联解析都以本次激活的中止原因落定，不起子进程', async () => {
    const upload = await readerApp({ config: { maxFileSizeMB: 4 } });
    const [slow, queuedPdf, queuedDocx] = await upload([
      { name: 'zz-1.docx', data: denseDocx(4, ONE_CHAR) },
      { name: 'zz-2.pdf', data: textPdf(['zz-2']) },
      { name: 'zz-3.docx', data: minimalDocx(['zz-3']) },
    ]);
    const before = children.started;
    const first = slow();
    await childStarted(before);
    const waiting = [queuedPdf(), queuedDocx(new AbortController().signal)];
    const uploading = upload([{ name: 'zz-4.pdf', data: textPdf(['zz-4']) }], { sessionId: 'zz-不在会话表里' });
    await queuedUp();
    expect(children.started, '前一份还在解析，后面的都在排队').toBe(before + 1);
    await within(accepted(apps[0].plugins.disable(fileReaderPlugin.name)), 500);

    await Promise.all(
      [first, ...waiting].map(reading => expect(within(reading, 500)).rejects.toMatchObject({ name: 'AbortError' })),
    );
    await within(uploading, 500);
    expect(scripts()).toEqual(['docx-child']);
    expect(children.running).toBe(0);
    expect(warns.join('\n')).not.toMatch(/解析失败|文件处理失败/);
  });
});
