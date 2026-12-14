import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { webuiCookie } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// 一键登录（`?token=`）去掉地址里的 token 时 302 的去处一律是本服务自己的路径。请求行里的路径以两个斜杠、斜杠加反斜杠开头
// 时（`//evil.example/`、`/\evil.example/`），原样写进 Location 会被浏览器当成协议相对的地址、跳到别的站点：从聊天软件或邮件里
// 点开这样的链接（Sec-Fetch-Site 为 none），带着有效 cookie 的不比对口令就走到这一步，口令对的同样会跳。
// 真的 webui-server 与网络服务，监听本机回环、端口 0；用 node:http 原样发请求行，路径不经 URL 规范化。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function start() {
  const app = new App({ logger: new DefaultLogger('app', 'warn', new LogHub()) });
  apps.push(app);
  provideEvents(app);
  const files: MemoryFiles = new Map();
  app.bind({ provide }).provide.use(storage, memoryStorage(files));
  app.bind({ provide }).provide.use(sessionProtocol, {
    connect: () => ({ receive: async () => {}, close() {} }),
    resolveFile: () => undefined,
  });
  await registerNetwork(app);
  await app.plugins.register(webuiServer, { port: 0, host: '127.0.0.1', autoOpen: false, tokenMode: 'ephemeral' });
  const access = await vi.waitFor(
    () => {
      const text = String(files.get('data:/webui/access.txt') ?? '');
      const url = /^URL: (.+)$/m.exec(text)?.[1];
      const token = /^Token: (.+)$/m.exec(text)?.[1];
      if (!url || !token) throw new Error('access.txt 还没写');
      return { url, token };
    },
    { timeout: 3000, interval: 20 },
  );
  return { port: Number(new URL(access.url).port), token: access.token };
}

/** 原样发一个 GET（请求行里的路径不经 URL 规范化），交回状态码、Location 与要设的 cookie */
function rawGet(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; location?: string; setCookie?: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      res.resume();
      resolve({
        status: res.statusCode ?? 0,
        location: res.headers.location,
        setCookie: res.headers['set-cookie']?.[0],
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('一键登录去掉 token 后跳回本服务自己的路径', () => {
  it.each([
    ['两个斜杠', '//evil.example/'],
    ['斜杠加反斜杠', '/\\evil.example/'],
    ['斜杠与反斜杠交错', '/\\/evil.example/'],
  ])('路径以%s开头：带有效 cookie 的与口令对的都 302 到 /evil.example/，其余查询串照留', async (_label, path) => {
    const { port, token } = await start();
    const viaCookie = await rawGet(port, `${path}?a=1&token=x`, {
      Cookie: webuiCookie(port, token),
      'Sec-Fetch-Site': 'none',
    });
    expect([viaCookie.status, viaCookie.location]).toEqual([302, '/evil.example/?a=1']);

    const viaToken = await rawGet(port, `${path}?token=${token}`, { 'Sec-Fetch-Site': 'none' });
    expect([viaToken.status, viaToken.location]).toEqual([302, '/evil.example/']);
    expect(viaToken.setCookie?.split(';')[0]).toBe(webuiCookie(port, token));
  });

  it('正常的路径照旧：302 到同一路径，只去掉 token', async () => {
    const { port, token } = await start();
    const root = await rawGet(port, `/?token=${token}`, {});
    expect([root.status, root.location]).toEqual([302, '/']);
    const logs = await rawGet(port, `/health/logs?level=error&token=${token}&text=a+b`, {
      Cookie: webuiCookie(port, token),
    });
    expect([logs.status, logs.location]).toEqual([302, '/health/logs?level=error&text=a+b']);
  });

  it('请求行的路径不以斜杠开头（`*`）：同样补成以一个斜杠开头的本服务路径', async () => {
    const { port, token } = await start();
    const star = await rawGet(port, '*?token=x', { Cookie: webuiCookie(port, token) });
    expect([star.status, star.location]).toEqual([302, '/*']);
  });
});
