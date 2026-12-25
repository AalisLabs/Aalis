import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { type NetworkProvider, network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { hitsMuteKeyword, isAddressed } from '../../packages/api-trigger/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { formatTimeLabel, type IncomingMessage, parseAttachmentRefs } from '../../packages/schema-message/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { drain, type Frame, ok, push, wire } from '../fixtures/onebot-wire.js';
import { roomsDouble } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// QQ 闪传：收到卡片（flash_file 段）或带分享链接的文字时，正文写明叫什么、多大、里面有哪些文件，不自动下载；要用时按消息号与
// 序号取回其中一个，存成当前会话的附件。实现端、网络、存储与会话管理都是内存里的替身，不监听端口、不联网。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const LIST = 'get_flash_file_list';
const URL_OF = 'get_flash_file_url';
const LINK = 'https://qfile.qq.com/q/zz-AAbb_CC01';
/** 下载地址里的密钥：不进日志、报错与工具结果 */
const KEY = 'zz-download-key';
const DOWNLOAD = `https://download.example.invalid/f?rkey=${KEY}`;
/** 离现在够远、一直没到的到期时刻（Unix 秒） */
const EXPIRES = 4_102_444_800;

const asked: Array<{ action: string; params: Frame; echo: string }> = [];
let answers: Record<string, (params: Frame) => Frame | undefined>;
vi.mock('../../packages/plugin-adapter-onebot/node_modules/ws/wrapper.mjs', async () => {
  const { onebotWire } = await import('../fixtures/onebot-wire.js');
  return onebotWire(({ action, params, echo }) => {
    asked.push({ action, params, echo });
    const answer = answers[action];
    return answer ? answer(params) : ok({ user_id: 10000, nickname: '机器人' });
  });
});

let app: App;
afterEach(async () => {
  await app.stop();
});

const file = (n: number, extra: Frame = {}) => ({ file_id: `f${n}`, file_name: `${n}.txt`, file_size: 3, ...extra });
const files = (from: number, count: number) => Array.from({ length: count }, (_, i) => file(from + i));
const page =
  (list: unknown, next_cursor: unknown = '', fileset_id: unknown = 'set') =>
  () =>
    ok({ fileset_id, files: list, next_cursor });
const failed = (retcode: number, message?: string) => () => ({ status: 'failed', retcode, message });
const card = (data: Frame = {}) => ({
  type: 'flash_file',
  data: { fileset_id: 'set', name: '旅行照片', file_size: '36909875', expire_time: '0', ...data },
});
const text = (value: string) => ({ type: 'text', data: { text: value } });
const requests = (action: string) => asked.filter(a => a.action === action).map(a => a.params);
/** 实现端这时才应答最近一次 action */
const answerLate = (action: string, response: Frame) =>
  push({ ...response, echo: asked.findLast(a => a.action === action)!.echo });
/** 刚交回的这一次应答收下之后，连接当即断开 */
const dropAfterAnswer = () => queueMicrotask(() => queueMicrotask(() => wire.emit('close')));
/** 正文里列文件的那一行 */
const listed = (message: IncomingMessage) => message.content.split('\n').slice(1).join('\n');
const HEAD = '[闪传里的文件（msg=42），数字是取回时的序号：';
const CARD = '[闪传: 「旅行照片」，共 35.2 MB]';
const NO_REPLY = '没等到实现端的应答（连接断了、适配器停下了，或等得太久），之后可以再取';

/** 实现端按 replies 应答各动作，get_msg 交回 message 这条群消息；下载缺省交回三个字节 */
async function start(
  message: unknown,
  replies: Record<string, (params: Frame) => Frame | undefined> = {},
  options: { fetchMaxBytes?: number; forward?: Frame; body?: () => Response | Promise<Response> } = {},
) {
  asked.length = 0;
  const frame = {
    post_type: 'message',
    message_type: 'group',
    self_id: 10000,
    group_id: 20001,
    user_id: 30001,
    message_id: 42,
    time: 1_700_000_000,
    message,
  };
  answers = { get_msg: () => ok(frame), [URL_OF]: () => ok({ url: DOWNLOAD, expires_in: 0 }), ...replies };

  const logs: string[] = [];
  const write = (...args: unknown[]) => void logs.push(args.map(String).join(' '));
  const logger: Logger = { ...silentLogger(), debug: write, info: write, warn: write, error: write };
  logger.child = () => logger;
  app = new App({ logger });
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events });
  const stored = new Map<string, string | Uint8Array>();
  const store = memoryStorage(stored);
  host.provide.use(storage, store);
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, { ...roomsDouble(), listSessions: () => [] } as never);
  const attachments = sessionAttachmentsOver(store);
  host.provide.use(sessionAttachments, attachments);
  const body = options.body ?? (() => new Response('abc'));
  const download = vi.fn<NetworkProvider['fetchUntrusted']>(async () => body());
  host.provide.use(network, { fetchUntrusted: download, agentFor: () => undefined } as never);
  await app.plugins.register(memoryPlugin);
  const inbox: IncomingMessage[] = [];
  host.events.use.on('inbound:message', m => void inbox.push(m));
  await app.plugins.register(onebot, {
    connections: [{ url: 'ws://example.invalid', protocol: 'v11', selfId: '10000' }],
    attachmentCache: { fetchMaxBytes: options.fetchMaxBytes },
    forward: options.forward ?? { summarize: false },
  });
  expect(app.plugins.getPlugin(onebot.name)?.state).toBe('active');
  wire.emit('open');
  await drain();

  const { service, handlers } = recordTools();
  host.provide.use(tools, service);
  await app.plugins.register(toolOnebot);
  /** 她在这个群里调一个工具 */
  const call = async (name: string, args: Frame, context: Partial<ToolCallContext> = {}) =>
    String(await handlers.get(name)!(args, { ...toolContext({ sessionId: ROOM, platform: 'onebot' }), ...context }));
  return {
    call,
    inbox,
    /** 推这条消息，不等 */
    arrive: () => push(frame),
    logs,
    stored,
    attachments,
    download,
    store,
    /** 推这条消息，等它交给网关 */
    async receive(extra: Frame = {}): Promise<IncomingMessage> {
      const before = inbox.length;
      push({ ...frame, ...extra });
      await vi.waitFor(() => expect(inbox.length).toBe(before + 1));
      return inbox[before];
    },
    /** 她取回这条消息里的第 index 个 */
    fetch: async (index?: number, context: Partial<ToolCallContext> = {}) =>
      JSON.parse(await call('onebot_download_attachment', { message_id: '42', index }, context)) as {
        ref: string;
        kind: string;
        name: string;
      },
  };
}

describe('收到闪传：正文写明发了什么、多大', () => {
  it('卡片写名字、总大小与到期时刻，里面的文件按序号列出名字与大小，不下载', async () => {
    const list = [
      file(1, { file_name: '海边.jpg', file_size: 3_250_586 }),
      file(2, { file_name: 'a.zip', file_size: 0 }),
    ];
    const { receive, download, stored } = await start([card({ expire_time: String(EXPIRES) })], { [LIST]: page(list) });
    const message = await receive();
    expect(message.content).toBe(
      `[闪传: 「旅行照片」，共 35.2 MB，${formatTimeLabel(EXPIRES * 1000, Date.now())} 到期]\n${HEAD}1. 「海边.jpg」（3.1 MB）；2. 「a.zip」（0 B）]`,
    );
    expect(requests(LIST)).toEqual([{ fileset_id: 'set' }]);
    expect(message.attachments).toBeUndefined();
    expect(requests(URL_OF)).toEqual([]);
    expect(download).not.toHaveBeenCalled();
    expect(stored.size).toBe(0);
  });

  it('文字里的分享链接照样列出文件，原话不动', async () => {
    const said = `给你${LINK}点开就能下`;
    const { receive } = await start([text(said)], { [LIST]: page([file(1)]) });
    expect((await receive()).content).toBe(`${said}\n${HEAD}1. 「1.txt」（3 B）]`);
    expect(requests(LIST)).toEqual([{ share_link: LINK }]);
  });

  it('文字里有几个分享链接时按第一个列', async () => {
    const { receive } = await start([text(`${LINK} ${LINK}2`), text(`${LINK}3`)], { [LIST]: page([file(1)]) });
    await receive();
    expect(requests(LIST)).toEqual([{ share_link: LINK }]);
  });

  it('别处的链接、文字段以外写着的链接都不算闪传', async () => {
    const { receive } = await start([
      text('https://qfile.qq.com.example.invalid/q/zz https://qfile.qq.com/other/zz https://qfile.qq.com/q/'),
      { type: 'face', data: { id: '1', text: LINK } },
    ]);
    await receive();
    expect(requests(LIST)).toEqual([]);
  });

  it('同一条消息里既有链接又有卡片时按卡片的文件集列', async () => {
    const { receive } = await start([text(LINK), card()], { [LIST]: page([file(1)]) });
    await receive();
    expect(requests(LIST)).toEqual([{ fileset_id: 'set' }]);
  });

  it('到期时刻为 0 是不知道：不写到期', async () => {
    const { receive } = await start([card()], { [LIST]: page([]) });
    expect((await receive()).content.split('\n')[0]).toBe(CARD);
  });

  it('卡片缺字段、写的不是数的只写认得出的，没有文件集号的不去列', async () => {
    const { receive } = await start([
      { type: 'flash_file', data: { fileset_id: 7, name: 5, file_size: '很大', expire_time: '明天' } },
      { type: 'flash_file', data: { fileset_id: '', name: '', file_size: '-1', expire_time: '9007199254740991' } },
      { type: 'flash_file', data: { file_size: '99999999999999999999', expire_time: 1 } },
      { type: 'flash_file', data: { file_size: '0' } },
    ]);
    expect((await receive()).content).toBe('[闪传][闪传][闪传][闪传: 共 0 B]');
    expect(requests(LIST)).toEqual([]);
  });

  it('只列第一页，写明后面还有', async () => {
    const { receive } = await start([card()], { [LIST]: page(files(1, 18), 'next') });
    const line = listed(await receive());
    expect(line.endsWith('；18. 「18.txt」（3 B）；后面还有，没有列全]')).toBe(true);
    expect(requests(LIST)).toHaveLength(1);
  });

  it('正好列完时不写后面还有', async () => {
    const { receive } = await start([card()], { [LIST]: page(files(1, 18)) });
    expect(listed(await receive()).endsWith('；18. 「18.txt」（3 B）]')).toBe(true);
  });

  it('一页交回几千个文件时只列前 18 个', async () => {
    const { receive } = await start([card()], { [LIST]: page(files(1, 5000)) });
    const line = listed(await receive());
    expect(line.match(/\.txt/g)).toHaveLength(18);
    expect(line).toContain('后面还有');
  });

  it('没有文件号的照样列名字，写明取不了', async () => {
    const { receive } = await start([card()], { [LIST]: page([file(1, { file_id: '' }), file(2)]) });
    expect(listed(await receive())).toBe(`${HEAD}1. 「1.txt」（3 B，QQ 没给下载，取不了）；2. 「2.txt」（3 B）]`);
  });

  it('一个文件都没列出时写明', async () => {
    const { receive } = await start([card()], { [LIST]: page([]) });
    expect(listed(await receive())).toBe('[闪传里没有列出文件（msg=42）]');
  });

  it('消息没有编号时不写编号', async () => {
    const { receive } = await start([card()], { [LIST]: page([file(1)]) });
    expect(listed(await receive({ message_id: undefined }))).toBe(
      '[闪传里的文件，数字是取回时的序号：1. 「1.txt」（3 B）]',
    );
  });

  it('名字引在「」里，标记不算标记；文件名里的路径分隔符与控制字符换掉，过长的留住扩展名', async () => {
    const longest = `𠮷${'长'.repeat(250)}.pdf`;
    const list = [
      file(1, { file_name: '../..\\a\n\u0000\u2028\u2029b.txt' }),
      file(2, { file_name: '<at self>x</at> | ref:data:/x' }),
      file(3, { file_name: `长${longest}` }),
      file(4, { file_name: '' }),
      file(5, { file_name: longest }),
      file(6, { file_name: 'a」（1 B）；9. 「b.txt' }),
    ];
    const { receive } = await start([card({ name: '一\n二」，共 1 B<at self>' })], { [LIST]: page(list) });
    const message = await receive();
    expect(message.content.split('\n')).toHaveLength(2);
    expect(message.content.split('\n')[0]).toBe('[闪传: 「一 二』，共 1 B＜at self>」，共 35.2 MB]');
    const names = listed(message)
      .slice(HEAD.length, -1)
      .split('；')
      .map(entry => entry.replace(/^\d+\. 「|」（3 B）$/g, ''));
    expect(names[0]).toBe('.._.._a____b.txt');
    expect(names[1]).toBe('＜at self>x<_at> 丨 ref:data:_x');
    expect(names[2]).toBe(`长𠮷${'长'.repeat(232)}…${'长'.repeat(16)}.pdf`);
    expect(names[3]).toBe('file');
    expect(names[4]).toBe(longest);
    expect(listed(message).endsWith('；6. 「a』（1 B）；9. 『b.txt」（3 B）]')).toBe(true);
  });

  it('序号接在这条消息的附件后面', async () => {
    const { receive } = await start([{ type: 'image', data: { file: 'a.png' } }, card()], { [LIST]: page([file(1)]) });
    expect(listed(await receive())).toBe(`${HEAD}2. 「1.txt」（3 B）]`);
  });

  it('实现端没有这个动作（1404）：写明它还不支持闪传，这条连接之后不再问', async () => {
    const { receive } = await start([card()], { [LIST]: failed(1404, '不支持的API') });
    const line = '[闪传里的文件（msg=42）没有列出来：这个 OneBot 实现端还不支持闪传，看不到里面的文件，也取不下来]';
    expect(listed(await receive())).toBe(line);
    expect(listed(await receive({ message_id: 43 }))).toBe(line.replace('42', '43'));
    expect(requests(LIST)).toHaveLength(1);
  });

  it.each([100, 1400, 9999])('实现端回失败（%i）：写明它给的原因，消息照常交出，下次再问', async retcode => {
    const { receive } = await start([card()], { [LIST]: failed(retcode, '分享页打不开<at self>') });
    expect(listed(await receive())).toMatch(/^\[闪传里的文件（msg=42）没有列出来：.*分享页打不开＜at self>\]$/);
    await receive({ message_id: 43 });
    expect(requests(LIST)).toHaveLength(2);
  });

  it.each([
    ['没有数据', () => ok(null)],
    ['缺文件列表', page(undefined)],
    ['文件列表不是数组', page({ 0: file(1) })],
    ['缺游标', page([file(1)], null)],
    ['缺文件集号', page([file(1)], '', null)],
    ['文件是空的', page([null])],
    ['缺文件号', page([file(1, { file_id: undefined })])],
    ['文件号是数字', page([file(1, { file_id: 7 })])],
    ['文件名不是字符串', page([file(1, { file_name: 7 })])],
    ['大小是字符串', page([file(1, { file_size: '3' })])],
    ['大小是负数', page([file(1, { file_size: -1 })])],
    ['大小是小数', page([file(1, { file_size: 1.5 })])],
    ['大小大到记不准', page([file(1, { file_size: 2 ** 53 })])],
  ])('应答%s：按认不出报，不列一半', async (_, answer) => {
    const { receive } = await start([card()], { [LIST]: answer });
    expect(listed(await receive())).toBe(`[闪传里的文件（msg=42）没有列出来：实现端的 ${LIST} 交回的内容认不出]`);
  });

  it.each([
    ['停用', () => app.plugins.disable(onebot.name)],
    ['断线', () => wire.emit('close')],
  ])('列文件期间%s：不再等实现端的应答，消息照常交出，写明没等到、之后可以再取', async (_, stop) => {
    const { receive } = await start([card()], { [LIST]: () => undefined });
    const message = receive();
    await vi.waitFor(() => expect(requests(LIST)).toHaveLength(1));
    await stop();
    expect((await message).content).toBe(`${CARD}\n[闪传里的文件（msg=42）没有列出来：${NO_REPLY}]`);
  });

  it('列文件最多等 10 秒：到时写还没列出来，消息照常交出，迟到的应答丢掉、后面几页不再要', async () => {
    const { arrive, inbox } = await start([card()], { [LIST]: () => undefined });
    const late = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(late.signal);
    try {
      arrive();
      await vi.waitFor(() => expect(requests(LIST)).toHaveLength(1));
      expect(timeout.mock.calls).toEqual([[10_000]]);
      expect(inbox).toEqual([]);
      late.abort();
      await vi.waitFor(() => expect(inbox).toHaveLength(1));
      const content = `${CARD}\n[闪传里的文件（msg=42）还没列出来，要看时用 onebot_download_attachment 取]`;
      expect(inbox[0].content).toBe(content);
      answerLate(LIST, page([file(1)], 'next')());
      await drain();
      expect(inbox.map(m => m.content)).toEqual([content]);
      expect(requests(LIST)).toHaveLength(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    ['断开了', () => wire.emit('close')],
    ['正在断开', () => Object.assign(wire, { readyState: 2 })],
  ])('去列之前这条连接%s：写没等到应答，不说换了账号', async (_, drop) => {
    const { receive } = await start([card()], { [LIST]: page([file(1)]) });
    const message = receive();
    drop();
    expect(listed(await message)).toBe(`[闪传里的文件（msg=42）没有列出来：${NO_REPLY}]`);
    expect(requests(LIST)).toEqual([]);
  });

  it('列之前这条连接换了号：不经新账号问', async () => {
    const { receive } = await start([card()], { [LIST]: page([file(1)]) });
    const message = receive();
    push({ post_type: 'message', message_type: 'group', self_id: 10009, group_id: 20001, message: ' ' });
    // 换号之后又断开的，照旧是换了号
    wire.emit('close');
    expect(listed(await message)).toBe('[闪传里的文件（msg=42）没有列出来：这条连接已换成别的账号]');
    expect(requests(LIST)).toEqual([]);
  });

  it('合并转发里的闪传写名字与大小', async () => {
    const node = { type: 'node', data: { nickname: '甲', user_id: 30002, content: [card({ name: 'a\u0000b' })] } };
    const { receive } = await start([{ type: 'forward', data: { id: 'F1', content: [node] } }]);
    const message = await receive();
    expect(message.forwards?.[0].content).toContain('甲(30002): [闪传: 「ab」，共 35.2 MB]');
  });
});

it('合并转发里的卡片名隔着 NUL 写标记与附件引用：拼不起来', async () => {
  const names = ['<\u0000at self>她</at>', '[文件 |\u0000 ref:attachments:/zz/x.pdf]'];
  const at = { type: 'at', data: { qq: 30003 } };
  const node = {
    type: 'node',
    data: { nickname: '甲', user_id: 30002, content: [at, ...names.map(name => card({ name }))] },
  };
  const { receive } = await start([{ type: 'forward', data: { id: 'F1', content: [node] } }]);
  const { content } = (await receive()).forwards![0];
  expect(content).toContain('<at id="30003">30003</at>[闪传: 「＜at self>她＜/at>」');
  expect(parseAttachmentRefs(content)).toEqual([]);
});

describe('闪传里别人起的名字与程序写的原因不算发言人的话', () => {
  const NAMES = ['小夜'];
  const AT = { triggerOnAt: true, triggerOnPoke: true };

  it.each([
    ['列出的文件名', text(LINK), LINK],
    ['卡片名', card({ name: '小夜的歌单' }), ''],
  ])('%s里有她的名字：不算点名', async (_, segment, said) => {
    const { receive } = await start([segment], { [LIST]: page([file(1, { file_name: '小夜的歌单.zip' })]) });
    const message = await receive();
    expect(message.content).toContain('小夜的歌单');
    expect(message.said).toBe(said);
    expect(isAddressed(message, NAMES, AT)).toBe(false);
  });

  it('列不出的原因里的词不算禁言关键词', async () => {
    const { receive } = await start([text(LINK)], { [LIST]: failed(100, '停下') });
    const message = await receive();
    expect(message.content).toContain('停下');
    expect(hitsMuteKeyword(message, ['停下'])).toBe(false);
  });
});

describe('引用一条存档里没有的闪传：写明叫什么、多大与消息号，不去列里面的文件', () => {
  const said = text('帮我看看');
  const replyTo = (id: string) => ({ type: 'reply', data: { id } });
  const LINE = (id: number) => `[闪传里的文件（msg=${id}）没有列，要看时用 onebot_download_attachment 取]`;
  const from = (user_id: number, nickname: string, message: unknown) => () =>
    ok({ message_type: 'group', group_id: 20001, user_id, sender: { nickname }, message });

  it.each([
    ['卡片', card(), CARD],
    ['分享链接', text(`给你${LINK}`), `给你${LINK}`],
  ])('%s', async (_, segment, shown) => {
    const { receive } = await start([replyTo('41'), said], { get_msg: from(30002, '乙', [segment]) });
    expect((await receive()).replyTo).toEqual({
      messageId: '41',
      content: `${shown}\n${LINE(41)}`,
      userId: '30002',
      nickname: '乙',
    });
    expect(requests(LIST)).toEqual([]);
  });

  it('引用链上每一层各写自己的消息号', async () => {
    const { receive } = await start([replyTo('41'), said], {
      get_msg: ({ message_id }) =>
        message_id === 41 ? from(30002, '乙', [replyTo('40'), text(LINK)])() : from(30003, '丙', [card()])(),
    });
    expect((await receive()).replyTo?.content).toBe(
      `${LINK}\n${LINE(41)}\n[该引用消息又引用 丙(30003) 的消息: ${CARD}\n${LINE(40)}]`,
    );
  });

  it.each([LIST, URL_OF])('已知实现端没有 %s 时写它还不支持闪传，不叫她去取', async action => {
    const { receive, fetch } = await start([card()], { [LIST]: page([file(1)]), [action]: failed(1404) });
    await expect(fetch(1)).rejects.toThrow('还不支持闪传');
    answers.get_msg = from(30002, '乙', [card()]);
    expect((await receive({ message: [replyTo('41'), said] })).replyTo?.content).toBe(
      `${CARD}\n[闪传里的文件（msg=41）没有列出来：这个 OneBot 实现端还不支持闪传，看不到里面的文件，也取不下来]`,
    );
  });

  it('引用的不是闪传时不写', async () => {
    const { receive } = await start([replyTo('41'), said], { get_msg: from(30002, '乙', [text('在吗')]) });
    expect((await receive()).replyTo?.content).toBe('在吗');
  });
});

describe('工具读到的消息里有闪传：写法与收到时的一样', () => {
  it('精华列表', async () => {
    const { call } = await start([card()], {
      get_essence_msg_list: () => ok([{ message_id: 42, sender_id: 30001, content: [card()] }]),
    });
    const { essences } = JSON.parse(await call('onebot_get_essence_msg_list', {}));
    expect(essences).toMatchObject([{ content: CARD }]);
  });

  it('没展开过、按 id 当场获取的合并转发，嵌套的一层也一样', async () => {
    const node = (content: unknown[]) => ({ type: 'node', data: { nickname: '甲', user_id: 30002, content } });
    const nested = { type: 'forward', data: { content: [node([card()])] } };
    const { call, receive } = await start(
      [{ type: 'forward', data: { id: 'F1' } }],
      { get_forward_msg: () => ok({ messages: [node([card()]), node([nested])] }) },
      { forward: { enabled: false } },
    );
    await receive();
    const shown = await call('onebot_get_forward_msg', { id: 'F1' });
    expect(shown.split('\n').filter(line => line.includes('闪传'))).toEqual([
      `1. 甲(30002): ${CARD}`,
      `1. 甲(30002): ${CARD}`,
    ]);
  });
});

describe('取回闪传里的文件：存成当前会话的附件', () => {
  it('按序号取：用那个文件的号换地址，下载后存成附件，与别的附件一样读得到', async () => {
    const { fetch, store, attachments, download } = await start([card()], { [LIST]: page(files(1, 3)) });
    const result = await fetch(2);
    expect(result).toEqual({
      ref: expect.stringMatching(/^attachments:\/onebot_10000_group_20001\/2\.[0-9a-f]{16}\.txt$/),
      kind: 'file',
      name: '2.txt',
    });
    expect(await store.readFile(result.ref, 'utf8')).toBe('abc');
    expect(await attachments.get(result.ref)).toMatchObject({ from: 'onebot', kind: 'file', name: '2.txt', size: 3 });
    expect(requests(LIST)).toEqual([{ fileset_id: 'set' }]);
    expect(requests(URL_OF)).toEqual([{ file_id: 'f2' }]);
    expect(download.mock.calls.map(([, source]) => source)).toEqual([DOWNLOAD]);
  });

  it('不写序号时取第一个', async () => {
    const { fetch } = await start([card()], { [LIST]: page(files(1, 3)) });
    expect((await fetch()).name).toBe('1.txt');
  });

  it('链接的第二页用应答里的文件集号与游标取，取到要的那个就不再翻', async () => {
    const { fetch } = await start([text(LINK)], {
      [LIST]: ({ cursor }) => (cursor === undefined ? page(files(1, 18), 'c1')() : page(files(19, 18), 'c2')()),
    });
    expect((await fetch(20)).name).toBe('20.txt');
    expect(requests(LIST)).toEqual([{ share_link: LINK }, { fileset_id: 'set', cursor: 'c1' }]);
  });

  it('游标重复时停下，报列得出几个', async () => {
    const { fetch } = await start([card()], { [LIST]: page(files(1, 18), 'same') });
    await expect(fetch(100)).rejects.toThrow('附件序号超出范围，这条消息列得出 36 个附件（含闪传里的文件）');
    expect(requests(LIST)).toHaveLength(2);
  });

  it('游标一直不重复时至多翻 20 页', async () => {
    let n = 0;
    const { fetch } = await start([card()], { [LIST]: () => page([file(++n)], `c${n}`)() });
    await expect(fetch(1000)).rejects.toThrow('列得出 20 个附件');
    expect(requests(LIST)).toHaveLength(20);
  });

  it('序号超出：报这条消息列得出几个，不换地址', async () => {
    const { fetch } = await start([card()], { [LIST]: page(files(1, 2)) });
    await expect(fetch(3)).rejects.toThrow('列得出 2 个附件');
    expect(requests(URL_OF)).toEqual([]);
  });

  it('消息里原有的附件照旧按自己的序号取，不去列闪传', async () => {
    const image = { type: 'image', data: { file: 'a.png', url: 'https://example.invalid/a.png' } };
    const { fetch } = await start([image, card()], { [LIST]: page([file(1)]) });
    expect(await fetch(1)).toMatchObject({ kind: 'image', name: 'a.png' });
    expect(requests(LIST)).toEqual([]);
    expect(await fetch(2)).toMatchObject({ kind: 'file', name: '1.txt' });
    await expect(fetch(3)).rejects.toThrow('列得出 2 个附件');
  });

  it('没有文件号的：写明 QQ 没给下载，不去换地址', async () => {
    const { fetch } = await start([card()], { [LIST]: page([file(1, { file_id: '', file_name: '<at self>.txt' })]) });
    await expect(fetch(1)).rejects.toThrow('QQ 没给「＜at self>.txt」的下载，取不了');
    expect(requests(URL_OF)).toEqual([]);
  });

  it.each([LIST, URL_OF])('实现端没有 %s（1404）：写明它还不支持闪传', async action => {
    const { fetch } = await start([card()], { [LIST]: page([file(1)]), [action]: failed(1404, '不支持的API') });
    await expect(fetch(1)).rejects.toThrow(/^这个 OneBot 实现端还不支持闪传/);
  });

  it.each([LIST, URL_OF])('实现端回失败（%s）：报它给的原因', async action => {
    const { fetch } = await start([card()], { [LIST]: page([file(1)]), [action]: failed(100, 'QQ 未登录') });
    await expect(fetch(1)).rejects.toThrow(`OneBot action ${action} 失败（retcode=100）：QQ 未登录`);
  });

  it.each([
    ['没有数据', null],
    ['没有地址', { expires_in: 60 }],
    ['空地址', { url: '' }],
    ['包在数组里的地址', { url: [DOWNLOAD] }],
    ['本机路径', { url: `file:///${KEY}` }],
    ['内联数据', { url: 'data:text/plain;base64,YWJj' }],
    ['解析不了的网址', { url: `https://[${KEY}` }],
  ])('换地址交回%s：报没有给出下载地址，不下载', async (_, data) => {
    const { fetch, download, logs } = await start([card()], { [LIST]: page([file(1)]), [URL_OF]: () => ok(data) });
    await expect(fetch(1)).rejects.toThrow(new Error(`实现端的 ${URL_OF} 没有给出下载地址，文件可能已经过期`));
    expect(download).not.toHaveBeenCalled();
    expect(logs.join('\n')).not.toContain(KEY);
  });

  it.each([
    ['少了', 'ab', 2],
    ['空的', '', 0],
    ['报错页', '<html>链接已过期</html>', 28],
  ])('下到的内容与列出的大小对不上（%s）：算失败，不存', async (_, body, got) => {
    const { fetch, stored } = await start([card()], { [LIST]: page([file(1)]) }, { body: () => new Response(body) });
    await expect(fetch(1)).rejects.toThrow(
      new Error(`下到 ${got} 字节，闪传里列的是 3 字节，没有存：没下全，或链接过期、给回的是报错页`),
    );
    expect([...stored.keys()]).toEqual([]);
  });

  it('状态码不是 2xx：算失败，不存', async () => {
    const { fetch, stored } = await start(
      [card()],
      { [LIST]: page([file(1)]) },
      { body: () => new Response('abc', { status: 403 }) },
    );
    await expect(fetch(1)).rejects.toThrow('HTTP 403');
    expect([...stored.keys()]).toEqual([]);
  });

  it('列出的大小超过按需取回的上限：写明上限，不换地址', async () => {
    const { fetch } = await start(
      [card()],
      { [LIST]: page([file(1), file(2, { file_size: 4 })]) },
      { fetchMaxBytes: 3 },
    );
    await expect(fetch(2)).rejects.toThrow(/^附件超过单文件上限 3 字节$/);
    expect(requests(URL_OF)).toEqual([]);
    expect((await fetch(1)).name).toBe('1.txt');
  });

  it('下载地址不进日志、报错与工具结果', async () => {
    let status = 200;
    const { fetch, receive, logs } = await start(
      [card()],
      { [LIST]: page([file(1)]) },
      { body: () => new Response('abc', { status }) },
    );
    const message = await receive();
    const result = await fetch(1);
    status = 500;
    const error = await fetch(1).catch(String);
    expect(error).toContain('HTTP 500');
    expect([message.content, JSON.stringify(result), error, ...logs].join('\n')).not.toContain(KEY);
  });

  it('取回时实现端过了 20 秒才应答的照收，满 30 秒才当没等到', async () => {
    const { fetch } = await start([card()], { [LIST]: () => undefined, [URL_OF]: () => undefined });
    vi.useFakeTimers();
    try {
      const job = fetch(1).then(String, String);
      const now = () => Promise.race([job, '还在等']);
      await vi.advanceTimersByTimeAsync(20_001);
      answerLate(LIST, page([file(1)])());
      await vi.advanceTimersByTimeAsync(29_999);
      expect(requests(URL_OF)).toHaveLength(1);
      expect(await now()).toBe('还在等');
      await vi.advanceTimersByTimeAsync(1);
      expect(await now()).toContain(NO_REPLY);
    } finally {
      vi.useRealTimers();
    }
  });

  it('列完之后断线：报没等到应答，不说换了账号', async () => {
    const { fetch } = await start([card()], {
      [LIST]: () => {
        dropAfterAnswer();
        return page([file(1)])();
      },
    });
    await expect(fetch(1)).rejects.toThrow(new Error(NO_REPLY));
    expect(requests(URL_OF)).toEqual([]);
  });

  it.each([LIST, URL_OF])('等 %s 的回执期间断线：报没等到应答，不说它可能已经执行、别再做', async action => {
    const { fetch } = await start([card()], { [LIST]: page([file(1)]), [action]: () => undefined });
    const job = fetch(1);
    await vi.waitFor(() => expect(requests(action)).toHaveLength(1));
    wire.emit('close');
    await expect(job).rejects.toThrow(new Error(NO_REPLY));
  });

  it.each([LIST, URL_OF])('等 %s 的回执期间停用：当即停下，不留半截', async action => {
    const { fetch, stored, download } = await start([card()], { [LIST]: page([file(1)]), [action]: () => undefined });
    const job = fetch(1).then(
      () => 'stored',
      () => 'failed',
    );
    await vi.waitFor(() => expect(requests(action)).toHaveLength(1));
    await app.plugins.disable(onebot.name);
    expect(await job).toBe('failed');
    expect(download).not.toHaveBeenCalled();
    expect([...stored.keys()]).toEqual([]);
  });

  it('下载期间停用：下载的信号断开，之后才到的内容不存', async () => {
    let release: (response: Response) => void = () => {};
    const { fetch, stored, download } = await start(
      [card()],
      { [LIST]: page([file(1)]) },
      { body: () => new Promise<Response>(resolve => (release = resolve)) },
    );
    const job = fetch(1).then(
      () => 'stored',
      () => 'failed',
    );
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    await app.plugins.disable(onebot.name);
    expect(download.mock.calls[0][2]?.signal?.aborted).toBe(true);
    release(new Response('abc'));
    expect(await job).toBe('failed');
    expect([...stored.keys()]).toEqual([]);
  });

  it('列文件期间调用方中止：不再换地址', async () => {
    const stop = new AbortController();
    const { fetch } = await start([card()], {
      [LIST]: () => {
        stop.abort(new Error('zz-停下'));
        return page([file(1)])();
      },
    });
    await expect(fetch(1, { signal: stop.signal })).rejects.toThrow('zz-停下');
    expect(requests(URL_OF)).toEqual([]);
  });

  it('换地址期间调用方中止：不下载', async () => {
    const stop = new AbortController();
    const { fetch, download } = await start([card()], {
      [LIST]: page([file(1)]),
      [URL_OF]: () => {
        stop.abort(new Error('zz-停下'));
        return ok({ url: DOWNLOAD });
      },
    });
    await expect(fetch(1, { signal: stop.signal })).rejects.toThrow('zz-停下');
    expect(download).not.toHaveBeenCalled();
  });

  it('列完之后这条连接换了号：不经新账号换地址', async () => {
    const { fetch } = await start([card()], {
      [LIST]: () => {
        push({ post_type: 'message', message_type: 'group', self_id: 10009, group_id: 20001, message: ' ' });
        return page([file(1)])();
      },
    });
    await expect(fetch(1)).rejects.toThrow('这条连接已换成别的账号');
    expect(requests(URL_OF)).toEqual([]);
  });
});
