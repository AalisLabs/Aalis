import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import puppeteer from '../../packages/util-node-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
import { launchChromium } from '../../packages/util-node-chromium/src/index.js';
import { chromiumProfiles } from '../helpers/chromium-profiles.js';

// ════════════════════════════════════════════════════════════
// Chromium 经管道写回来的一条消息还没收完就超过 256 MiB 时：强杀这个浏览器、记一条告警，之后的不再收，已收到的不拼起来交出。
// 收着的不到这个数、或收完一条又从头算的，都不动。
// 不开浏览器：puppeteer 的 launch 换成替身，读管道的照旧是它自己的 PipeTransport，管道换成由用例写的流；同一块 1 MiB 反复写，
// 不占真的几百 MiB。真的浏览器上怎样由 test/plugins/tool-browser-background-page.test.ts 守。
// ════════════════════════════════════════════════════════════

const chromium = vi.hoisted(() => ({
  pipe: undefined as unknown as import('node:stream').Readable,
  /** 交给 puppeteer 的取消信号断开了几次：断开时它强杀 */
  killed: 0,
  /** puppeteer 从管道上收完的消息 */
  messages: [] as string[],
  /** puppeteer 当连接已断 */
  closed: false,
}));
vi.mock(
  '../../packages/util-node-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js',
  async importOriginal => {
    type Transport = { onmessage(message: string): void; onclose(): void };
    const actual = await importOriginal<{
      default: Record<string, unknown>;
      PipeTransport: new (write: unknown, read: unknown) => Transport;
    }>();
    const launch = async ({ signal }: { signal: AbortSignal }) => {
      const transport = new actual.PipeTransport(new (await import('node:stream')).PassThrough(), chromium.pipe);
      transport.onmessage = message => chromium.messages.push(message);
      transport.onclose = () => {
        chromium.closed = true;
      };
      signal.addEventListener('abort', () => chromium.killed++);
      const process = { stdio: [null, null, null, null, chromium.pipe], exitCode: 0, signalCode: null };
      return { connected: true, on() {}, off() {}, waitForTarget: async () => ({}), process: () => process };
    };
    return {
      ...actual,
      default: new Proxy(actual.default, { get: (of, key) => (key === 'launch' ? launch : Reflect.get(of, key)) }),
    };
  },
);

const MiB = 1024 * 1024;
const block = Buffer.alloc(MiB, 'x');
const warn = vi.fn();
let restore: () => void;

beforeEach(async () => {
  ({ restore } = chromiumProfiles(
    (puppeteer as unknown as { configuration: Record<string, unknown> }).configuration,
    'zz-chromium-limit-',
  ));
  Object.assign(chromium, { pipe: new Readable({ read() {} }), killed: 0, messages: [], closed: false });
  warn.mockClear();
  await launchChromium({
    headless: true,
    executablePath: process.execPath,
    args: [],
    protocolTimeout: 0,
    sandbox: false,
    logger: { warn },
  });
});
afterEach(() => restore());

const write = (...chunks: (Buffer | string)[]) => {
  for (const chunk of chunks) chromium.pipe.push(chunk);
};
/** 管道里的都读完、收完的消息都交出（puppeteer 用 setImmediate 交） */
const drained = () => new Promise(resolve => setTimeout(resolve, 20));

it('一条消息收到 256 MiB 还没完，再来就强杀、记一条告警，连接随即断开；之后到的不收，已收到的不拼起来交出', async () => {
  write(...Array(256).fill(block));
  await drained();
  expect(chromium.killed).toBe(0);

  write('x', 'x', '\0');
  await drained();
  expect(chromium.killed).toBe(1);
  expect(warn.mock.calls).toEqual([[expect.stringContaining('256 MiB')]]);
  expect(chromium.closed).toBe(true);
  expect(chromium.messages).toEqual([]);
});

it('收完一条就从头算，只算最后一个结尾之后的：一共收了多少不管', async () => {
  // 两条收完的，加上下一条的头一个字节
  write(...Array(3).fill(block), Buffer.concat([Buffer.from('\0'), block, Buffer.from('\0x')]));
  await drained();
  expect(chromium.messages.map(message => message.length)).toEqual([3 * MiB, MiB]);

  write(...Array(255).fill(block), block.subarray(1));
  await drained();
  expect(chromium.killed).toBe(0);
  write('x');
  await drained();
  expect(chromium.killed).toBe(1);
});
