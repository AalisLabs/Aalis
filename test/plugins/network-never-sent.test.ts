import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { neverSent } from '../../packages/api-network/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { t as networkText } from '../../packages/plugin-network/src/texts.js';
import { TextError } from '../../packages/schema-i18n/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 真的网络服务连本机回环上各种出错的对端：请求发没发出去由网络服务按连接建没建成标，靠的是 Node 与 undici 报错的次序，换了
// 版本要还标得对

const servers: Server[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const server of servers.splice(0)) server.close();
});

/** 在回环上听一个端口，每条连接交给 onConnect */
async function listen(onConnect: (socket: Socket) => void): Promise<number> {
  const server = createServer(socket => {
    socket.on('error', () => {});
    onConnect(socket);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

/** 没有人在听的端口 */
async function closedPort(): Promise<number> {
  const port = await listen(() => {});
  await new Promise(resolve => servers.pop()!.close(resolve));
  return port;
}

/** 一收到数据就照 react 做的对端 */
const onData = (react: (socket: Socket) => void) => listen(socket => void socket.once('data', () => react(socket)));
/** 建成隧道、隧道里一收到数据就照 react 做的代理 */
const inTunnel = (react: (socket: Socket) => void) =>
  onData(socket => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    socket.once('data', () => react(socket));
  });
/** 拒绝握手的 TLS 告警 */
const alert = (code: number) => (socket: Socket) => void socket.end(Buffer.from([21, 3, 3, 0, 2, 2, code]));

/** 拿自己签的证书握手的对端 */
async function selfSigned(): Promise<number> {
  const cwd = mkdtempSync(join(tmpdir(), 'zz-self-signed-'));
  const request = 'req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -subj /CN=other.test -days 2';
  execFileSync('openssl', request.split(' '), { cwd, stdio: 'ignore' });
  const [key, cert] = ['key.pem', 'cert.pem'].map(name => readFileSync(join(cwd, name)));
  rmSync(cwd, { recursive: true });
  return listen(socket => void new TLSSocket(socket, { isServer: true, key, cert }).on('error', () => {}));
}

describe.each(['fetchFixed', 'fetchUntrusted'] as const)('%s', door => {
  /** 交回发 POST 的函数，给了 proxy 的经这个端口上的代理；它交回应答或报错。localhost 与 target.test 不判地址，走另一个连接器 */
  async function sender(proxy?: number) {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerNetwork(app, {
      policy: { blockPrivate: false, trustedHosts: ['localhost', 'target.test'] },
      ...(proxy ? { egresses: [{ name: 'via', url: `http://localhost:${proxy}` }], defaultEgress: 'via' } : {}),
    });
    const network = await networkFor(app, 'zz-caller');
    return (url: string, signal = AbortSignal.timeout(3000)) =>
      network[door](url, { method: 'POST', body: '{}', signal }).catch((err: unknown) => err);
  }

  it.each<[string, () => Promise<{ url: string; proxy?: number }>, boolean]>([
    ['域名解析不了', async () => ({ url: `http://${'x'.repeat(64)}.test/` }), true],
    ['没有人在听', async () => ({ url: `http://127.0.0.1:${await closedPort()}/` }), true],
    ['TLS 握手失败', async () => ({ url: `https://127.0.0.1:${await onData(alert(40))}/` }), true],
    ['不认 TLS 的版本', async () => ({ url: `https://127.0.0.1:${await onData(alert(70))}/` }), true],
    ['不认主机名', async () => ({ url: `https://localhost:${await onData(alert(112))}/` }), true],
    [
      'https 连到只说 http 的端口',
      async () => ({ url: `https://127.0.0.1:${await onData(s => s.end('HTTP/1.1 400 Bad Request\r\n\r\n'))}/` }),
      true,
    ],
    ['握手途中断开', async () => ({ url: `https://127.0.0.1:${await onData(s => s.end())}/` }), true],
    ['握手途中重置', async () => ({ url: `https://127.0.0.1:${await onData(s => s.resetAndDestroy())}/` }), true],
    ['证书是自己签的', async () => ({ url: `https://127.0.0.1:${await selfSigned()}/` }), true],
    ['代理没有人在听', async () => ({ url: 'https://target.test/', proxy: await closedPort() }), true],
    [
      '代理不给建隧道',
      async () => ({
        url: 'https://target.test/',
        proxy: await onData(s => s.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')),
      }),
      true,
    ],
    [
      '代理收到 CONNECT 就重置',
      async () => ({ url: 'https://target.test/', proxy: await onData(s => s.resetAndDestroy()) }),
      true,
    ],
    ['隧道里 TLS 握手失败', async () => ({ url: 'https://target.test/', proxy: await inTunnel(alert(40)) }), true],
    ['发出之后断开', async () => ({ url: `http://127.0.0.1:${await onData(s => s.end())}/` }), false],
    ['发出之后重置', async () => ({ url: `http://127.0.0.1:${await onData(s => s.resetAndDestroy())}/` }), false],
    ['隧道里发出之后断开', async () => ({ url: 'http://target.test/', proxy: await inTunnel(s => s.end()) }), false],
  ])('%s', async (_name, arrange, expected) => {
    const { url, proxy } = await arrange();
    const err = await (await sender(proxy))(url);
    expect(err).toBeInstanceOf(Error);
    expect(neverSent(err)).toBe(expected);
  });

  /** 连不上的原因：fetchFixed 的在 cause 里（模型插件按 fetch failed 认能重发的），fetchUntrusted 的就是报错的话 */
  const told = (err: unknown) => String(door === 'fetchFixed' ? (err as Error).cause : err);

  it.each<[string, (socket: Socket) => void, string]>([
    ['断开', s => s.end(), 'other side closed'],
    ['重置', s => s.resetAndDestroy(), 'read ECONNRESET'],
    ['答 100', s => s.write('HTTP/1.1 100 Continue\r\n\r\n'), 'bad response'],
    ['答 502', s => s.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'), '代理回应 502'],
    ['答的不是 http', s => s.write('\x05\xff'), 'Response does not match the HTTP/1.1 protocol (Expected HTTP/)'],
  ])('代理收到 CONNECT 就%s：当场失败，不再连，报错写明是哪个出口、为什么', async (_how, react, reason) => {
    const closed: Promise<unknown>[] = [];
    const proxy = await listen(socket => {
      closed.push(once(socket, 'close'));
      socket.once('data', () => react(socket));
    });
    const err = await (await sender(proxy))('https://target.test/');
    expect(told(err)).toContain(`代理出口 via 没有建立到 target.test:443 的隧道：${reason}`);
    expect(closed).toHaveLength(1);
    await closed[0]; // 没用上的连接不留着
  });

  it('代理没有人在听：报错写明是哪个出口、为什么', async () => {
    const err = await (await sender(await closedPort()))('https://target.test/');
    expect(told(err)).toMatch(/代理出口 via 没有建立到 target\.test:443 的隧道：.*ECONNREFUSED/);
  });

  it('被停下的以中止原因拒绝，原因带着什么都照原样', async () => {
    const stop = new AbortController();
    const reason = new Error('停下', { cause: new TextError(networkText('invalidUrl', { url: 'zz' })) });
    const port = await onData(() => stop.abort(reason));
    expect(await (await sender())(`http://127.0.0.1:${port}/`, stop.signal)).toBe(reason);
  });

  it.each<[string, (socket: Socket) => void]>([
    ['断开', socket => void socket.end()],
    ['重置', socket => void socket.resetAndDestroy()],
  ])('复用的空闲连接收到请求之后%s：不算没发出去', async (_how, react) => {
    let connections = 0;
    let requests = 0;
    const port = await listen(socket => {
      connections++;
      socket.on('data', data => {
        if (!data.toString().endsWith('{}')) return; // 请求头与正文分两段到
        if (++requests === 1) socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok');
        else react(socket);
      });
    });
    const send = await sender();
    await ((await send(`http://127.0.0.1:${port}/`)) as Response).text();
    await setImmediate(); // 读完应答，连接要到下一轮才还回去
    const err = await send(`http://127.0.0.1:${port}/`);
    expect(err).toBeInstanceOf(Error);
    expect([connections, requests]).toEqual([1, 2]);
    expect(neverSent(err)).toBe(false);
  });
});
