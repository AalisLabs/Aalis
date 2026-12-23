import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { type IncomingHttpHeaders, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type DeclarativePageView,
  type PageDefinition,
  type PageHandle,
  type PageView,
  type WebpageFile,
  webuiServer,
} from '../../packages/api-webui/src/index.js';
import { App, definePlugin, type Logger, optional } from '../../packages/core/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { createPageRegistry } from '../../packages/plugin-webui-server/src/pages.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { ref } from '../fixtures/service-ref.js';
import { freePort, waitListening, webuiCookie } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 声明式页面的网页组件：一组不可信的静态文件，owner 点开时宿主发一个随机地址，/webpages/:token/ 按路径向插件要内容。地址不看
// cookie，关掉、再点开、页面撤回后失效；响应头带它自己的 CSP：不透明来源、不许联网，内联脚本与样式照跑。不启动浏览器，
// 按响应头断言。
// ════════════════════════════════════════════════════════════

const OWNER = '@zz/webpage-owner';
const TOKEN = 'zz-webui-webpages-token-placeholder-0';

const apps: App[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 发一个原样的请求：路径不规范化，请求头可以自己写 */
function raw(
  port: number,
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: init.method ?? 'GET', headers: init.headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

/** 各行的文件：行 → 路径 → 内容；用例改它就是插件手里的内容变了 */
type Rows = Record<string, Record<string, string>>;
const ROWS: Rows = {
  a: {
    'index.html': '<!doctype html><script>1</script>',
    'app.js': 'export const a = 1;',
    'sub/index.html': '<!doctype html><title>子页</title>',
  },
  b: { 'index.html': '<!doctype html><title>第二行</title>' },
};
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8' };

async function setup() {
  const rows: Rows = structuredClone(ROWS);
  const asked: Array<{ path: string; rowKey?: string; caller?: string }> = [];
  const file = (args: { path: string; rowKey?: string; ctx: { caller: { userId: string } } }) => {
    const { path, rowKey, ctx } = args;
    asked.push({ path, rowKey, caller: ctx.caller.userId });
    if (path === 'broken.html') throw new Error('<盘读不出>');
    const content = rows[rowKey ?? 'a']?.[path];
    const result: WebpageFile | undefined =
      content === undefined ? undefined : { bytes: Buffer.from(content), type: TYPES[path.split('.').at(-1) ?? ''] };
    return result;
  };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'webui-webpages-')));
  dirs.push(dir);
  const port = await freePort();
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  const app = new App({ logger });
  apps.push(app);
  provideEvents(app);
  provideHostPaths(app, dir);
  await registerNetwork(app, { inbound: { allowedHosts: ['aalis.example'] } });
  let page!: PageHandle;
  const owner = definePlugin({
    name: OWNER,
    uses: { webui: optional(webuiServer) },
    apply({ webui }) {
      page = webui.use.definePage({
        key: 'board',
        title: '看板',
        content: [
          { type: 'webpage', id: 'cover', file },
          {
            type: 'table',
            id: 'rows',
            rowKey: 'id',
            columns: [{ key: 'id', label: '行' }],
            data: () => [{ id: 'a' }, { id: 'b' }],
            detail: [{ type: 'webpage', id: 'look', label: '看一眼', file }],
          },
        ],
      });
    },
  });
  await Promise.all([
    app.plugins.register(storageLocalPlugin, {}),
    app.plugins.register(webuiServerPlugin, {
      host: '127.0.0.1',
      port,
      autoOpen: false,
      tokenMode: 'fixed',
      fixedToken: TOKEN,
    }),
    app.plugins.register(owner),
  ]);
  await pluginsSettled(app);
  await waitListening(port);
  const cookie = { cookie: webuiCookie(port, TOKEN) };
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = cookie) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  const at = (component: string) => `/api/pages/${encodeURIComponent(OWNER)}/board/webpages/${component}`;
  const open = (component = 'look', body: unknown = { rowKey: 'a' }) => call('POST', at(component), body);
  const get = (path: string, headers: Record<string, string> = {}) => raw(port, path, { headers });
  return { app, port, rows, asked, warns, page: () => page, call, at, open, get };
}

/** 一条 CSP：指令名 → 来源 */
const directives = (csp: unknown) =>
  new Map(
    String(csp)
      .split('; ')
      .map(part => {
        const [name, ...sources] = part.split(' ');
        return [name, sources] as const;
      }),
  );

describe('网页组件的登记', () => {
  const register = (component: object) => {
    const errors: string[] = [];
    const logger = { debug() {}, info() {}, warn() {}, error: (text: string) => void errors.push(text) };
    const pages = createPageRegistry({
      logger: { ...logger, child: () => logger } as never,
      send() {},
      sessions: ref(),
      signFile: () => undefined,
    });
    pages.addPage({ key: 'p', title: '页', content: [component] } as unknown as PageDefinition, 'zz');
    const views = pages.views();
    pages.dispose();
    return { errors, views };
  };

  it('要有 id 与取文件的函数，不认识的字段拒收，id 与别的组件不重', () => {
    expect(register({ type: 'webpage', id: 'w', file: () => undefined })).toMatchObject({
      errors: [],
      views: [{ key: 'p' }],
    });
    expect(register({ type: 'webpage', id: 'w' }).errors[0]).toContain('content[0].file：要是函数');
    expect(register({ type: 'webpage', file: () => undefined }).errors[0]).toContain('content[0].id');
    expect(register({ type: 'webpage', id: 'w', file: () => undefined, data: () => [] }).errors[0]).toContain(
      'content[0].data：不认识的字段',
    );
    const table = { type: 'table', id: 'w', rowKey: 'id', columns: [{ key: 'id', label: '行' }], data: () => [] };
    const detail = [{ type: 'webpage', id: 'w', file: () => undefined }];
    expect(register({ ...table, detail }).errors[0]).toContain('组件 id w 重复');
    expect(register({ ...table, id: 't', detail: [...detail, ...detail] }).errors[0]).toContain('组件 id w 重复');
  });

  it('界面拿到的声明里没有取文件的函数，也没有地址：点开才有', async () => {
    const { call } = await setup();
    const { pages } = (await call('GET', '/api/pages')).body as unknown as { pages: PageView[] };
    const [cover] = (pages[0] as DeclarativePageView).content as unknown[];
    expect(cover).toEqual({ type: 'webpage', id: 'cover' });
  });
});

describe('点开网页', () => {
  it('要登录；交回随机的地址，凭它取得到文件、不要 cookie，插件按点开的那一行与调用者给内容', async () => {
    const { call, at, open, get, asked } = await setup();
    expect((await call('POST', at('look'), { rowKey: 'a' }, {})).status).toBe(401);
    const { status, body } = await open();
    expect(status).toBe(200);
    expect(body).toEqual({ token: expect.stringMatching(/^[\w-]{22}$/), src: `/webpages/${body.token}/index.html` });
    const res = await get(body.src);
    expect(res).toMatchObject({ status: 200, body: ROWS.a['index.html'] });
    expect(asked).toEqual([{ path: 'index.html', rowKey: 'a', caller: 'console' }]);
    expect((await get(`/webpages/${body.token}/app.js`)).headers['content-type']).toBe(TYPES.js);
  });

  it('组件不在、少了行、带多余的参数都拒；最外层的组件不收行', async () => {
    const { open } = await setup();
    expect((await open('missing')).status).toBe(404);
    expect((await open('rows')).status).toBe(404);
    expect((await open('look', {})).status).toBe(400);
    expect((await open('look', { rowKey: 'a', zz: 1 })).status).toBe(400);
    expect((await open('cover', [])).status).toBe(400);
    expect((await open('cover', { rowKey: 'a' })).status).toBe(400);
    expect((await open('cover', {})).status).toBe(200);
  });

  it('以斜杠结尾的取那一层的 index.html；没有的文件、解不开的路径与错的 token 回 404，不带正文、不发 3xx', async () => {
    const { open, get } = await setup();
    const { token } = (await open()).body;
    expect((await get(`/webpages/${token}/`)).body).toBe(ROWS.a['index.html']);
    expect((await get(`/webpages/${token}/sub/`)).body).toBe(ROWS.a['sub/index.html']);
    for (const path of [
      `/webpages/${token}/missing.js`,
      `/webpages/${token}/sub`,
      `/webpages/${token}/%E0%A4%A`,
      `/webpages/${token}`.slice(0, -1).concat('/index.html'),
      '/webpages/AAAAAAAAAAAAAAAAAAAAAA/index.html',
      '/webpages/%E0%A4%A/index.html',
    ]) {
      const res = await get(path);
      expect(res, path).toMatchObject({ status: 404, body: '' });
      expect(res.headers.location, path).toBeUndefined();
    }
  });

  it('只收 GET 与 HEAD；IPv6 字面地址写不进 CSP 的来源，回 400', async () => {
    const { port, open, get } = await setup();
    const { src } = (await open()).body;
    const head = await raw(port, src, { method: 'HEAD' });
    expect([head.status, head.body]).toEqual([200, '']);
    expect((await raw(port, src, { method: 'POST' })).status).toBe(405);
    expect((await get(src, { host: '[::1]:3000' })).status).toBe(400);
  });

  it('插件取文件时抛错：回 500、不带正文，宿主记一条 warn 写明原因', async () => {
    const { open, get, warns } = await setup();
    const { token } = (await open()).body;
    expect(await get(`/webpages/${token}/broken.html`)).toMatchObject({ status: 500, body: '' });
    expect(warns.filter(line => line.includes('<盘读不出>'))).toHaveLength(1);
  });
});

describe('地址什么时候失效', () => {
  it('关掉之后回 404；关掉要登录，关一个已经没了的照样算关掉', async () => {
    const { call, open, get } = await setup();
    const { token, src } = (await open()).body;
    expect((await call('DELETE', `/api/webpages/${token}`, undefined, {})).status).toBe(401);
    expect((await get(src)).status).toBe(200);
    expect(await call('DELETE', `/api/webpages/${token}`)).toEqual({ status: 200, body: { ok: true } });
    expect((await get(src)).status).toBe(404);
    expect((await call('DELETE', `/api/webpages/${token}`)).status).toBe(200);
  });

  it('同一个组件再点开就换掉上一个，换成别的一行也是；关旧的不动新的', async () => {
    const { call, open, get } = await setup();
    const first = (await open()).body;
    const second = (await open('look', { rowKey: 'b' })).body;
    expect((await get(first.src)).status).toBe(404);
    await call('DELETE', `/api/webpages/${first.token}`);
    expect((await get(second.src)).body).toBe(ROWS.b['index.html']);
    const cover = (await open('cover', {})).body;
    expect((await get(second.src)).status).toBe(200);
    expect((await get(cover.src)).status).toBe(200);
  });

  it('插件手里没有这一行了，整个地址回 404', async () => {
    const { rows, open, get } = await setup();
    const { token, src } = (await open()).body;
    delete rows.a;
    expect((await get(src)).status).toBe(404);
    expect((await get(`/webpages/${token}/app.js`)).status).toBe(404);
  });

  it('插件停用后回 404，重新启用也不再认旧的', async () => {
    const { app, open, get } = await setup();
    const { src } = (await open()).body;
    await app.plugins.disable(OWNER);
    expect((await get(src)).status).toBe(404);
    await app.plugins.enable(OWNER);
    await pluginsSettled(app);
    expect((await get(src)).status).toBe(404);
  });
});

describe('响应头：不可信的网页不许联网，碰不到宿主', () => {
  async function headersOf(host?: string) {
    const { port, open, get } = await setup();
    const { token, src } = (await open()).body;
    const { headers } = await get(src, host ? { host } : {});
    const own = `${host ?? `127.0.0.1:${port}`}/webpages/${token}/`;
    return { headers, own, csp: directives(headers['content-security-policy']) };
  }

  it('沙箱值与插件前端同一份：不透明来源，没有表单、弹窗、原生对话框、顶层跳转与下载', async () => {
    const { csp } = await headersOf();
    expect(csp.get('sandbox')).toEqual(['allow-scripts']);
  });

  it('没有另写的取用一律不许（default-src 不许任何来源）：外站的框架、对象、清单、Worker 与预取', async () => {
    const { csp } = await headersOf();
    expect(csp.get('default-src')).toEqual(["'none'"]);
    for (const name of ['frame-src', 'child-src', 'object-src', 'manifest-src', 'worker-src'])
      expect(csp.has(name), name).toBe(false);
  });

  it('脚本只认网页自己的目录与内联的：外站的脚本不许，单文件网页照跑', async () => {
    const { csp, own } = await headersOf();
    expect(csp.get('script-src')).toEqual([own, "'unsafe-inline'", "'unsafe-eval'"]);
  });

  it('样式只认自己的目录与内联的：外站的样式与 @import 不许', async () => {
    const { csp, own } = await headersOf();
    expect(csp.get('style-src')).toEqual([own, "'unsafe-inline'"]);
  });

  it('图片只认自己的目录与网页里带的（data:、blob:）：外站的图片不能拿来报访问', async () => {
    const { csp, own } = await headersOf();
    expect(csp.get('img-src')).toEqual([own, 'data:', 'blob:']);
  });

  it('字体与音视频只认网页里带的', async () => {
    const { csp } = await headersOf();
    expect(csp.get('font-src')).toEqual(['data:']);
    expect(csp.get('media-src')).toEqual(['data:', 'blob:']);
  });

  it('脚本发的请求（fetch、WebSocket、sendBeacon）只到得了自己的目录：外站与宿主接口都不行', async () => {
    const { csp, own } = await headersOf();
    expect(csp.get('connect-src')).toEqual([own]);
  });

  it('表单哪里都提交不了：default-src 管不到它，另写一条', async () => {
    const { csp } = await headersOf();
    expect(csp.get('form-action')).toEqual(["'none'"]);
  });

  it('只许本服务的页面嵌它：框架自己跳去外站由外层页面的 CSP 挡，换了外层就挡不住', async () => {
    const { csp } = await headersOf('aalis.example:443');
    expect(csp.get('frame-ancestors')).toEqual(['aalis.example']);
  });

  it('CSP 就是这几条，来源按请求的 Host 写', async () => {
    const { csp, own } = await headersOf('aalis.example:443');
    expect(own).toMatch(/^aalis\.example:443\/webpages\//);
    expect(csp.get('connect-src')).toEqual([own.replace(':443', '')]);
    expect([...csp.keys()]).toEqual([
      'sandbox',
      'default-src',
      'script-src',
      'style-src',
      'img-src',
      'font-src',
      'media-src',
      'connect-src',
      'form-action',
      'frame-ancestors',
    ]);
  });

  it('外层页面的 CSP 只许框架到本服务：没有单独的 frame-src，落到 default-src 的 self', async () => {
    const { get } = await setup();
    const outer = directives((await get('/')).headers['content-security-policy']);
    expect(outer.get('default-src')).toEqual(["'self'"]);
    expect(outer.has('frame-src') || outer.has('child-src')).toBe(false);
  });

  it('CSP 管不到的几样另有响应头：WebRTC、预连接与重定向只许连回来源，不预解析域名', async () => {
    const { headers } = await headersOf();
    expect(headers['connection-allowlist']).toBe('(response-origin)');
    expect(headers['x-dns-prefetch-control']).toBe('off');
  });

  it('类型按插件给的、不许浏览器另猜，不留缓存，不带来源地址，模块脚本取得到自己的文件', async () => {
    const { headers } = await headersOf();
    expect(headers).toMatchObject({
      'content-type': TYPES.html,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'access-control-allow-origin': '*',
    });
  });

  it('单独在标签页里打开回 404：那时没有外层页面挡它跳去外站；在框架里照常', async () => {
    const { open, get } = await setup();
    const { src } = (await open()).body;
    expect((await get(src, { 'sec-fetch-dest': 'document' })).status).toBe(404);
    expect((await get(src, { 'sec-fetch-dest': 'iframe' })).status).toBe(200);
  });
});
