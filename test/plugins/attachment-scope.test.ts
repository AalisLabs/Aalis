import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AttachmentScopeDeps,
  attachmentArg,
  attachmentForOwner,
  attachmentInScope,
  attachmentRef,
  attachmentScopeOf,
  type SessionAttachmentsService,
  sessionAttachments,
  sessionAttachmentsUri,
  sessionDirName,
  takeAttachments,
} from '../../packages/api-media/src/index.js';
import { ACCESS_UNKNOWN, type AccessVerdict, type SessionInfo } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { App, type LifecycleCap, type Logger, provide } from '../../packages/core/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import type { TextRef } from '../../packages/schema-i18n/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import type { RenderRequest } from '../../packages/util-node-chromium/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { storedRoom } from '../fixtures/rooms.js';
import { emptyMediaCaps, fixedRef, ref } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 附件判据（api-media 的 attachmentInScope）只认会话附件目录（`attachments:/<会话目录>/`）里的：按目录名反查会话（按大小写折叠比，
// 候选取并集），都在本会话树里的与调用所在会话历史里系统记下的能取、没有要判的会话，本会话树以外的候选（含与本会话树撞名的）
// 交还给调用方判（第一方的 attachmentScopeOf 换成会话管理的取用判定，交给工具调用上下文的 approveFor）；不在会话附件目录下的
// 一律不能取，历史里记过的也一样（本机文件用真实路径，经触及判，见 media-local-files）。签发下载句柄的 attachmentForOwner 不读
// 历史，界面的读者是 owner：本会话树以外的判得出来历就签，不看在不在范围内。取用规则本身由会话管理的参数化表钉住（session-access-rule），这里只看分流。会话表与
// 历史都是内存替身；写入一节用真的会话附件服务（会话管理提供，存储是内存替身）写，断言判据接受它交回的地址，是会话目录名的
// 唯一守卫；另核绘图与媒体识别经它写、记下各自的来历。
// ════════════════════════════════════════════════════════════

const OWNER_QQ = '90001';
const GROUP = 'onebot:10000:group:20001';
const OWNER_PRIVATE = `onebot:10000:private:${OWNER_QQ}`;
const WEBUI = 'webui-session-1';
const CHILD = `${GROUP}::sub1`;
const GRANDCHILD = `${CHILD}::sub2`;
const OTHER_GROUP = 'onebot:10000:group:20002';
const GROUP_DIR = 'onebot_10000_group_20001';
const OTHER_DIR = 'onebot_10000_group_20002';
/** 目录名撞车的三组会话：只在 `:` 与 `_` 上有区别的，只差大小写的，与只差组合、分解写法的（é 与 e 加组合尖音符） */
const SAME_DIR = ['zz:a_b', 'zz:a:b'];
const CASE_ONLY = ['zz:s', 'ZZ:S'];
const FORM_ONLY = ['zz:\u00e9', 'zz:e\u0301'];
/** 一份附件的文件名 */
const FILE = 'x.0123456789abcdef.png';

const renders = vi.hoisted(() => ({ png: new Uint8Array(0), frames: [] as Uint8Array[] }));
vi.mock(import('../../packages/util-node-chromium/src/index.js'), async importOriginal => ({
  ...(await importOriginal()),
  OfflineRenderer: class {
    renderPng = async ({ entry }: RenderRequest) => ({ png: renders.png, requested: [entry] });
    renderFrames = async ({ entry }: RenderRequest) => ({
      frames: renders.frames,
      durationMs: 1000,
      animationCount: 1,
      requested: [entry],
    });
    dispose = async () => {};
  } as never,
}));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function session(id: string, fields: Partial<SessionInfo> = {}): SessionInfo {
  return { id, children: [], status: 'waiting', createdAt: 0, updatedAt: 0, kind: 'room', ...fields };
}

/** 会话表：群（带一个子会话与孙会话）、owner 的 IM 私聊、WebUI 会话、另一个群，与目录名撞车的两组 */
const SESSIONS = new Map<string, SessionInfo>([
  [GROUP, { ...(storedRoom(GROUP) as unknown as SessionInfo), children: [CHILD] }],
  [CHILD, session(CHILD, { parentId: GROUP, children: [GRANDCHILD] })],
  [GRANDCHILD, session(GRANDCHILD, { parentId: CHILD })],
  [OWNER_PRIVATE, storedRoom(OWNER_PRIVATE) as unknown as SessionInfo],
  [WEBUI, session(WEBUI, { createdFrom: 'webui' })],
  [OTHER_GROUP, storedRoom(OTHER_GROUP) as unknown as SessionInfo],
  ...[...SAME_DIR, ...CASE_ONLY, ...FORM_ONLY].map(id => [id, session(id, { createdFrom: 'webui' })] as const),
]);

const sessionTable = {
  getSession: (id: string) => SESSIONS.get(id),
  listSessions: () => [...SESSIONS.values()],
};

/** 判据的依赖：会话表（sessions 为 false 时不给，即会话管理不在）、按会话给的历史 */
function deps(opts: { histories?: Record<string, Message[]>; sessions?: boolean } = {}): AttachmentScopeDeps {
  return {
    ...(opts.sessions === false ? {} : { sessions: sessionTable }),
    history: async sessionId => opts.histories?.[sessionId] ?? [],
  };
}

describe('目标的分流', () => {
  const history: Message[] = [
    {
      role: 'user',
      content: '',
      timestamp: 1,
      metadata: { [WellKnownMetadataKeys.Attachments]: [{ kind: 'image', ref: 'workspace:/pics/inbound.png' }] },
    },
    {
      role: 'assistant',
      content: '',
      timestamp: 2,
      metadata: { [WellKnownMetadataKeys.SentRef]: `attachments:/${OTHER_DIR}/sent.0123456789abcdef.png` },
    },
  ];

  it('本会话树的附件目录与本会话历史里记下的会话附件：能取，没有要判的会话', async () => {
    const d = deps({ histories: { [GROUP]: history } });
    for (const target of [
      `attachments:/${GROUP_DIR}/${FILE}`,
      `attachments:/${GROUP_DIR}/README.txt`,
      `attachments:/${sessionDirName(CHILD)}/${FILE}`,
      `attachments:/${OTHER_DIR}/sent.0123456789abcdef.png`,
    ]) {
      expect(await attachmentInScope(target, { sessionId: GROUP }, d), target).toEqual([]);
    }
  });

  it.each([
    ['别的会话目录里的', `attachments:/${OTHER_DIR}/${FILE}`],
    ['带 .. 从本会话的目录绕过去', `attachments:/${GROUP_DIR}/../${OTHER_DIR}/${FILE}`],
  ])('别的会话的附件（%s）：交还反查出的会话', async (_label, target) => {
    expect(await attachmentInScope(target, { sessionId: GROUP }, deps())).toEqual([OTHER_GROUP]);
  });

  it.each([
    ['工作区的文件', 'workspace:/pics/a.png'],
    ['附件根本身（没有会话目录）', `attachments:/${FILE}`],
    ['带 .. 绕出会话目录', `attachments:/${GROUP_DIR}/../${FILE}`],
    ['别的根里同名的目录', `workspace:/${GROUP_DIR}/${FILE}`],
    ['根名写成大写（不是附件根）', `Attachments:/${GROUP_DIR}/${FILE}`],
  ])('不在任何会话附件目录下的（%s）：不能', async (_label, target) => {
    expect(await attachmentInScope(target, { sessionId: GROUP }, deps())).toBeUndefined();
  });

  it.each([
    ['反斜杠分隔（Windows 上按目录分隔解析）', `attachments:/${GROUP_DIR}/..\\..\\users.json`],
    ['不是存储地址', `file:///attachments/${GROUP_DIR}/${FILE}`],
    ['网址', 'https://example.invalid/a.png'],
  ])('%s：不能', async (_label, target) => {
    expect(await attachmentInScope(target, { sessionId: GROUP }, deps())).toBeUndefined();
  });
});

describe('目录名有损', () => {
  it.each([
    ['会话 id 只在 `:` 与 `_` 上有区别', SAME_DIR, sessionDirName(SAME_DIR[0])],
    ['只差大小写（大小写不敏感的卷上同一个目录）', CASE_ONLY, sessionDirName(CASE_ONLY[1])],
    ['目录名里的 s 写成 ſ（大小写不敏感的卷上同一个目录）', CASE_ONLY, 'zz_ſ'],
    ['只差组合、分解写法（这样的卷上同一个目录）', FORM_ONLY, sessionDirName(FORM_ONLY[0])],
  ])('%s：两个会话都算候选，都交还', async (_label, ids, dir) => {
    const found = await attachmentInScope(`attachments:/${dir}/${FILE}`, { sessionId: GROUP }, deps());
    expect([...(found ?? [])].sort()).toEqual([...ids].sort());
  });

  it.each([
    ['只在 `:` 与 `_` 上有区别', SAME_DIR[0], sessionDirName(SAME_DIR[0]), [SAME_DIR[1]]],
    ['只差大小写', CASE_ONLY[0], sessionDirName(CASE_ONLY[0]), [CASE_ONLY[1]]],
    ['只差大小写，写成撞上的那个会话的目录名', CASE_ONLY[0], sessionDirName(CASE_ONLY[1]), [CASE_ONLY[1]]],
    ['只差组合、分解写法', FORM_ONLY[1], sessionDirName(FORM_ONLY[1]), [FORM_ONLY[0]]],
  ])('本会话的目录名与别的会话撞车（%s）：撞上的别的会话也交还，本会话树的不交', async (_label, sessionId, dir, others) => {
    expect(await attachmentInScope(`attachments:/${dir}/${FILE}`, { sessionId }, deps())).toEqual(others);
  });

  it('本会话的目录名换了大小写、没有撞名：按折叠比认出是本会话，能取、没有要判的会话', async () => {
    expect(
      await attachmentInScope(`attachments:/${GROUP_DIR.toUpperCase()}/${FILE}`, { sessionId: GROUP }, deps()),
    ).toEqual([]);
  });

  it('目录名反查不到会话（会话已删）：不能', async () => {
    expect(
      await attachmentInScope(`attachments:/onebot_10000_group_29999/${FILE}`, { sessionId: GROUP }, deps()),
    ).toBeUndefined();
  });

  it('会话管理不在：只认调用所在会话自己的目录，别的会话的附件一律不能，不在会话附件目录下的照样不能', async () => {
    const d = deps({ sessions: false });
    expect(await attachmentInScope(`attachments:/${GROUP_DIR}/${FILE}`, { sessionId: GROUP }, d)).toEqual([]);
    expect(await attachmentInScope(`attachments:/${OTHER_DIR}/${FILE}`, { sessionId: GROUP }, d)).toBeUndefined();
    // 子会话的父会话也取不到：只认它自己
    expect(await attachmentInScope(`attachments:/${GROUP_DIR}/${FILE}`, { sessionId: CHILD }, d)).toBeUndefined();
    expect(await attachmentInScope('workspace:/pics/a.png', { sessionId: GROUP }, d)).toBeUndefined();
  });

  it('接上会话管理的判据（attachmentScopeOf）：交还的每个会话换成会话管理的取用判定（取的一方是调用所在会话）', async () => {
    const [passing, refused] = SAME_DIR;
    const table = new Map([passing, refused, GROUP].map(id => [id, storedRoom(id)]));
    const asked: string[][] = [];
    const sessions = {
      getSession: (id: string) => table.get(id),
      listSessions: () => [...table.values()],
      canAccess: (current: string, target: string) => {
        asked.push([current, target]);
        return target === passing
          ? { ok: true as const, inRange: true, passive: true }
          : { ok: false as const, reason: ACCESS_UNKNOWN };
      },
    };
    const judge = attachmentScopeOf(
      { sessionId: GROUP },
      { sessionManager: { present: true, use: sessions as never }, history: async () => [] },
    );
    const found = await judge(`attachments:/${sessionDirName(passing)}/${FILE}`);
    expect(found).toHaveLength(2);
    expect(found).toEqual(
      expect.arrayContaining([
        { ok: true, inRange: true, passive: true },
        { ok: false, reason: ACCESS_UNKNOWN },
      ]),
    );
    expect(asked.map(([current]) => current)).toEqual([GROUP, GROUP]);
    expect(await judge(`attachments:/${GROUP_DIR}/${FILE}`)).toEqual([]);
    expect(await judge('workspace:/pics/a.png')).toBeUndefined();
  });
});

describe('工具取会话附件（takeAttachments）', () => {
  const inRange: AccessVerdict = { ok: true, inRange: true, passive: true };
  const mine = `attachments:/${GROUP_DIR}/${FILE}`;
  const other = `attachments:/${OTHER_DIR}/${FILE}`;

  /** 在群里取 refs：交回结果（抛错的是错误文字）与交给 approveFor 的判定 */
  async function take(refs: string[], verdict: { ok: true } | { ok: false; reason: string | TextRef } = { ok: true }) {
    const judged: Array<readonly unknown[]> = [];
    const call = {
      sessionId: GROUP,
      approveFor: async (judgments: readonly unknown[]) => {
        judged.push(judgments);
        return verdict;
      },
    };
    const use = { ...sessionTable, canAccess: () => inRange };
    const services = { sessionManager: { present: true, use: use as never }, history: async () => [] };
    const result = await takeAttachments(refs, call, services, i => `第 ${i} 个取不了`).catch(
      (err: Error) => err.message,
    );
    return { result, judged };
  }

  it('几个一起取：交回规整后的地址，要过的取用判定合起来交一次', async () => {
    const { result, judged } = await take([mine, `[图片: 一只猫 | ref:${other}]`, `ref:${other}`]);
    expect(result).toEqual([mine, other, other]);
    expect(judged).toEqual([[inRange, inRange]]);
  });

  it('一个都不取的也交一次空的判定：声明了 touches 的工具不交就没过守卫', async () => {
    expect(await take([])).toEqual({ result: [], judged: [[]] });
  });

  it.each([
    ['不在会话附件目录下的存储地址', 'workspace:/pics/a.png'],
    ['网址', 'https://example.invalid/a.png'],
    ['本机路径', '/pics/a.png'],
    ['data URI', 'data:image/png;base64,AAAA'],
    ['目录名反查不到会话的', `attachments:/onebot_10000_group_29999/${FILE}`],
  ])('有一个取不了（%s）：报是第几个，不交判定', async (_label, ref) => {
    expect(await take([mine, ref])).toEqual({ result: '第 1 个取不了', judged: [] });
  });

  it('判定没过：报它给的原因', async () => {
    for (const reason of ['zz-没批', { i18n: 'zz-test', key: 'refused', source: 'zz-没批' }]) {
      expect((await take([other], { ok: false, reason })).result).toBe('zz-没批');
    }
  });
});

describe('参数里写的引用（attachmentArg）', () => {
  it.each([
    ['历史里带描述的占位符', `[图片: 一只猫 | ref:attachments:/s/${FILE}]`],
    ['历史里没有描述的占位符', `[文件 | ref:attachments:/s/${FILE}]`],
    ['描述里也写着 ref: 的占位符', `[图片: 写着 ref:zz 的截图 | ref:attachments:/s/${FILE}]`],
    ['带前缀 ref:', ` ref:attachments:/s/${FILE} `],
    ['只有地址', ` attachments:/s/${FILE}\n`],
  ])('%s：取出地址', (_label, input) => {
    expect(attachmentArg(input)).toBe(`attachments:/s/${FILE}`);
  });
});

describe('地址规整（attachmentRef）', () => {
  it('网址（协议名不分大小写）原样，存储地址规整（消 `.`、`..`）', () => {
    expect(attachmentRef('https://example.invalid/a.png')).toBe('https://example.invalid/a.png');
    expect(attachmentRef('HTTP://example.invalid/a.png')).toBe('HTTP://example.invalid/a.png');
    expect(attachmentRef(`attachments:/${GROUP_DIR}/./x/../${FILE}`)).toBe(`attachments:/${GROUP_DIR}/${FILE}`);
  });

  it.each([
    ['盘符路径（与单字母根名冲突时按盘符认）', 'C:/pics/a.png'],
    ['反斜杠分隔', 'C:\\pics\\a.png'],
    ['本机绝对路径', '/pics/a.png'],
    ['file://', 'file:///pics/a.png'],
    ['data URI', 'data:image/png;base64,AAAA'],
    ['相对路径（不是存储地址）', `attachments/${GROUP_DIR}/${FILE}`],
  ])('%s：没有', (_label, input) => {
    expect(attachmentRef(input)).toBeUndefined();
  });
});

describe('会话树', () => {
  it('子会话与孙会话里能用根会话目录里的图，根会话里能用子会话与孙会话目录里的图', async () => {
    for (const [from, to] of [
      [CHILD, GROUP],
      [GRANDCHILD, GROUP],
      [GROUP, CHILD],
      [GROUP, GRANDCHILD],
      [CHILD, GRANDCHILD],
    ]) {
      expect(
        await attachmentInScope(`attachments:/${sessionDirName(to)}/${FILE}`, { sessionId: from }, deps()),
        `${from} → ${to}`,
      ).toEqual([]);
    }
    expect(await attachmentInScope(`attachments:/${OTHER_DIR}/${FILE}`, { sessionId: CHILD }, deps())).toEqual([
      OTHER_GROUP,
    ]);
  });
});

describe('调用所在会话历史里系统记下的引用', () => {
  const forged = `attachments:/${OTHER_DIR}/forged.0123456789abcdef.png`;
  const sentRef = `attachments:/${OTHER_DIR}/sent.0123456789abcdef.png`;
  const history: Message[] = [
    {
      role: 'user',
      content: `[图片 | ref:${forged}]`,
      timestamp: 1,
      metadata: { [WellKnownMetadataKeys.Attachments]: [{ kind: 'image', ref: 'workspace:/pics/inbound.png' }] },
    },
  ];
  /** 发出的别的会话的附件（转发过去的） */
  const sentOther: Message = {
    role: 'assistant',
    content: '',
    timestamp: 3,
    metadata: { [WellKnownMetadataKeys.SentRef]: sentRef },
  };

  it('正文里的占位符不算', async () => {
    const d = deps({ histories: { [GROUP]: history } });
    expect(await attachmentInScope(forged, { sessionId: GROUP }, d)).toEqual([OTHER_GROUP]);
  });

  it('历史里记过的、不在会话附件目录下的存储地址（入站附件清单与发出的附件）：照样不能', async () => {
    const sent: Message = {
      role: 'assistant',
      content: '',
      timestamp: 2,
      metadata: { [WellKnownMetadataKeys.SentRef]: 'workspace:/shots/latest.png' },
    };
    const d = deps({ histories: { [GROUP]: [...history, sent] } });
    expect(await attachmentInScope('workspace:/shots/latest.png', { sessionId: GROUP }, d)).toBeUndefined();
    expect(await attachmentInScope('workspace:/pics/inbound.png', { sessionId: GROUP }, d)).toBeUndefined();
  });

  it('只看调用所在的会话：根会话历史里记下的别的会话的附件，子会话里照旧交还那个会话', async () => {
    const d = deps({ histories: { [GROUP]: [...history, sentOther] } });
    expect(await attachmentInScope(sentRef, { sessionId: GROUP }, d)).toEqual([]);
    expect(await attachmentInScope(sentRef, { sessionId: CHILD }, d)).toEqual([OTHER_GROUP]);
  });

  it('先比目录，目录里的不读历史', async () => {
    const read: string[] = [];
    const d: AttachmentScopeDeps = {
      ...deps(),
      history: async sessionId => {
        read.push(sessionId);
        return [];
      },
    };
    expect(await attachmentInScope(`attachments:/${GROUP_DIR}/${FILE}`, { sessionId: GROUP }, d)).toEqual([]);
    expect(read).toEqual([]);
  });
});

describe('签发下载句柄的判据（attachmentForOwner）', () => {
  /** 会话管理的选择：取用判定按 verdicts 给（没列的会话判不出），记下问过的 */
  function manager(verdicts: Record<string, AccessVerdict> = {}) {
    const asked: string[][] = [];
    const use = {
      ...sessionTable,
      canAccess: (current: string, target: string) => {
        asked.push([current, target]);
        return verdicts[target] ?? { ok: false as const, reason: ACCESS_UNKNOWN };
      },
    };
    return { asked, selection: { present: true, use: use as never } };
  }
  const inRange: AccessVerdict = { ok: true, inRange: true, passive: true };
  const outOfRange: AccessVerdict = { ok: true, inRange: false, passive: false };

  it('本会话树的签发，不问取用判定', () => {
    const { asked, selection } = manager();
    for (const dir of [GROUP_DIR, sessionDirName(CHILD), sessionDirName(GRANDCHILD)])
      expect(attachmentForOwner(`attachments:/${dir}/${FILE}`, GROUP, selection), dir).toBe(true);
    expect(attachmentForOwner(`attachments:/${GROUP_DIR}/${FILE}`, GRANDCHILD, selection)).toBe(true);
    expect(asked).toEqual([]);
  });

  it('别的会话的：判得出来历的签发，范围内外一样；判不出的不签', () => {
    const target = `attachments:/${OTHER_DIR}/${FILE}`;
    expect(attachmentForOwner(target, GROUP, manager({ [OTHER_GROUP]: inRange }).selection)).toBe(true);
    expect(attachmentForOwner(target, GROUP, manager({ [OTHER_GROUP]: outOfRange }).selection)).toBe(true);
    const { asked, selection } = manager();
    expect(attachmentForOwner(target, GROUP, selection)).toBe(false);
    expect(asked).toEqual([[GROUP, OTHER_GROUP]]);
  });

  it('目录名撞车：本会话树以外撞上的每个会话都要判得出来历', () => {
    const [passing, refused] = SAME_DIR;
    const target = `attachments:/${sessionDirName(passing)}/${FILE}`;
    expect(attachmentForOwner(target, GROUP, manager({ [passing]: inRange }).selection)).toBe(false);
    expect(attachmentForOwner(target, GROUP, manager({ [passing]: inRange, [refused]: outOfRange }).selection)).toBe(
      true,
    );
    expect(attachmentForOwner(target, passing, manager().selection)).toBe(false);
    expect(attachmentForOwner(target, passing, manager({ [refused]: outOfRange }).selection)).toBe(true);
  });

  it.each([
    ['不是会话附件', 'workspace:/pics/a.png'],
    ['附件根本身', `attachments:/${FILE}`],
    ['目录名反查不到会话', `attachments:/onebot_10000_group_29999/${FILE}`],
    ['网址', 'https://example.invalid/a.png'],
  ])('%s：不签', (_label, target) => {
    expect(attachmentForOwner(target, GROUP, manager({ [OTHER_GROUP]: inRange }).selection)).toBe(false);
  });

  it('会话管理不在：只签调用所在会话自己的目录', () => {
    const absent = { present: false, use: undefined as never };
    expect(attachmentForOwner(`attachments:/${GROUP_DIR}/${FILE}`, GROUP, absent)).toBe(true);
    expect(attachmentForOwner(`attachments:/${GROUP_DIR}/${FILE}`, CHILD, absent)).toBe(false);
    expect(attachmentForOwner(`attachments:/${OTHER_DIR}/${FILE}`, GROUP, absent)).toBe(false);
  });
});

describe('写入：会话附件服务交回的地址判据都接受', () => {
  /** 会话管理（记忆在内存里）提供的会话附件服务，存储是内存替身 */
  async function provider() {
    const app = new App({ logger: silentLogger() });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    const files: MemoryFiles = new Map();
    const host = app.bind({ provide, sessionAttachments });
    host.provide.use(storage, memoryStorage(files));
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(sessionManagerPlugin);
    await pluginsSettled(app);
    return { files, attachments: host.sessionAttachments.use };
  }

  const PNG = Uint8Array.from([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...[0, 0, 0, 13],
    ...'IHDR'.split('').map(c => c.charCodeAt(0)),
    ...[0, 0, 0, 2, 0, 0, 0, 2],
    ...new Array(16).fill(0),
  ]);
  const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

  it.each([GROUP, CHILD, 'zz..odd', 'zz:/\\x'])('写进会话 %s 的附件目录，判据认它是本会话的', async sessionId => {
    const { files, attachments } = await provider();
    const uri = await attachments.write(sessionId, { kind: 'image', bytes: PNG, name: 'a.png' }, { from: 'zz-test' });
    expect(uri).toBe(`${sessionAttachmentsUri(sessionId)}/a.${hashOf(PNG)}.png`);
    expect(files.has(uri)).toBe(true);
    expect(await attachmentInScope(uri, { sessionId }, deps())).toEqual([]);
  });

  /** 绘图插件接上会话附件服务，交回按工具名与会话跑一次、解出结果的函数 */
  async function draw(attachments: SessionAttachmentsService) {
    const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    await drawPlugin.apply({
      tools: fixedRef(
        stubBoundTools({
          onRegister: t => {
            registered[t.definition.function.name] = t;
          },
        }),
      ),
      storage: fixedRef(memoryStorage(new Map([['workspace:/zz-draw-tmp/out.gif', Buffer.from('GIF89a')]])) as never),
      processService: fixedRef({
        makeTempDir: async () => ({ uri: 'workspace:/zz-draw-tmp', path: '/zz-draw-tmp', cleanup: async () => {} }),
        execFile: async () => ({ stdout: '', stderr: '' }),
      } as never),
      attachments: fixedRef(attachments),
      sessionManager: ref(),
      memory: ref(),
      logger: fixedRef(silentLogger()),
      lifecycle: fixedRef({
        signal: new AbortController().signal,
        onDispose: () => () => {},
      } as unknown as LifecycleCap),
      config: fixedRef({}),
    });
    return async (tool: string, sessionId: string) => {
      const out = await registered[tool].handler(
        { source: '<svg viewBox="0 0 2 2" xmlns="http://www.w3.org/2000/svg"/>' },
        toolContext({ sessionId }),
      );
      return JSON.parse(typeof out === 'string' ? out : out.content) as Record<string, unknown>;
    };
  }

  it('绘图：画出的图存成调用所在会话的附件（名字 draw，来历是绘图插件），交回的 ref 就是它', async () => {
    renders.png = PNG;
    const { files, attachments } = await provider();
    const result = await (await draw(attachments))('draw_image', GROUP);
    const uri = `${sessionAttachmentsUri(GROUP)}/draw.${hashOf(PNG)}.png`;
    expect(result.ref).toBe(uri);
    expect(JSON.parse(Buffer.from(files.get(`${uri}.json`) ?? '').toString())).toMatchObject({
      kind: 'image',
      from: '@aalis/plugin-draw',
    });
  });

  it('绘图：动图与两张检查帧都存成附件，检查帧名字是 draw-frame', async () => {
    /** 2×2 的 PNG 头，最后一字节区分两帧的内容 */
    const frame = (tail: number) => Uint8Array.from([...PNG.subarray(0, PNG.length - 1), tail]);
    renders.frames = [frame(1), frame(2)];
    const { files, attachments } = await provider();
    const result = await (await draw(attachments))('draw_animation', GROUP);
    const dir = sessionAttachmentsUri(GROUP);
    expect(result.ref).toBe(`${dir}/draw.${hashOf(Buffer.from('GIF89a'))}.gif`);
    expect(result.check_frames).toEqual(renders.frames.map(f => `${dir}/draw-frame.${hashOf(f)}.png`));
    for (const uri of result.check_frames as string[]) expect(files.has(uri), uri).toBe(true);
    renders.frames = [];
  });

  it('绘图：会话 id 为空时回工具错误，不落盘', async () => {
    renders.png = PNG;
    const { files, attachments } = await provider();
    expect(await (await draw(attachments))('draw_image', '')).toHaveProperty('error');
    expect([...files.keys()].filter(uri => uri.startsWith('attachments:'))).toEqual([]);
  });

  const mediaConfig = {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival: false, delivery: 'auto', maxTokens: 300 },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  const inline = (bytes: Uint8Array) => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;

  it('媒体识别把内联交来的图存成附件（带着原文件名，来历记消息的平台与发来的人），地址写在附件的 ref 上', async () => {
    const calls: unknown[][] = [];
    const landed = `${sessionAttachmentsUri(OWNER_PRIVATE)}/a.${hashOf(PNG)}.png`;
    const attachments = {
      write: async (...args: unknown[]) => {
        calls.push(args);
        return landed;
      },
    } as unknown as SessionAttachmentsService;
    const caps = { ...emptyMediaCaps(silentLogger() as Logger), attachments: fixedRef(attachments) };
    const msg = {
      sessionId: OWNER_PRIVATE,
      platform: 'onebot',
      userId: OWNER_QQ,
      content: '',
      attachments: [{ kind: 'image', name: 'a.png', data: inline(PNG) }],
    } as IncomingMessage;
    await new MediaServiceImpl(caps, mediaConfig).processMessage(msg);
    expect(calls).toEqual([
      [OWNER_PRIVATE, { kind: 'image', bytes: Buffer.from(PNG), name: 'a.png' }, { from: 'onebot', sender: OWNER_QQ }],
    ]);
    expect(msg.attachments?.[0]?.ref).toBe(landed);
  });

  it('媒体识别：会话附件服务不在时内联的图存不下，条目记下落盘失败', async () => {
    const caps = { ...emptyMediaCaps(silentLogger() as Logger), attachments: ref<SessionAttachmentsService>() };
    const msg = {
      sessionId: OWNER_PRIVATE,
      platform: 'onebot',
      content: '',
      attachments: [{ kind: 'image', data: inline(PNG) }],
    } as IncomingMessage;
    const report = await new MediaServiceImpl(caps, mediaConfig).processMessage(msg);
    expect(report.items[0].error).toMatch(/^图片落盘失败/);
    expect(msg.attachments?.[0]?.ref).toBeUndefined();
  });
});
