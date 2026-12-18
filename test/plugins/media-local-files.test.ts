import { existsSync, mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authority, type Judgment, type OriginTurn } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { isAttachmentName, sessionDirName } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { dir, ownerTurn, type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import { emptyMediaCaps } from '../fixtures/service-ref.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 发文件、看图与回复里的媒体标记遇到本机文件：用真实路径（绝对，或相对会话的当前目录），按读交触及的判定，过了经存储的本机文件
// 视图读。发出去的（send_attachment 的 path、回复里本机路径的标记）先拷进调用所在会话的会话附件，发出的附件与记进历史的是
// 拷贝的存储地址；清理（/clear 与删会话）删掉这些拷贝。回复里的标记出不了卡：判定放行（没有要问的）、门槛够才转（不在围栏内
// 只有 owner，在围栏内 0 级），其余留在正文里。不在会话附件目录下的存储地址不再算本机文件，谁都取不了。
// 起真的触及、本地存储、会话管理与权限（owner 是本机控制台与 onebot 的 <owner>），数据目录、安装集与操作系统用户的主目录都在
// 一个临时目录里；工具表是记下登记的替身，处理函数直接调，取用判定由用例给（记下每次交来的判定）。
// ════════════════════════════════════════════════════════════

/** 1×1 的 PNG */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const GROUP = 'onebot:10000:group:20001';
const MEMBER = { platform: 'onebot', userId: '30001' };
const SEND_OUT_OF_SCOPE =
  '这个引用不在这一轮能取的范围里：只认会话里的附件引用（工具结果或历史里的 ref），认不出是哪个会话的也不能取；本机文件用 path';
const CONFIG = {
  vision: { recognizeOnArrival: false, maxTokens: 300 },
  audio: { mode: 'disabled' },
  video: { mode: 'disabled' },
  animatedImage: { maxFrames: 4 },
  contextHistory: { enabled: false, maxMessages: 0 },
} as unknown as MediaConfigResolved;

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/**
 * 起触及、image-sender 与看图工具；建一个 WebUI 会话（主目录是默认工作区），在默认工作区放 img/a.png，在群的文件夹放 a.png，
 * 在操作系统用户主目录的 .ssh 下放 a.png
 */
async function start() {
  const { app, host, paths } = await startReach(dirs, { rooms: { [GROUP]: undefined } });
  apps.push(app);
  const handlers = new Map<string, RegisteredTool['handler']>();
  host.provide.use(tools, {
    register: (tool: Omit<RegisteredTool, 'pluginName'>) => {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => void handlers.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await app.plugins.register(imageSenderPlugin);
  const bound = app.bind({ tools, memory, events, sessionManager, reach, storage, hooks });
  setMediaRuntime({ proc: {} as never, storage: bound.storage.use, network: {} as never });
  registerMediaTools(bound, new MediaServiceImpl(emptyMediaCaps(silentLogger()), CONFIG));
  await pluginsSettled(app);
  const sent: OutgoingMessage[] = [];
  bound.events.use.on('outbound:message', message => {
    sent.push(message);
    message.delivery = Promise.resolve({ ok: true });
  });
  const webui = (await host.sessionManager.use.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  writeFileSync(join(dir(join(paths.workspace, 'img')), 'a.png'), PNG);
  writeFileSync(join(dir(join(paths.places, 'onebot', 'group', '20001')), 'a.png'), PNG);
  const ssh = join(dir(join(dirs.user, '.ssh')), 'a.png');
  writeFileSync(ssh, PNG);
  const settings = app.bind({ sessionSettings }).sessionSettings.use;
  const cards: Judgment[][] = [];
  let grant = false;
  const call = async (name: string, args: Record<string, unknown>, turn: OriginTurn) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`没有登记 ${name}`);
    const out = await handler(args, {
      ...turn,
      acceptsImages: true,
      approveFor: async (judgments: readonly Judgment[]) => {
        cards.push([...judgments]);
        const asked = judgments.find(each => each.ok && each.ask !== undefined);
        return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
      },
    } as never);
    return typeof out === 'string' ? JSON.parse(out) : out;
  };
  let turns = 0;
  /** 一轮里她的回复经网关派发：先跑 agent:turn:before（输入是 inputs，during 在派发之前改它），交回转成附件的地址 */
  const replyIn = async (
    inputs: IncomingMessage[],
    content: string,
    during?: (inputs: Array<{ message: IncomingMessage }>) => void,
  ) => {
    const turnId = `t${++turns}`;
    const sessionId = inputs[0].sessionId;
    const message: OutgoingMessage = { sessionId, source: 'agent', markup: true, content, turnId };
    const data = { turnId, sessionId, inputs: inputs.map(input => ({ message: input })) };
    await bound.hooks.use.run('agent:turn:before', data, async () => {
      during?.(data.inputs);
      await bound.hooks.use.run('outbound:dispatch', { message, metadata: {} }, async () => {});
    });
    return { data: message.attachments?.map(att => att.data) ?? [], content: message.content };
  };
  return {
    app,
    paths,
    bound,
    webui,
    ssh,
    sent,
    cards,
    call,
    replyIn,
    grantAll: () => {
      grant = true;
    },
    tier: (sessionId: string, value: string) =>
      settings.update({ sessionId }, { plugin: reachPlugin.name, key: 'tier', value }),
  };
}

/** WebUI 会话里 owner 说的一句 */
const ownerSaid = (sessionId: string): IncomingMessage => ({
  content: '<占位>',
  sessionId,
  platform: 'webui',
  userId: 'console',
});
const memberSaid: IncomingMessage = { content: '<占位>', sessionId: GROUP, platform: 'onebot', userId: MEMBER.userId };
const tag = (url: string) => `<image url="${url}"/>`;
/** 会话里拷贝的存储地址：会话附件，文件名是「原文件名.内容哈希.扩展名」 */
const copied = (sessionId: string) => new RegExp(`^attachments:/${sessionDirName(sessionId)}/a\\.[0-9a-f]{16}\\.png$`);
/** 会话的附件目录在磁盘上的位置 */
const attachmentsDir = (sessionId: string) => join(dirs.data, 'attachments', sessionDirName(sessionId));

describe('发文件的 path', () => {
  it('接在当前目录后，按读判，拷进会话附件再发；发出的附件与结果里的 ref 是拷贝的存储地址，拿它的 ref 能再发', async () => {
    const { webui, sent, cards, call, tier } = await start();
    await tier(webui, 'workspace');
    const out = await call('send_attachment', { kind: 'image', path: 'img/a.png' }, ownerTurn(webui));
    expect(out).toMatchObject({
      ok: true,
      sent: { kind: 'image', via: 'path', ref: expect.stringMatching(copied(webui)) },
    });
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
    expect(
      sent.map(message => message.attachments),
      '发出的附件带原文件名',
    ).toEqual([[{ kind: 'image', data: out.sent.ref, ref: out.sent.ref, name: 'a.png' }]]);
    expect(readdirSync(attachmentsDir(webui)).filter(isAttachmentName)).toHaveLength(1);
    // 元信息带原文件名，来历记发它的插件，没有发来的人
    const meta = JSON.parse(readFileSync(join(attachmentsDir(webui), `${out.sent.ref.split('/').pop()}.json`), 'utf8'));
    expect(meta).toEqual({
      name: 'a.png',
      size: PNG.length,
      kind: 'image',
      format: 'PNG',
      from: '@aalis/plugin-image-sender',
      receivedAt: expect.any(Number),
    });
    expect(await call('send_attachment', { kind: 'image', ref: `ref:${out.sent.ref}` }, ownerTurn(webui))).toEqual({
      ok: true,
      sent: { kind: 'image', via: 'ref', ref: out.sent.ref },
    });
  });

  it('读写都要批的要问，没批不读不发；不是图片的回文件头的话；超过上限的不读；都不拷；关闭档拒', async () => {
    const { paths, webui, ssh, sent, cards, call, tier } = await start();
    await tier(webui, 'workspace');
    expect(await call('send_attachment', { kind: 'image', path: ssh }, ownerTurn(webui))).toEqual({ error: '没批' });
    expect(cards.at(-1)).toEqual([expect.objectContaining({ ok: true, ask: expect.any(String) })]);
    writeFileSync(join(paths.workspace, 'note.png'), 'llm:\n  apiKey: <占位 key>\n');
    expect((await call('send_attachment', { kind: 'image', path: 'note.png' }, ownerTurn(webui))).error).toMatch(
      /不是受支持的图片格式/,
    );
    const big = join(paths.workspace, 'big.png');
    writeFileSync(big, PNG);
    truncateSync(big, 101 * 1024 * 1024);
    expect((await call('send_attachment', { kind: 'image', path: big }, ownerTurn(webui))).error).toMatch(
      /最多发 100 MiB/,
    );
    await tier(webui, 'off');
    expect((await call('send_attachment', { kind: 'image', path: 'img/a.png' }, ownerTurn(webui))).error).toBeTruthy();
    expect(sent).toEqual([]);
    expect(existsSync(attachmentsDir(webui))).toBe(false);
  });

  it('kind 为 file：任何格式都不核文件头，拷进会话附件、按文件发出；超过上限的照旧不读', async () => {
    const { paths, webui, sent, call, tier } = await start();
    await tier(webui, 'workspace');
    mkdirSync(join(paths.workspace, 'site'), { recursive: true });
    writeFileSync(join(paths.workspace, 'site', 'index.html'), '<!doctype html><p>占位</p>\n');
    const out = await call('send_attachment', { kind: 'file', path: 'site/index.html' }, ownerTurn(webui));
    expect(out).toMatchObject({
      ok: true,
      sent: {
        kind: 'file',
        via: 'path',
        ref: expect.stringMatching(new RegExp(`^attachments:/${sessionDirName(webui)}/index\\.[0-9a-f]{16}\\.html$`)),
      },
    });
    const meta = JSON.parse(readFileSync(join(attachmentsDir(webui), `${out.sent.ref.split('/').pop()}.json`), 'utf8'));
    expect(meta).toMatchObject({ name: 'index.html', kind: 'file', from: '@aalis/plugin-image-sender' });
    // 按 ref 再发：名字取会话附件元信息里记的原文件名，QQ 上收到的文件照旧叫 index.html
    expect(await call('send_attachment', { kind: 'file', ref: out.sent.ref }, ownerTurn(webui))).toMatchObject({
      ok: true,
    });
    const file = { kind: 'file', data: out.sent.ref, ref: out.sent.ref, name: 'index.html' };
    expect(sent.map(message => message.attachments)).toEqual([[file], [file]]);
    const big = join(paths.workspace, 'big.bin');
    writeFileSync(big, '');
    truncateSync(big, 101 * 1024 * 1024);
    expect((await call('send_attachment', { kind: 'file', path: big }, ownerTurn(webui))).error).toMatch(
      /最多发 100 MiB/,
    );
    expect(sent).toHaveLength(2);
  });

  it('ref 写不在会话附件目录下的存储地址：取不了，owner 也一样', async () => {
    const { webui, sent, call } = await start();
    expect(await call('send_attachment', { kind: 'image', ref: 'workspace:/img/a.png' }, ownerTurn(webui))).toEqual({
      error: SEND_OUT_OF_SCOPE,
    });
    expect(sent).toEqual([]);
  });

  it('清理（/clear 与删会话）删掉拷进会话附件的文件：只清所选的类型，会话级清这个会话的，全局清各会话的', async () => {
    const { bound, webui, call, tier } = await start();
    await tier(webui, 'workspace');
    const send = () => call('send_attachment', { kind: 'image', path: 'img/a.png' }, ownerTurn(webui));
    const clear = async (data: Record<string, unknown>) => {
      const full = { results: [] as Array<{ source: string }>, ...data };
      await bound.hooks.use.run('memory:clear', full as never, async () => {});
      return full.results.filter(line => line.source === 'session-attachments');
    };
    const copies = attachmentsDir(webui);
    await send();
    expect(await clear({ scope: 'session', sessionId: webui, types: ['audio'] })).toEqual([
      expect.objectContaining({ type: 'audio', success: true }),
    ]);
    expect(existsSync(copies)).toBe(true);
    expect(await clear({ scope: 'session', sessionId: webui })).toContainEqual(
      expect.objectContaining({ type: 'image', success: true }),
    );
    expect(existsSync(copies)).toBe(false);
    await send();
    // 全局清带着发指令的会话（不是拷贝所在的那个）
    await clear({ scope: 'all', sessionId: GROUP });
    expect(existsSync(copies)).toBe(false);
  });
});

describe('看图的 path', () => {
  it('接在当前目录后，按读判、经本机文件视图读；读写都要批的要问，没批不读', async () => {
    const { webui, ssh, cards, call, tier } = await start();
    await tier(webui, 'workspace');
    const viewed = await call('analyze_image', { path: 'img/a.png' }, ownerTurn(webui));
    expect(viewed).toMatchObject({ images: [expect.stringMatching(/^data:image\/png;base64,/)] });
    expect(JSON.parse(viewed.content), '结果里记下原来的来源').toMatchObject({ ok: true, path: 'img/a.png' });
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
    expect(await call('analyze_image', { path: ssh }, ownerTurn(webui))).toEqual({ error: '没批' });
  });
});

describe('回复里本机路径的标记', () => {
  it('owner 那一轮：判定放行的转成附件（拷进会话附件），要问的与关闭档的不转、留在正文里', async () => {
    const { webui, ssh, replyIn, tier } = await start();
    await tier(webui, 'workspace');
    const converted = await replyIn([ownerSaid(webui)], `一${tag('img/a.png')}二${tag(ssh)}`);
    expect(converted.data).toEqual([expect.stringMatching(copied(webui))]);
    expect(converted.content).toBe(`一二${tag(ssh)}`);
    await tier(webui, 'off');
    expect((await replyIn([ownerSaid(webui)], tag('img/a.png'))).data).toEqual([]);
  });

  it('群成员那一轮：档位许可的读都转（隔离档只有会话的目录，工作区档整台机器）；要问的不转', async () => {
    const { paths, ssh, replyIn, tier } = await start();
    const elsewhere = tag(join(paths.workspace, 'img', 'a.png'));
    await tier(GROUP, 'isolated');
    expect((await replyIn([memberSaid], tag('a.png'))).data).toEqual([expect.stringMatching(copied(GROUP))]);
    expect((await replyIn([memberSaid], elsewhere)).data).toEqual([]);
    await tier(GROUP, 'workspace');
    expect((await replyIn([memberSaid], tag('a.png'))).data).toEqual([expect.stringMatching(copied(GROUP))]);
    expect((await replyIn([memberSaid], elsewhere)).data).toEqual([expect.stringMatching(copied(GROUP))]);
    expect((await replyIn([memberSaid], tag(ssh))).data).toEqual([]);
  });

  it('按回合记下的是输入的引用：owner 那一轮插进封禁的人的输入之后不转；认不出这一轮的（不带回合 id、这一轮结束之后带它的回合 id）按没有人的一轮判', async () => {
    const { app, webui, bound, replyIn, tier } = await start();
    await tier(webui, 'workspace');
    (app.bind({ authority }).authority.use as AuthorityManager).setUserLevel(MEMBER, -1);
    // 用户主目录下不受保护的一处：工作区档读整台机器，在档位许可里，门槛 0；封禁的人不够 0 级，没有人的一轮够
    const pic = join(dir(join(dirs.user, 'pics')), 'a.png');
    writeFileSync(pic, PNG);
    const elsewhere = tag(pic);
    expect((await replyIn([ownerSaid(webui)], elsewhere)).data, '插进之前照转').toHaveLength(1);
    const inserted = await replyIn([ownerSaid(webui)], elsewhere, inputs => {
      inputs.push({ message: { ...memberSaid, sessionId: webui } });
    });
    expect(inserted.data).toEqual([]);
    const message: OutgoingMessage = { sessionId: webui, source: 'agent', markup: true, content: elsewhere };
    await bound.hooks.use.run('outbound:dispatch', { message, metadata: {} }, async () => {});
    expect(message.attachments ?? []).toHaveLength(1);
    // 标记转成附件之后从正文里去掉了，另写一条
    const late: OutgoingMessage = { sessionId: webui, source: 'agent', markup: true, content: elsewhere, turnId: 't2' };
    await bound.hooks.use.run('outbound:dispatch', { message: late, metadata: {} }, async () => {});
    expect(late.attachments ?? [], '这一轮结束之后带它的回合 id 的也认不出').toHaveLength(1);
  });

  it('带协议名的写法不当本机路径；盘符写法照本机路径判（这里按相对当前目录解析）', async () => {
    const { paths, webui, replyIn, tier } = await start();
    await tier(webui, 'workspace');
    writeFileSync(join(dir(join(paths.workspace, 'C:')), 'a.png'), PNG);
    writeFileSync(join(paths.workspace, 'x:a.png'), PNG);
    expect((await replyIn([ownerSaid(webui)], tag('C:/a.png'))).data).toEqual([expect.stringMatching(copied(webui))]);
    expect((await replyIn([ownerSaid(webui)], tag('x:a.png'))).data).toEqual([]);
  });

  it('地址的引号前后配对：双引号里可以有单引号、单引号里可以有双引号；前后不配对的不是标记，留在正文里', async () => {
    const { paths, webui, replyIn, tier } = await start();
    await tier(webui, 'workspace');
    writeFileSync(join(paths.workspace, 'img', "it's.png"), PNG);
    writeFileSync(join(paths.workspace, 'img', 'say "hi".png'), PNG);
    const landed = expect.stringMatching(new RegExp(`^attachments:/${sessionDirName(webui)}/`));
    for (const quoted of [`<image url="img/it's.png"/>`, `<image url='img/say "hi".png'/>`]) {
      expect(await replyIn([ownerSaid(webui)], `一${quoted}二`), quoted).toEqual({ data: [landed], content: '一二' });
    }
    for (const unpaired of [`<image url="img/a.png'/>`, `<image url='img/a.png"/>`]) {
      expect(await replyIn([ownerSaid(webui)], unpaired), unpaired).toEqual({ data: [], content: unpaired });
    }
  });
});
