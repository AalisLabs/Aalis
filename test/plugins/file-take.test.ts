import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment, OriginTurn } from '../../packages/api-authority/src/index.js';
import { sessionDirName } from '../../packages/api-media/src/index.js';
import { ACCESS_UNKNOWN } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 取文件（file_take）：把会话里收到的文件（会话附件）取进本机，写到给的路径（绝对，或相对当前目录），目标已存在时不覆盖。
// 按一次本地写入判（判写进去的位置，读出来的那一头不算）。文件先过附件判据：本会话树的照取；别的会话的对这一轮的人在范围内
// 或这一轮是 owner 才取、按普通门槛（不算在范围内），别的直接拒、不出卡；不在会话附件目录下的谁都取不了。
// 起真的触及、本地存储、会话管理与权限；工具表是记下登记的替身，处理函数直接调，取用判定由用例给（记下每次交来的判定）。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const PDF = Buffer.from('%PDF-1.4\n<占位>\n');
const OUT_OF_SCOPE =
  '这个引用不在这一轮能取的范围里：只认会话里收到的文件（工具结果或历史里的 ref），认不出是哪个会话的也不能取';
const NOT_IN_RANGE = '这个文件是别的会话收到的，对这一轮的人不在这个会话能读到的范围里，不能取进本机';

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

type Spec = Omit<RegisteredTool, 'pluginName'>;

/** 一个群成员（不是 owner）在会话里发来的一轮 */
const memberTurn = (sessionId: string): OriginTurn => ({
  sessionId,
  platform: 'onebot',
  userId: '30001',
  people: [{ platform: 'onebot', userId: '30001' }],
  inbound: {},
});

/** 会话收到的文件：它的会话附件目录里的一份的存储地址 */
const received = (sessionId: string, name = 'r.pdf') => `attachments:/${sessionDirName(sessionId)}/${name}`;

/** 起系统工具（写入上限 64 字节）；建一个项目会话（主目录 proj）与另一个 WebUI 会话，群预置在会话表里 */
async function start() {
  const { app, host, memory } = await startReach(dirs, { rooms: { [GROUP]: undefined } });
  apps.push(app);
  const registered = new Map<string, Spec>();
  host.provide.use(tools, {
    register: (tool: Spec) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  await app.plugin(toolSystemPlugin, { file: { maxWriteSize: 64 } });
  await pluginsSettled(app);
  const sm = host.sessionManager.use;
  const project = dir(join(dirs.base, 'proj'));
  const outside = dir(join(dirs.base, 'outside'));
  const session = await projectSession(sm, project);
  const other = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  const store = app.bind({ storage }).storage.use;
  for (const id of [session, other, GROUP]) await store.writeFile(received(id), PDF);
  const settings = app.bind({ sessionSettings }).sessionSettings.use;
  const cards: Judgment[][] = [];
  let grant = false;
  /** turn 缺省是 owner 在会话里亲手发来的一轮 */
  const take = async (args: Record<string, unknown>, turn: OriginTurn = ownerTurn(session)) => {
    const tool = registered.get('file_take');
    if (!tool) throw new Error('没有登记 file_take');
    const out = await tool.handler(args, {
      ...turn,
      approveFor: async judgments => {
        cards.push([...judgments]);
        const asked = judgments.find(each => each.ok && each.ask !== undefined);
        return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
      },
    });
    return JSON.parse(out as string);
  };
  return {
    sm,
    memory,
    registered,
    project,
    outside,
    session,
    other,
    store,
    cards,
    take,
    tier: (value: string) => settings.update({ sessionId: session }, { plugin: reachPlugin.name, key: 'tier', value }),
    readScope: (value: string[]) =>
      settings.update({ sessionId: session }, { plugin: sessionManagerPlugin.name, key: 'readScope', value }),
    grantAll: () => {
      grant = true;
    },
  };
}

describe('取文件', () => {
  it('声明碰读别的会话与写本机：普通门槛只有 owner，范围内 0 级，不确认；在系统工具的文件工具里', async () => {
    const { registered } = await start();
    const tool = registered.get('file_take');
    expect(tool?.touches).toEqual(['session:read', 'local:write']);
    expect(tool?.policy).toEqual({ level: 'owner', inScope: 0, confirm: false });
    expect(tool?.definition.function.parameters.required).toEqual(['ref', 'path']);
  });

  it('本会话收到的：写到相对当前目录的路径，回真实路径；按一次写判，读的那一头不交；工作区档写进围栏算在范围内', async () => {
    const { project, session, cards, take } = await start();
    expect(await take({ ref: `ref:${received(session)}`, path: 'docs/报告.pdf' })).toEqual({
      ok: true,
      path: join(project, 'docs', '报告.pdf'),
      size: PDF.length,
    });
    expect(readFileSync(join(project, 'docs', '报告.pdf'))).toEqual(PDF);
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
  });

  it('目标已存在时不覆盖，回错误，原文件不动', async () => {
    const { project, session, take } = await start();
    writeFileSync(join(project, 'a.pdf'), 'old');
    expect((await take({ ref: received(session), path: 'a.pdf' })).error).toContain('目标已存在');
    expect(readFileSync(join(project, 'a.pdf'), 'utf8')).toBe('old');
  });

  it('隔离档：写进围栏的算在范围内；写到围栏外的要问，没批不写，批了照写；关闭档拒', async () => {
    const { project, outside, session, cards, take, tier, grantAll } = await start();
    await tier('isolated');
    expect(await take({ ref: received(session), path: 'in.pdf' })).toMatchObject({ ok: true });
    expect(cards.at(-1)).toEqual([{ ok: true, inRange: true }]);
    const target = join(outside, 'out.pdf');
    expect(await take({ ref: received(session), path: target })).toEqual({ error: '没批' });
    expect(cards.at(-1)).toEqual([{ ok: true, inRange: false, ask: `写 ${target}：超出了可写范围` }]);
    expect(existsSync(target)).toBe(false);
    grantAll();
    expect(await take({ ref: received(session), path: target })).toMatchObject({ ok: true, path: target });
    await tier('off');
    expect((await take({ ref: received(session), path: 'off.pdf' })).error).toMatch(/没有本地效果/);
    expect(existsSync(join(project, 'off.pdf'))).toBe(false);
  });

  it('别的会话收到的：对这一轮的人在范围内的或 owner 才取，按普通门槛（不算在范围内），与写的判定在一张卡上；别的直接拒，不出卡', async () => {
    const { project, session, other, cards, take, readScope } = await start();
    await readScope([]);
    const member = memberTurn(session);
    // owner 取得到判得出来历的任何会话的：owner 的 WebUI 会话、读范围外的群
    expect(await take({ ref: received(other), path: 'w.pdf' })).toMatchObject({ ok: true });
    expect(cards).toEqual([
      [
        { ok: true, inRange: false },
        { ok: true, inRange: true },
      ],
    ]);
    expect(await take({ ref: received(GROUP), path: 'g.pdf' })).toMatchObject({ ok: true });
    expect(cards).toHaveLength(2);
    // 别人：owner 的会话（主人是 owner）与读范围外的群直接拒
    expect(await take({ ref: received(other), path: 'w2.pdf' }, member)).toEqual({ error: NOT_IN_RANGE });
    expect(await take({ ref: received(GROUP), path: 'g2.pdf' }, member)).toEqual({ error: NOT_IN_RANGE });
    expect(cards).toHaveLength(2);
    expect(existsSync(join(project, 'g2.pdf'))).toBe(false);
    // 读范围勾上 QQ 的群：群对他在范围内
    await readScope(['onebot:group']);
    expect(await take({ ref: received(GROUP), path: 'g2.pdf' }, member)).toMatchObject({ ok: true });
    expect(cards).toHaveLength(3);
    // 读范围是全部也一样：有主人的只算主人本人，owner 的会话对他不在范围内
    await readScope(['*']);
    expect(await take({ ref: received(other), path: 'w3.pdf' }, member)).toEqual({ error: NOT_IN_RANGE });
    expect(cards).toHaveLength(3);
  });

  it('调用所在会话历史里系统记下的引用照取，别的会话的也一样；判不出来历的会话的拒，回原因', async () => {
    const { sm, memory, project, session, store, cards, take } = await start();
    const recorded: Message = {
      role: 'user',
      content: '<占位>',
      metadata: { [WellKnownMetadataKeys.Attachments]: [{ kind: 'file', ref: received(GROUP) }] },
    };
    memory.getFullHistory = async (id: string) => (id === session ? [recorded] : []);
    expect(await take({ ref: received(GROUP), path: 'g.pdf' })).toMatchObject({ ok: true });
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
    // 按 id 兜底建档的空记录判不出来历
    await sm.ensureSession('zz:orphan');
    await store.writeFile(received('zz:orphan'), PDF);
    expect(await take({ ref: received('zz:orphan'), path: 'o.pdf' })).toEqual({ error: toSource(ACCESS_UNKNOWN) });
    expect(existsSync(join(project, 'o.pdf'))).toBe(false);
  });

  it('不在会话附件目录下的、不是存储地址的谁都取不了，不出卡；超过写入上限的不取', async () => {
    const { project, session, store, cards, take } = await start();
    await store.writeFile('workspace:/zz.pdf', PDF);
    for (const ref of [
      'workspace:/zz.pdf',
      'data:/files/zz.pdf',
      join(project, 'x.pdf'),
      'https://example.invalid/a.pdf',
    ])
      expect(await take({ ref, path: 'x.pdf' })).toEqual({ error: OUT_OF_SCOPE });
    await store.writeFile(received(session, 'big.pdf'), Buffer.alloc(65));
    expect((await take({ ref: received(session, 'big.pdf'), path: 'big.pdf' })).error).toContain('64');
    expect(cards).toEqual([]);
    expect(existsSync(join(project, 'x.pdf'))).toBe(false);
    expect(existsSync(join(project, 'big.pdf'))).toBe(false);
  });
});
