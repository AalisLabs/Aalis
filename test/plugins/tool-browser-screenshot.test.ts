import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { attachmentInScope, sessionDirName } from '../../packages/api-media/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, type ToolExecutionResult, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, type BoundOf, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 浏览器工具的两条实证缺陷（真 Chromium + 真本机 http 服务 + 真 fs）：
//
//   1) browser_screenshot 把整张 PNG 的 base64 放入工具文本结果——模型看不到图，
//      几十万字符灌进上下文还落进历史。交付形态定死：一律先存成会话附件拿 URI（会话附件服务由会话管理提供），
//      content 恒带 ref（文件名带内容哈希，同图零增量），调用方接得住图
//      时再把图随结果附上；两种情况 content 都不含 base64，note 按有没有附图分写。
//   2) ensureBrowser 只判句柄非空，Chromium 崩溃/被杀后所有 browser_* 永久失效
//      到插件 reload，pages 表还列着死页面。
// 另测浏览器页（webui-server 的真实登记表）：过登记门槛，开关页面推 invalidate，关不存在的页面回错误。
//
// 不外发：测试启动的 Chrome 去掉插件给的本机代理、也不走系统代理，直连本机 http 服务，Chrome 自己的后台请求出不了本机
// （见下方 launch 替身）。
// ════════════════════════════════════════════════════════════

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;

// 测试里启动的 Chrome 去掉插件给的本机代理，追加两个参数：不走代理；除 127.0.0.1 外的主机一律映射到 127.0.0.1:1。
// 不映射成「解析不到」：导航因解析失败出错时，Chrome 会拿公网域名做一次 DNS 探测
vi.mock(
  '../../packages/util-node-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js',
  async importOriginal => {
    // 只声明用到的部分，不经类型导入引用 puppeteer
    type Launch = (options?: { args?: string[] } & Record<string, unknown>) => Promise<unknown>;
    const actual = await importOriginal<{ launch: Launch; default: Record<string, unknown> }>();
    const launch: Launch = options =>
      actual.launch({
        ...options,
        args: [
          ...(options?.args ?? []).filter(arg => !arg.startsWith('--proxy-server=')),
          '--no-proxy-server',
          '--host-resolver-rules=MAP * 127.0.0.1:1, EXCLUDE 127.0.0.1',
        ],
      });
    return { ...actual, default: { ...actual.default, launch }, launch };
  },
);

const PAGE_HTML = '<html><title>截图页</title><body style="background:#3b82f6"><h1>hello</h1></body></html>';

/** 宿主侧要用的能力：发布桩服务 + 动态取 storage 实例挂 spy */
const hostUses = { provide, services };

let base: string;
let app: App;
let host: BoundOf<typeof hostUses>;
let server: Server;
let port: number;
let handlers: Record<string, Handler>;
let pages: PageHost;

/** SIGKILL 掉本进程下的 Chromium 子进程——真崩溃，不是 browser.close() 的优雅退出 */
function killChromium(): number {
  const children = execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' })
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean);
  let killed = 0;
  for (const pid of children) {
    let cmd: string;
    try {
      cmd = execFileSync('ps', ['-p', pid, '-o', 'command='], { encoding: 'utf8' });
    } catch {
      continue; // 列出之后、查询之前已经退出的短命子进程：ps 找不到它会报错
    }
    if (!/Chrom(e|ium)/i.test(cmd)) continue;
    process.kill(Number(pid), 'SIGKILL');
    killed++;
  }
  return killed;
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'aalis-browser-shot-'));
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE_HTML);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;

  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  provideHostPaths(app, base);
  // attachments 根映射到数据目录的 attachments/
  await app.plugins.register(storageLocal);
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(sessionManagerPlugin);
  host = app.bind(hostUses);
  handlers = {};
  pages = pageHost();
  host.provide.use(tools, {
    register: (t: { definition: { function: { name: string } }; handler: Handler }) => {
      handlers[t.definition.function.name] = t.handler;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  host.provide.use(webuiServer, pages.service);
  await registerNetwork(app);
  await app.plugins.register(browserPlugin, { headless: true });
  await pluginsSettled(app);
}, 60_000);

afterAll(async () => {
  await app.stop();
  pages.dispose();
  vi.restoreAllMocks();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(base, { recursive: true, force: true });
}, 30_000);

/** 打开页面：页面归打开它的会话，截图要在同一个会话里取 */
async function navigate(sessionId = 's'): Promise<string> {
  const out = JSON.parse(
    (await handlers.browser_navigate({ url: `http://127.0.0.1:${port}/` }, toolContext({ sessionId }))) as string,
  );
  if (out.error) throw new Error(`导航失败: ${out.error}`);
  return out.pageId as string;
}

describe('browser_screenshot 的交付形态', () => {
  it('调用方接得住图：PNG 随 images 交出，content 只有元信息 + ref、不含 base64', async () => {
    const pageId = await navigate('onebot:t:group:1');
    const result = (await handlers.browser_screenshot(
      { pageId },
      toolContext({ sessionId: 'onebot:t:group:1', acceptsImages: true }),
    )) as ToolExecutionResult;
    expect(result.images).toHaveLength(1);
    expect(result.images?.[0].startsWith('data:image/png;base64,')).toBe(true);
    expect(result.content).not.toContain('base64');
    const out = JSON.parse(result.content);
    expect(out).toMatchObject({ ok: true });
    // 接得住图也照样落盘给 URI：看不到图的下游（送去看图工具 / 发出去）有路可走
    expect(out.ref).toMatch(/^attachments:\/onebot_t_group_1\/screenshot\.[0-9a-f]{16}\.png$/);
    // 附件判据认这个目录是本会话的：群里照样能把本会话的截图交给看图工具或发出去
    const scope = { history: async () => [] };
    expect(await attachmentInScope(out.ref, { sessionId: 'onebot:t:group:1' }, scope)).toEqual([]);
    expect(out.note).toBe('图已随结果附上；若你看不到图，可把 ref 交给看图工具（如有）或 send_attachment');
    expect(result.content.length).toBeLessThan(400);
  }, 60_000);

  it('调用方只读 content（mcp-server / 工作流）：存成会话附件返回 ref，仍不含 base64', async () => {
    const pageId = await navigate();
    const raw = (await handlers.browser_screenshot({ pageId }, toolContext({ sessionId: 's' }))) as string;
    const out = JSON.parse(raw);
    expect(out.error).toBeUndefined();
    expect(raw).not.toContain('base64');
    expect(out.ref).toMatch(/^attachments:\/s\/screenshot\.[0-9a-f]{16}\.png$/);
    // 接不住图的这一路没有 images，note 不能写成「图已随结果附上」
    expect(out.note).not.toContain('已随结果附上');
    expect(out.note).toBe('图未随结果附上，可把 ref 交给看图工具（如有）查看或 send_attachment 发送');
    const png = await readFile(join(base, 'attachments', out.ref.replace(/^attachments:\//, '')));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.byteLength).toBe(out.size);
  }, 60_000);

  it('同一张图重截落在同一个文件上（文件名带内容 sha256 前 16 位，零增量）', async () => {
    const pageId = await navigate('zzz-dedup');
    const dir = join(base, 'attachments', sessionDirName('zzz-dedup'));
    const shoot = async (): Promise<string> =>
      JSON.parse((await handlers.browser_screenshot({ pageId }, toolContext({ sessionId: 'zzz-dedup' }))) as string)
        .ref;
    const first = await shoot();
    const second = await shoot();
    expect(second).toBe(first);
    expect((await readdir(dir)).filter(name => name.endsWith('.png'))).toEqual([first.split('/').pop()]);
  }, 60_000);

  it('落盘失败：接得住图的仍拿到图（只丢 ref），只读 content 的拿到明确错误而非 base64', async () => {
    const pageId = await navigate('zzz-fail');
    // 真 storage 的写口上挂失败：落盘那一步失败，其余全真
    const storageSvc = host.services.use.get(storage)!;
    const spy = vi.spyOn(storageSvc, 'writeFile').mockRejectedValue(new Error('zz-写盘失败'));
    try {
      const withImg = (await handlers.browser_screenshot(
        { pageId },
        toolContext({ sessionId: 'zzz-fail', acceptsImages: true }),
      )) as ToolExecutionResult;
      expect(withImg.images).toHaveLength(1);
      expect(JSON.parse(withImg.content).ref).toBeUndefined();
      const textOnly = JSON.parse(
        (await handlers.browser_screenshot({ pageId }, toolContext({ sessionId: 'zzz-fail' }))) as string,
      );
      expect(textOnly.error).toContain('截图落盘失败');
      expect(JSON.stringify(textOnly)).not.toContain('base64');
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});

describe('ensureBrowser 对断连的浏览器', () => {
  it('Chromium 被杀后自动重启并清空页面表，而不是把死句柄一直发下去', async () => {
    const deadPageId = await navigate();
    // 真崩溃：SIGKILL 掉 Chromium 子进程，句柄仍在但连接已断
    expect(killChromium(), '没找到 Chromium 子进程，用例前提不成立').toBeGreaterThan(0);
    await new Promise(r => setTimeout(r, 300));

    const freshPageId = await navigate(); // 修复前：拿死句柄 newPage() → 导航直接报错
    expect(freshPageId).not.toBe(deadPageId);

    // 死页面不留在表里（webui 的页面列表也不该列它）
    const listed = await pages.data<Array<{ id: string }>>('browser', 'pages');
    expect(listed.map(p => p.id)).toEqual([freshPageId]);
    const stale = JSON.parse(
      (await handlers.browser_get_text({ pageId: deadPageId }, toolContext({ sessionId: 's' }))) as string,
    );
    expect(stale.error).toBe('页面不存在');
  }, 90_000);
});

describe('浏览器页', () => {
  it('过登记门槛；开页与关页都推 invalidate，表格跟着变', async () => {
    expect(pages.logs).toEqual([]);
    expect(toSource(pages.view('browser'))).toMatchObject({ title: '浏览器', placement: 'plugin', icon: 'globe' });
    const opened = pages.invalidations.length;
    const pageId = await navigate();
    expect(pages.invalidations.slice(opened)).toContainEqual({
      instance: '@aalis/plugin-tool-browser',
      pageKey: 'browser',
    });
    const rows = await pages.data<Array<{ id: string; title: string; url: string }>>('browser', 'pages');
    expect(rows.find(row => row.id === pageId)).toMatchObject({ title: '截图页', url: `http://127.0.0.1:${port}/` });

    const closing = pages.invalidations.length;
    expect(toSource(await pages.act('browser', 'closePage', { rowKey: pageId }))).toEqual({
      status: 200,
      body: { message: `已关闭 ${pageId}` },
    });
    expect(pages.invalidations.length).toBeGreaterThan(closing);
    expect((await pages.data<Array<{ id: string }>>('browser', 'pages')).map(row => row.id)).not.toContain(pageId);
  }, 60_000);

  it('导航失败时开出的页面关掉：开页与关页各推一次 invalidate，页面表里没有它', async () => {
    const before = pages.invalidations.length;
    const out = JSON.parse(
      (await handlers.browser_navigate({ url: 'http://127.0.0.1:1/' }, toolContext({ sessionId: 's' }))) as string,
    );
    expect(out.error, '用例前提：本机 1 号端口连不上，导航失败').toBeTruthy();
    const pushed = { instance: '@aalis/plugin-tool-browser', pageKey: 'browser' };
    expect(pages.invalidations.slice(before)).toEqual([pushed, pushed]);
    const rows = await pages.data<Array<{ url: string }>>('browser', 'pages');
    expect(rows.map(row => row.url)).not.toContain('about:blank');
  }, 60_000);

  it('关不存在的页面回错误，不当成功', async () => {
    expect(toSource(await pages.act('browser', 'closePage', { rowKey: 'page_none' }))).toEqual({
      status: 500,
      body: { error: '页面 page_none 不存在' },
    });
  });

  it('关闭所有页面：表格清空并推 invalidate', async () => {
    await navigate();
    const before = pages.invalidations.length;
    expect(toSource(await pages.act('browser', 'closeAllPages'))).toEqual({
      status: 200,
      body: { message: '已关闭全部页面' },
    });
    expect(pages.invalidations.length).toBeGreaterThan(before);
    expect(await pages.data('browser', 'pages')).toEqual([]);
  }, 60_000);
});
