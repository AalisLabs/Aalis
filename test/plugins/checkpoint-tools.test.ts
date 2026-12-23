import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { foldsCase } from '../../packages/api-reach/src/index.js';
import { ACCESS_UNKNOWN } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type LocalFiles, storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { readEntriesOf } from '../fixtures/memory-entries.js';
import { readPages } from '../fixtures/paging.js';
import { fullCredential } from '../fixtures/reach.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  sessionTmpIn,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 看旧版本（file_versions）与恢复文件（file_restore）：交哪些判定、列出与返回的写法、内容怎么分段。
// 起真的触及、本地存储、会话管理、权限与检查点；工具表是记下登记的替身，处理函数在这个会话的一轮里直接调，取用判定由用例给（记下
// 每次交来的判定）。检查点的上限是 1024 字节。
// ════════════════════════════════════════════════════════════

const { Forwards, SpokenContent } = WellKnownMetadataKeys;
const GROUP = 'onebot:10000:group:20001';
const NO_VERSION = '这个文件没有这一份旧版本：写错了，或已经清理掉。用 file_versions 重新列';
const CHANGED =
  '与最近一次记下的改动之后不一样：有人手改过、被命令改过、在网页上撤销过回滚，或那次改动没有记录（改它的会话已经删了、不留备份）';
const UNSURE = '说不准有没有被手改过：最近一次改动之后的样子没有记下';
const ELSEWHERE = '在别处时（这里读不得那个路径）';
const HIDDEN = '这一份当时在别处，这里读不得那个路径，看不了也恢复不了。对方知道它原来在哪的，path 写那个路径再来';
const UNREAD = '有的旧版本记录读不出，原因在日志里：没列出来的说不准有没有，照实告诉对方。';
const HONEST = '照实告诉对方恢复不了，有 git 的可以看提交过的；要重写一份，先说明是重写的，不是恢复。';
const NEARBY = `nearby 里的有旧版本，看要的是不是其中一个；都不是的，${HONEST}`;
const STILL_USED = '改名或移动之后还在用，用到什么时候说不准';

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

/** 起检查点插件，工具表先不提供；建一个项目会话（主目录 proj），群预置在会话表里 */
async function start(maxFileSize = 1024) {
  const { app, host, memory: kept } = await startReach(dirs, { rooms: { [GROUP]: undefined } });
  apps.push(app);
  const history = new Map<string, Message[]>();
  const said = (id: string) => history.get(id) ?? [];
  const memory = Object.assign(kept, {
    readEntries: (id: string, page: { after?: number; limit: number }) => readEntriesOf(said(id))(id, page),
    getMessagesBySessionRange: async (id: string, from: number, to: number) => {
      expect([from, to]).toEqual([expect.any(Number), expect.any(Number)]);
      return said(id).filter(({ timestamp }) => timestamp! >= from && timestamp! <= to);
    },
  });
  await app.plugins.register(checkpointPlugin, { keepSessions: 0, maxFileSize });
  await pluginsSettled(app);

  const registered = new Map<string, Spec>();
  let selected: string[] = [];
  /** 提供工具表 */
  const provideTools = async () => {
    host.provide.use(tools, {
      register: (tool: Spec) => {
        registered.set(tool.definition.function.name, tool);
        return () => registered.delete(tool.definition.function.name);
      },
      registerGroup: () => () => {},
      selectionOf: () => ({}),
      getSummaries: () => selected.map(name => ({ name })),
    } as never);
    await pluginsSettled(app);
  };

  const sm = host.sessionManager.use;
  const proj = dir(join(dirs.base, 'proj'));
  const session = await projectSession(sm, proj);
  const uses = app.bind({ hooks, storage, sessionSettings, contributions });
  const files: LocalFiles = uses.storage.use.local(fullCredential());

  let clock = 0;
  /** 在会话 id 里跑一轮：先记下这一轮对方说的话 */
  async function turn<T>(id: string, text: string, body: () => Promise<T>): Promise<T> {
    const timestamp = Date.now();
    const input = {
      role: 'user',
      content: `[说话人] ${text}`,
      timestamp,
      metadata: { [SpokenContent]: text },
    } as const;
    history.set(id, [...said(id), { role: 'assistant', content: '同一毫秒的另一条', timestamp }, input]);
    let out!: T;
    const message = { content: text, sessionId: id, platform: 'webui', userId: 'console' };
    await uses.hooks.use.run(
      'agent:turn:before',
      { turnId: `t${++clock}`, sessionId: id, inputs: [{ message, archived: { timestamp } }] } as never,
      async () => {
        out = await body();
      },
    );
    return out;
  }

  const cards: Judgment[][] = [];
  let grant = true;
  let judging: () => unknown = () => {};
  /** 在会话 id 正在跑的一轮里调一次工具，这一轮由 owner 在会话里亲手发来 */
  const inTurn = async (name: string, args: Record<string, unknown>, id = session, resultMaxTokens?: number) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`没有登记 ${name}`);
    const out = (await tool.handler(args, {
      ...ownerTurn(id),
      resultMaxTokens,
      approveFor: async judgments => {
        cards.push([...judgments]);
        await judging();
        const refused = judgments.find(each => !each.ok);
        if (refused) return refused;
        return grant || !asks(judgments).length ? { ok: true } : { ok: false, reason: '没批' };
      },
    })) as string;
    if (resultMaxTokens !== undefined) expect(estimateTextTokens(out)).toBeLessThanOrEqual(resultMaxTokens);
    return JSON.parse(out);
  };
  /** 另开一轮调一次工具 */
  const call = (name: string, args: Record<string, unknown>, id = session, resultMaxTokens?: number) =>
    turn(id, '<占位>', () => inTurn(name, args, id, resultMaxTokens));

  return {
    app,
    host,
    sm,
    memory,
    history,
    registered,
    provideTools,
    proj,
    session,
    files,
    turn,
    cards,
    inTurn,
    call,
    at: (path: string) => join(proj, path),
    /** 不经文件工具写一个文件，连同上级目录 */
    put(path: string, content: string | Buffer) {
      mkdirSync(dirname(join(proj, path)), { recursive: true });
      writeFileSync(join(proj, path), content);
    },
    read: (path: string) => readFileSync(join(proj, path), 'utf-8'),
    versions: (path: string, id?: string) => call('file_versions', { path }, id),
    setSelected: (names: string[]) => {
      selected = names;
    },
    grantNone: () => {
      grant = false;
    },
    /** 交判定的时候先做这一件 */
    whileJudging: (run: () => unknown) => {
      judging = run;
    },
    /** 这个会话也记检查点 */
    cover: (sessionId: string) =>
      uses.sessionSettings.use.update({ sessionId }, { plugin: checkpointPlugin.name, key: 'coverage', value: 'all' }),
    tier: (value: string) =>
      uses.sessionSettings.use.update({ sessionId: session }, { plugin: reachPlugin.name, key: 'tier', value }),
    prompt: () => uses.contributions.use.collect('agent:prompt').find(({ spec }) => spec.id === 'restore-file')?.spec,
  };
}

/** 起好、工具表在场 */
async function ready(maxFileSize?: number) {
  const host = await start(maxFileSize);
  await host.provideTools();
  return host;
}

/** 判定里要 owner 批的话 */
const asks = (judgments: readonly Judgment[]) =>
  judgments.flatMap(each => (each.ok && each.ask !== undefined ? [toSource(each.ask)] : []));

const LABEL = /^\d+\/\d+ \d\d:\d\d$/;

describe('列出旧版本', () => {
  it('写明现在的样子、每一份什么时候在用、多大、换掉它的那一轮说了什么；人手改过的说出来', async () => {
    const { session, files, turn, cards, at, put, versions } = await ready();
    put('旅行 计划.md', '一');
    utimesSync(at('旅行 计划.md'), new Date(2024, 0, 2), new Date(2024, 0, 2, 3, 4));
    await turn(session, '酒店换成\n离车站近的\n', () => files.writeFile(at('旅行 计划.md'), '第二'));
    await turn(session, '长'.repeat(80), () => files.writeFile(at('旅行 计划.md'), '第三份'));
    const row = { version: expect.stringMatching(/^t\d+\/0\.bin$/), from: expect.stringMatching(LABEL) };
    const listed = {
      path: at('旅行 计划.md'),
      now: { size: 9, modified: expect.stringMatching(LABEL) },
      versions: [
        { ...row, to: expect.stringMatching(LABEL), size: 6, asked: `${'长'.repeat(60)}…` },
        { ...row, from: '2024/1/2 03:04', to: expect.stringMatching(LABEL), size: 3, asked: '酒店换成 离车站近的' },
      ],
      matched: 2,
      limit: 20,
      offset: 0,
      returned: 2,
      has_more: false,
      note: 'from 到 to 是这份内容在用的时间，asked 是换掉它、给它改名的那一轮对方说的话。「昨天那版」指昨天最后在用的那一份。',
    };
    expect(await versions('旅行 计划.md')).toEqual(listed);
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
    put('旅行 计划.md', '手改');
    expect((await versions(at('旅行 计划.md'))).now).toEqual({
      size: 6,
      modified: expect.stringMatching(LABEL),
      changed: CHANGED,
    });
  });

  it('改过名的：写旧名给出现在在哪；只改了名的，现在这份内容不当成旧版本', async () => {
    const { session, files, turn, at, put, call, versions } = await ready();
    put('草稿.md', '一');
    await turn(session, '改名', () => files.move(at('草稿.md'), at('定稿.md')));
    for (const path of ['草稿.md', '定稿.md']) {
      const listed = await versions(path);
      expect(listed).toMatchObject({ versions: [], matched: 0 });
      expect(listed).not.toHaveProperty('nearby');
    }
    await turn(session, '润色', () => files.writeFile(at('定稿.md'), '二'));
    const old = await versions('草稿.md');
    expect(old).toMatchObject({ now: '没有这个文件了', movedTo: at('定稿.md'), matched: 1 });
    expect(old.versions).toMatchObject([{ asked: '润色', size: 3, path: at('定稿.md') }]);
    expect(old.note).toMatch(/文件现在在 movedTo，要改它就把 path 写成它；照旧名恢复会另建一份。$/);
    const now = await versions('定稿.md');
    expect([now.movedTo, now.matched]).toEqual([undefined, 1]);
    expect(now.versions).toMatchObject([{ asked: '润色', size: 3 }]);
    expect(now.versions[0]).not.toHaveProperty('path');
    // 旧名上又有了文件的，移到的地方读不得的，不说在那里
    put('草稿.md', '又一份');
    expect(await versions('草稿.md')).toMatchObject({ now: { size: 9 }, note: expect.not.stringContaining('movedTo') });
    expect(await versions('草稿.md')).not.toHaveProperty('movedTo');
    rmSync(at('草稿.md'));
    await turn(session, '挪', () => files.move(at('定稿.md'), at('.env')));
    const hidden = await versions('草稿.md');
    expect(hidden).toMatchObject({ now: '没有这个文件了', matched: 1 });
    expect(hidden).not.toHaveProperty('movedTo');
    // 现在的路径批过，看得到改名之前的
    const [{ version }] = hidden.versions;
    expect(await call('file_versions', { path: '.env', version })).toMatchObject({ content: '1\t一' });
    await turn(session, '挪', () => files.move(at('.env'), at('末稿.md')));
    expect((await versions('草稿.md')).movedTo).toBe(at('末稿.md'));
    // 移到的目录后来打不开了的，照样列，不说在那里
    await turn(session, '挪', () => files.move(at('末稿.md'), at('锁上/末稿.md')));
    expect((await versions('草稿.md')).movedTo).toBe(at('锁上/末稿.md'));
    chmodSync(at('锁上'), 0);
    const locked = await versions('草稿.md');
    chmodSync(at('锁上'), 0o700);
    expect(locked).toMatchObject({ now: '没有这个文件了', matched: 1 });
  });

  it('改名时存下的那一份，内容改名之后还在用：不把改名的时刻写成用到什么时候', async () => {
    const { session, files, turn, at, put, call, versions } = await ready();
    put('草稿.md', '一');
    await turn(session, '改成定稿', () => files.move(at('草稿.md'), at('定稿.md')));
    put('定稿.md', '命令改的');
    const { versions: rows } = await versions('定稿.md');
    const to = STILL_USED;
    expect(rows).toMatchObject([{ from: expect.stringMatching(LABEL), to, asked: '改成定稿', path: at('草稿.md') }]);
    const { version } = rows[0];
    expect(await call('file_versions', { path: '定稿.md', version })).toMatchObject({ to, content: '1\t一' });
    expect(await call('file_restore', { path: '定稿.md', version })).toMatchObject({ restored: { to } });
    // 之后又经文件工具换掉的，写得出用到什么时候
    put('甲', '一');
    await turn(session, '改名', () => files.move(at('甲'), at('乙')));
    await turn(session, '改', () => files.writeFile(at('乙'), '二'));
    expect((await versions('乙')).versions).toMatchObject([{ to: expect.stringMatching(LABEL), asked: '改' }]);
    // 同一轮里换掉、再删掉的，中间换掉的那次没有记录，不写成用到删掉那一刻
    put('丙', '一');
    await turn(session, '不要了', async () => {
      await files.move(at('丙'), at('丁'));
      await files.writeFile(at('丁'), '二');
      await files.delete(at('丁'));
    });
    expect((await versions('丁')).versions).toMatchObject([{ to, asked: '不要了' }]);
  });

  it('改名之后又改过、现在哪都不在了的：写旧名也说改名之后的旧版本去哪里列；没有另外的、读不得的不说', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    const more = '文件改名之后又改过，最后在 movedTo，现在也不在那里了：改名之后的旧版本，把 path 写成 movedTo 来列。';
    for (const remove of [(path: string) => files.delete(path), async (path: string) => rmSync(path)] as const) {
      put('草稿.md', '一');
      await turn(session, '改名', () => files.move(at('草稿.md'), at('定稿.md')));
      await turn(session, '润色', () => files.writeFile(at('定稿.md'), '最后的'));
      await turn(session, '挪开', () => files.move(at('定稿.md'), at('末稿.md')));
      expect((await versions('草稿.md')).note).toMatch(/照旧名恢复会另建一份。$/);
      await turn<unknown>(session, '删', () => remove(at('末稿.md')));
      const old = await versions('草稿.md');
      expect(old).toMatchObject({ now: '没有这个文件了', movedTo: at('末稿.md') });
      expect(old.note).toContain(more);
      expect(old.versions.map(({ size }: { size: number }) => size)).not.toContain(9);
      expect((await versions('末稿.md')).versions[0]).toMatchObject({ size: 9 });
    }
    // 改名之后没改过就删掉的，那一份旧名上就列得出
    put('a', '一');
    await turn(session, '改名', () => files.move(at('a'), at('b')));
    await turn(session, '删', () => files.delete(at('b')));
    // 那里之后又有的不是它
    for (const path of [undefined, 'b']) {
      if (path) put(path, '别的');
      const gone = await versions('a');
      expect(gone.versions).toMatchObject([{ asked: '删', path: at('b') }]);
      expect(gone).not.toHaveProperty('movedTo');
      expect(gone.note).not.toContain('movedTo');
    }
    put('c', '一');
    await turn(session, '改名', () => files.move(at('c'), at('.env')));
    await turn(session, '改', () => files.writeFile(at('.env'), '二'));
    await turn(session, '删', () => files.delete(at('.env')));
    const hidden = await versions('c');
    expect(hidden.versions).toMatchObject([{ path: ELSEWHERE, size: 3 }]);
    expect(JSON.stringify(hidden)).not.toContain('.env');
    expect(hidden).not.toHaveProperty('movedTo');
    // 那里后来换成了指向读得了的链接，也不写出来
    put('读得了的', '一');
    symlinkSync(at('读得了的'), at('.env'));
    expect(JSON.stringify(await versions('c'))).not.toContain('.env');
  });

  it('整个目录改名之后，里面的文件改过、删掉过：写原来的路径列得出它在那里有过的', async () => {
    const { session, files, turn, at, put, read, call, versions } = await ready();
    put('旧项目/方案.md', '一');
    await turn(session, '改方案', () => files.writeFile(at('旧项目/方案.md'), '最后的方案'));
    await turn(session, '改目录名', () => files.move(at('旧项目'), at('新项目')));
    await turn(session, '不要了', () => files.delete(at('新项目/方案.md')));
    const listed = await versions('旧项目/方案.md');
    expect(listed).toMatchObject({
      now: '没有这个文件了',
      versions: [
        { asked: '不要了', size: 15, path: at('新项目/方案.md') },
        { asked: '改方案', size: 3 },
      ],
    });
    await call('file_restore', { path: '旧项目/方案.md', version: listed.versions[0].version });
    expect(read('旧项目/方案.md')).toBe('最后的方案');
  });

  it('改它的那次没有记录的（会话已经删了、不留备份的群里改的），说现在的内容不一样时写明有这一种可能', async () => {
    const { sm, session, files, turn, at, put, versions } = await ready();
    const child = (await sm.createSession({ parentId: session })).id;
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '二'));
    await turn(child, '子代理改', () => files.writeFile(at('a'), '三'));
    expect((await versions('a')).now).not.toHaveProperty('changed');
    await sm.deleteSession(child);
    expect(await versions('a')).toMatchObject({ now: { changed: CHANGED }, matched: 1 });
    await turn(session, '改', () => files.writeFile(at('a'), '四'));
    await turn(GROUP, '群里改', () => files.writeFile(at('a'), '五'));
    expect(await versions('a')).toMatchObject({ now: { changed: CHANGED }, matched: 2 });
  });

  it('没有可比的，写明说不准有没有被手改过：随目录改名之后的，与这一轮还没结束的', async () => {
    const { session, files, turn, at, put, inTurn, versions } = await ready();
    put('旧/a', '一');
    await turn(session, '改', async () => {
      await files.writeFile(at('旧/a'), '二');
      expect((await inTurn('file_versions', { path: '旧/a' })).now).toHaveProperty('changed', UNSURE);
    });
    expect((await versions('旧/a')).now).not.toHaveProperty('changed');
    await turn(session, '改目录名', () => files.move(at('旧'), at('新')));
    put('新/a', '手改的');
    expect((await versions('新/a')).now).toEqual({
      size: 9,
      modified: expect.stringMatching(LABEL),
      changed: UNSURE,
    });
    // 没有记录的不说
    put('新/b', '一');
    expect((await versions('新/b')).now).not.toHaveProperty('changed');
  });

  it('没有备份的写明为什么；一份备份都没有的，写明恢复不了', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    put('大', 'x'.repeat(1025));
    await turn(session, '改小', () => files.writeFile(at('大'), '小'));
    const listed = await versions('大');
    expect(listed.versions).toEqual([
      { to: expect.stringMatching(LABEL), none: expect.stringContaining('之前的内容没有备份：文件过大') },
    ]);
    expect(listed.note).toBe(`这几份都没有备份。${HONEST}`);
    await turn(session, '再改', () => files.writeFile(at('大'), '更小'));
    expect((await versions('大')).note).toMatch(/^from 到 to/);
  });

  it('现在在那里的是目录、链接的写明；链接指到的地方读得了的写出来，叫她列那里', async () => {
    const { session, files, turn, cards, at, put, versions } = await ready();
    put('a', '一');
    put('b', '乙');
    await turn(session, '删', async () => {
      await files.delete(at('a'));
      await files.delete(at('b'));
    });
    mkdirSync(at('a'));
    symlinkSync('a', at('b'));
    expect(await versions('a')).toMatchObject({ now: '现在在那里的是目录', matched: 1 });
    expect(await versions('b')).toMatchObject({
      now: `现在在那里的是链接，指到 ${at('a')}`,
      matched: 1,
      path: at('b'),
    });
    // 链接自己没有旧版本的
    put('d/正文.md', '一');
    await turn(session, '改', () => files.writeFile(at('d/正文.md'), '二'));
    symlinkSync('d/正文.md', at('简称'));
    const linked = await versions('简称');
    expect(linked.now).toBe(`现在在那里的是链接，指到 ${at('d/正文.md')}`);
    expect(linked.note).toContain('要链接指到的那个文件的，path 写 now 里的那个路径；');
    // 读不得的、成环的，只说是链接，不为它出卡
    symlinkSync('.env', at('暗'));
    symlinkSync('环', at('环'));
    cards.length = 0;
    for (const path of ['暗', '环']) {
      const listed = await versions(path);
      expect(listed.now).toBe('现在在那里的是链接');
      expect(listed.note).not.toContain('链接指到');
      expect(JSON.stringify(listed)).not.toContain('.env');
    }
    expect(cards.flatMap(asks)).toEqual([]);
  });

  it('经链接到的目录、相对的写法，都按真实路径找', async () => {
    const { proj, session, files, turn, at, put, versions, call } = await ready();
    put('d/a', '一');
    symlinkSync(join(proj, 'd'), join(proj, 'link'));
    await turn(session, '改', () => files.writeFile(at('d/a'), '二'));
    const listed = await versions('link/a');
    expect(listed).toMatchObject({ path: at('d/a'), matched: 1 });
    const [{ version }] = listed.versions;
    expect(await call('file_versions', { path: 'link/a', version })).toMatchObject({ content: '1\t一' });
    // 上级目录整个没了的，也找得到
    await turn(session, '删', async () => {
      await files.delete(at('d/a'));
      await files.rmdir(at('d'));
    });
    expect(await versions('./link/../d/a')).toMatchObject({ path: at('d/a'), now: '没有这个文件了', matched: 2 });
    symlinkSync(proj, join(proj, 'up'));
    expect(await versions('up/d/a')).toMatchObject({ path: at('d/a'), matched: 2 });
  });

  it('没有旧版本时写明原因与不要冒充恢复，不算出错', async () => {
    const { put, call } = await ready();
    put('data.csv', 'a');
    const empty = { versions: [], matched: 0 };
    expect(await call('file_versions', { path: 'data.csv' })).toMatchObject({
      ...empty,
      now: { size: 1 },
      note:
        '这个文件没有留下旧版本。只有用文件工具改、删、移动之前才留；命令改的、人手改的没有，超出保留数的、随会话删掉的已清理。' +
        HONEST,
    });
    expect(await call('file_versions', { path: join(dirs.base, 'proj/data.csv') }, GROUP)).toMatchObject({
      ...empty,
      note: `这个文件没有留下旧版本：这个会话不记检查点。${HONEST}`,
    });
    expect(await call('file_versions', { path: join(dirs.data, 'tmp/a.txt') })).toMatchObject({
      ...empty,
      now: '没有这个文件',
      note: `这个文件没有留下旧版本：临时目录下的文件不留备份。${HONEST}`,
    });
  });

  it('同一目录下有旧版本的文件只列读得了的，至多十个', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    const names = Array.from({ length: 12 }, (_, i) => `计划${i}.md`);
    for (const name of ['.env', 'sub/别处.md', '预算.md', ...names]) put(name, '一');
    await turn(session, '改', async () => {
      for (const name of ['.env', 'sub/别处.md', '预算.md', '新建的.md']) await files.writeFile(at(name), '二');
    });
    const few = await versions('计画.md');
    expect(few.nearby).toEqual([at('预算.md')]);
    expect(few.note).toContain(NEARBY);
    await turn(session, '改', async () => {
      for (const name of names) await files.writeFile(at(name), '二');
    });
    expect((await versions('计画.md')).nearby).toEqual(names.toReversed().slice(0, 10).map(at));
    // 有旧版本的不列
    expect((await versions('计划0.md')).nearby).toBeUndefined();
  });

  it('列出的几份都没有备份的，也给同一目录下有旧版本的；写的是目录时给它里面的，删掉了的目录一样', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    for (const name of ['旧项目/方案.md', '旧项目/附/表.csv', '旧项目/.env', '别的.md']) put(name, '一');
    await turn(session, '改', async () => {
      for (const name of ['旧项目/附/表.csv', '旧项目/方案.md', '旧项目/.env', '别的.md'])
        await files.writeFile(at(name), '二');
    });
    const inside = ['旧项目/方案.md', '旧项目/附/表.csv'].map(at);
    const there = await versions('旧项目');
    expect(there).toMatchObject({ now: '现在在那里的是目录', nearby: inside });
    expect(there.note).toContain(NEARBY);
    // 有一处现在看不了的照样给
    chmodSync(at('旧项目/附'), 0);
    expect((await versions('旧项目')).nearby).toEqual(inside);
    chmodSync(at('旧项目/附'), 0o755);
    await turn(session, '不要了', () => files.delete(at('旧项目')));
    expect(await versions('旧项目')).toMatchObject({ now: '没有这个文件了', nearby: inside });
    // 这个文件从来没有过，看不出来，当它随目录删了
    const missed = await versions('旧项目/计划.md');
    expect(missed).toMatchObject({ versions: [{ none: expect.stringContaining('整个删掉') }], nearby: [inside[0]] });
    expect(missed.note).toBe(`这几份都没有备份。${NEARBY}`);
    // 里面没有的，只有读不得的，给同一个目录里的
    mkdirSync(at('空目录'));
    expect((await versions('空目录')).nearby).toEqual([at('别的.md')]);
    put('私/.env', '一');
    await turn(session, '改', () => files.writeFile(at('私/.env'), '二'));
    expect((await versions('私')).nearby).toEqual([at('别的.md')]);
  });

  it('附近的给它此刻的路径：随目录改名的、从别处移进来的都在；删掉了的给最后在的。原样写进 path 列得出', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    put('旧/方案.md', '一');
    put('草稿.md', '一');
    await turn(session, '改', async () => {
      await files.writeFile(at('旧/方案.md'), '二');
      await files.writeFile(at('草稿.md'), '二');
    });
    await turn(session, '改目录名', () => files.move(at('旧'), at('新')));
    await turn(session, '收进去', () => files.move(at('草稿.md'), at('新/附/定稿.md')));
    const inside = ['新/附/定稿.md', '新/方案.md'].map(at);
    expect((await versions('新')).nearby).toEqual(inside);
    expect((await versions('新/方桉.md')).nearby).toEqual([at('新/方案.md')]);
    for (const path of inside) expect(await versions(path)).toMatchObject({ path, matched: 1 });
    // 移走之后，原来的地方没有了
    expect(await versions('草搞.md')).not.toHaveProperty('nearby');
    await turn(session, '不要了', () => files.delete(at('新/方案.md')));
    expect((await versions('新')).nearby).toEqual(inside.toReversed());
  });

  it('给的目录、它的上级目录搬走过的，附近的连搬到的地方一起找；原来的地方现在有的也给，搬走过几次的都算', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    for (const name of ['旧/方案.md', '另/计划.md']) {
      put(name, '一');
      await turn(session, '改', () => files.writeFile(at(name), '二'));
    }
    const move = (from: string, to: string) => turn(session, '搬', () => files.move(at(from), at(to)));
    /** 写目录的旧名与里面记错的名字，都给这几个 */
    const given = async (...names: string[]) => {
      for (const path of ['旧', '旧/方桉.md']) expect((await versions(path)).nearby, path).toEqual(names.map(at));
    };
    put('旧/图.md', '图');
    await move('旧', '新');
    await given('新/方案.md');
    // 之后从里面单独移开的，那个目录里的照样找
    await move('新/图.md', '图/图.md');
    expect((await versions('旧/图.md')).nearby).toEqual([at('新/方案.md')]);
    await move('另', '旧');
    await given('旧/计划.md', '新/方案.md');
    await move('旧', '老');
    await move('新', '归档');
    await given('老/计划.md', '归档/方案.md');
    await move('归档', '旧');
    await given('老/计划.md', '旧/方案.md');
  });

  it('只改过名、内容没变过的不算有旧版本：列它照样给附近的，附近的里没有它；改名之后手改过的有', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    for (const name of ['甲.md', '计划.md', 'd/子.md']) put(name, '一');
    await turn(session, '改', () => files.writeFile(at('计划.md'), '二'));
    await turn(session, '改名', async () => {
      await files.move(at('甲.md'), at('计画.md'));
      await files.move(at('d/子.md'), at('d/孙.md'));
    });
    // 目录里面只有这样的，也给同一个目录里的
    for (const path of ['计画.md', 'd', '没有的.md']) {
      const listed = await versions(path);
      expect(listed, path).toMatchObject({ matched: 0, nearby: [at('计划.md')] });
      expect(listed.note, path).toContain(NEARBY);
    }
    put('计画.md', '手改过');
    expect((await versions('没有的.md')).nearby).toEqual([at('计画.md'), at('计划.md')]);
  });

  it('附近一处先前的文件被命令拿走、又移来别的占着：先前那个的旧版本仍算那里的', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    put('计划.md', '先前的');
    put('甲.md', '一');
    await turn(session, '改', () => files.writeFile(at('计划.md'), '先前的二'));
    rmSync(at('计划.md'));
    await turn(session, '改名', () => files.move(at('甲.md'), at('计划.md')));
    expect((await versions('没有的.md')).nearby).toEqual([at('计划.md')]);
    expect(await versions('计划.md')).toMatchObject({ matched: 1, versions: [{ size: 9 }] });
  });

  it('翻页：每页至多二十份，放不进结果上限时少给几份，照 next_offset 接得上', async () => {
    const { session, files, turn, at, put, call } = await ready();
    put('a', '0');
    for (let i = 1; i <= 23; i++) await turn(session, `第 ${i} 次`, () => files.writeFile(at('a'), String(i)));
    const first = await call('file_versions', { path: 'a' });
    expect(first).toMatchObject({ matched: 23, returned: 20, has_more: true, next_offset: 20 });
    const max = 700;
    const all = await readPages<{ asked: string }>(
      async offset => JSON.stringify(await call('file_versions', { path: 'a', offset }, session, max)),
      'versions',
      max,
    );
    expect(all.map(({ asked }) => asked)).toEqual(Array.from({ length: 23 }, (_, i) => `第 ${23 - i} 次`));
    expect((await call('file_versions', { path: 'a' }, session, max)).returned).toBeLessThan(20);
    // 正好二十份的不说还有
    expect((await call('file_versions', { path: 'a', offset: 3 })).has_more).toBe(false);
    // 空的 version、负的 offset 当没写
    expect(await call('file_versions', { path: 'a', version: '', offset: -5 })).toEqual(first);
  });

  it('这一轮自己刚换掉的写这一轮说的话；网页回滚换掉的、记忆里已删的那一轮不写', async () => {
    const { app, session, history, files, turn, at, put, inTurn, versions } = await ready();
    put('a', '一');
    await turn(session, '改成二', async () => {
      await files.writeFile(at('a'), '二');
      expect((await inTurn('file_versions', { path: 'a' })).versions).toMatchObject([{ asked: '改成二' }]);
    });
    await app.bind({ checkpoint }).checkpoint.use.rollback(session, 't1', 'code', fullCredential());
    const { versions: rows } = await versions('a');
    expect(rows).toMatchObject([{ version: 't1/undo/0.bin' }, { version: 't1/0.bin', asked: '改成二' }]);
    expect(rows[0]).not.toHaveProperty('asked');
    history.set(session, []);
    expect((await versions('a')).versions[1]).not.toHaveProperty('asked');
  });

  it('一轮收了几条的，几条都写，合起来截到那么长；这一轮回的话、之后又记下的不写', async () => {
    const { app, session, history, files, at, put, versions } = await ready();
    put('a', '一');
    /** 一轮里收下 texts，写一次文件，回一句，再记一条带这一轮 id 的 */
    const merged = async (turnId: string, texts: string[], content: string) => {
      const from = Date.now();
      const mine = { [WellKnownMetadataKeys.TurnId]: turnId };
      history.set(session, [
        ...texts.map((text, i) => ({ role: 'user' as const, content: text, timestamp: from + i })),
        { role: 'assistant', content: '改好了', timestamp: from + 50, metadata: mine },
        { role: 'user', content: '另外记下的', timestamp: from + 51, metadata: mine },
      ]);
      const inputs = texts.map((text, i) => ({
        message: { content: text, sessionId: session, platform: 'webui', userId: 'console' },
        archived: { timestamp: from + i },
      }));
      await app
        .bind({ hooks })
        .hooks.use.run('agent:turn:before', { turnId, sessionId: session, inputs } as never, async () => {
          await files.writeFile(at('a'), content);
        });
      return (await versions('a')).versions[0].asked;
    };
    expect(await merged('m1', ['在吗', '把标题\n换成二', '谢谢'], '二')).toBe('在吗 把标题 换成二 谢谢');
    const long = '长'.repeat(58);
    expect(await merged('m2', [long, '把标题换成三'], '三')).toBe(`${long} 把…`);
    const full = '长'.repeat(60);
    expect(await merged('m3', [full, '把标题换成四'], '四')).toBe(`${full}…`);
  });

  it('正在收尾的一轮（这一轮的消息还在取），照样写它说了什么', async () => {
    const { session, memory, files, turn, at, put, inTurn } = await ready();
    put('a', '一');
    const { readEntries } = memory;
    let finish!: () => void;
    const reading = new Promise<void>(started => {
      const released = new Promise<void>(resolve => {
        finish = resolve;
      });
      Object.assign(memory, {
        readEntries: async (...args: Parameters<typeof readEntries>) => {
          Object.assign(memory, { readEntries });
          started();
          await released;
          return readEntries(...args);
        },
      });
    });
    const ending = turn(session, '改成二', () => files.writeFile(at('a'), '二'));
    await reading;
    const listed = await turn(session, '看看', () => inTurn('file_versions', { path: 'a' }));
    finish();
    await ending;
    expect(listed.versions).toMatchObject([{ asked: '改成二' }]);
  });

  it('写的是发言人自己写的话：引用、图片与文件的描述、转发都不占那么长，后一条说的看得到', async () => {
    const { app, session, history, files, at, put, versions } = await ready();
    put('a', '一');
    const long = '很长的原话'.repeat(20);
    const picture = `[图片 | ref:data:/attachments/${'x'.repeat(60)}.png]`;
    const forward = '<forward id="7000000000000000001">[合并转发消息]</forward>';
    const said = [
      { content: `[说话人] 看这个\n[引用 张三 的消息: ${long}]`, metadata: { [SpokenContent]: '看这个' } },
      { content: `[说话人] ${picture}\n[图片: ${long}]`, metadata: { [SpokenContent]: picture } },
      { content: long, metadata: { [SpokenContent]: `${forward}照这个`, [Forwards]: [{ id: '7000000000000000001' }] } },
      { content: '<at self id="10000">小羽</at> 把标题换成二' },
    ];
    const from = Date.now();
    history.set(
      session,
      said.map((each, i) => ({ role: 'user', ...each, timestamp: from + i })),
    );
    const inputs = said.map(({ content }, i) => ({
      message: { content, sessionId: session, platform: 'webui', userId: 'console' },
      archived: { timestamp: from + i },
    }));
    await app
      .bind({ hooks })
      .hooks.use.run('agent:turn:before', { turnId: 'm1', sessionId: session, inputs } as never, async () => {
        await files.writeFile(at('a'), '二');
      });
    expect((await versions('a')).versions[0].asked).toBe('看这个 照这个 @小羽 把标题换成二');
  });

  it.each([
    ['会话的记录', ''],
    ['一轮的清单', 't1/manifest.json'],
  ])('有%s读不出时不说没有旧版本、恢复不了，写明有读不出的；读得出了、清掉了的不再说', async (_, broken) => {
    const { sm, proj, session, files, turn, at, put, call, versions } = await ready();
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '二'));
    const { version } = (await versions('a')).versions[0];
    const kept = join(dirs.data, 'state/checkpoints', readdirSync(join(dirs.data, 'state/checkpoints'))[0]);
    /** 读不出的时候做 run；它把那里删掉了的不用改回来 */
    const unread = async (run: () => Promise<void>) => {
      const { mode } = statSync(join(kept, broken));
      chmodSync(join(kept, broken), 0);
      await run().finally(() => existsSync(join(kept, broken)) && chmodSync(join(kept, broken), mode));
    };
    await unread(async () => {
      expect(await versions('a')).toMatchObject({ matched: 0, note: UNREAD });
      for (const tool of ['file_versions', 'file_restore'])
        expect(await call(tool, { path: 'a', version }), tool).toEqual({ error: UNREAD });
    });
    const { note } = await versions('a');
    expect(note).not.toContain(UNREAD);
    await turn(session, '改', () => files.writeFile(at('b'), '一'));
    await turn(session, '改', () => files.writeFile(at('b'), '二'));
    await unread(async () => {
      const listed = await versions('b');
      // 会话的目录整个读不出的，连同删也删不掉
      if (!broken) return;
      // 列得出的照列，另写明可能不全；与版本号无关的错照原样
      expect(listed.note).toBe(note + UNREAD);
      const { version: other } = listed.versions[0];
      expect(await call('file_versions', { path: 'b', version: other, startLine: 9 })).toEqual({
        error: '这一份只有 1 行',
      });
      await sm.deleteSession(session);
    });
    await sm.deleteSession(session);
    expect((await versions(at('a'), await projectSession(sm, proj))).note).toMatch(/^这个文件没有留下旧版本/);
  });

  it('现在的内容读不出时照样列，不说改没改过', async () => {
    const { session, files, turn, at, put, versions } = await ready();
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '二'));
    chmodSync(at('a'), 0o200);
    const listed = await versions('a');
    expect([listed.matched, listed.now]).toEqual([1, { size: 3, modified: expect.stringMatching(LABEL) }]);
  });

  it('给的路径读不了的，不列', async () => {
    const { session, files, turn, cards, at, put, versions, grantNone, tier } = await ready();
    put('.env', '一');
    await turn(session, '改', () => files.writeFile(at('.env'), '二'));
    grantNone();
    expect(await versions('.env')).toEqual({ error: '没批' });
    expect(asks(cards[0])).toEqual([expect.stringContaining(at('.env'))]);
    await tier('off');
    expect((await versions('.env')).error).toMatch(/没有本地效果/);
  });
});

describe('别的会话留下的', () => {
  it('同一工作区与子会话留下的，看内容与恢复都不出卡', async () => {
    const { sm, proj, session, files, turn, cards, at, put, read, call, versions } = await ready();
    const sibling = await projectSession(sm, proj);
    const child = (await sm.createSession({ parentId: session })).id;
    put('a', '一');
    await turn(sibling, '兄弟会话改的', () => files.writeFile(at('a'), '二'));
    await turn(child, '子代理改的', () => files.writeFile(at('a'), '三'));
    const { versions: rows } = await versions('a');
    expect(rows).toMatchObject([
      { asked: '子代理改的', session: child },
      { asked: '兄弟会话改的', session: sibling },
    ]);
    for (const { version } of rows) {
      expect(await call('file_versions', { path: 'a', version })).toHaveProperty('content');
      expect(await call('file_restore', { path: 'a', version })).toHaveProperty('restored');
    }
    expect(read('a')).toBe('一');
    expect(cards.flat().every(each => each.ok && each.inRange && each.ask === undefined)).toBe(true);
  });

  it('在这个会话能读到的范围里的群留下的，写会话 id 与说了什么；反过来群里看网页留下的不写', async () => {
    const { session, cover, files, turn, at, put, versions } = await ready();
    await cover(GROUP);
    put('a', '一');
    await turn(GROUP, '群里说的', () => files.writeFile(at('a'), '二'));
    await turn(session, '网页说的', () => files.writeFile(at('a'), '三'));
    const outside = '别的会话（看内容、恢复要 owner 批）';
    expect((await versions('a')).versions).toMatchObject([
      { asked: '网页说的' },
      { asked: '群里说的', session: GROUP },
    ]);
    const { versions: seen } = await versions(at('a'), GROUP);
    expect(seen.map(({ session, asked }: Record<string, string>) => [session, asked])).toEqual([
      [outside, undefined],
      [undefined, '群里说的'],
    ]);
  });

  it('范围外的列得出、不写说了什么，看内容与恢复出一张卡，卡上写明是哪个时候的旧版本；不批就不给、不动', async () => {
    const { sm, session, files, turn, cards, at, put, read, call, versions, grantNone } = await ready();
    const other = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    put('a', '一');
    utimesSync(at('a'), new Date(2024, 0, 2), new Date(2024, 0, 2));
    await turn(other, '不能念出来的话', () => files.writeFile(at('a'), '二'));
    const listed = await versions('a');
    const [{ version, to }] = listed.versions;
    expect(listed.versions).toMatchObject([{ session: '别的会话（看内容、恢复要 owner 批）' }]);
    expect(JSON.stringify(listed)).not.toContain('不能念出来的话');
    expect(cards.splice(0)).toEqual([[{ ok: true, inRange: true }]]);

    expect(await call('file_versions', { path: 'a', version })).toMatchObject({ content: '1\t一' });
    expect(await call('file_restore', { path: 'a', version })).toHaveProperty('restored');
    const ask = { ok: true, inRange: false, passive: expect.any(Boolean), ask: `用别的会话在 ${to} 留下的旧版本` };
    const own = { ok: true, inRange: true };
    expect(cards.splice(0)).toEqual([
      [ask, own],
      [ask, own, own],
    ]);
    grantNone();
    await turn(session, '改', () => files.writeFile(at('a'), '三'));
    expect(await call('file_versions', { path: 'a', version })).toEqual({ error: '没批' });
    expect(await call('file_restore', { path: 'a', version })).toEqual({ error: '没批' });
    expect(read('a')).toBe('三');
  });

  it('群里列群文件夹里的文件：它在群读不得的地方时的路径不写出来，不出卡', async () => {
    const { sm, host, session, files, turn, cards, at, put, versions } = await ready();
    const home = dir(host.reach.use.homeOf(sm.placeOf(GROUP)!)!);
    put('私人/欠款/清单.md', '原来的');
    await turn(session, '改', () => files.writeFile(at('私人/欠款/清单.md'), '改过的'));
    await turn(session, '挪给群里', () => files.move(at('私人/欠款/清单.md'), join(home, '清单.md')));
    const listed = await versions(join(home, '清单.md'), GROUP);
    expect(listed.versions).toMatchObject([{ size: 9, path: ELSEWHERE }]);
    expect(JSON.stringify(listed)).not.toContain('欠款');
    expect(cards.flatMap(asks)).toEqual([]);
  });

  it('来历判不出的，看内容与恢复都拒', async () => {
    const { sm, cover, files, turn, at, put, read, call, versions } = await ready();
    // 按 id 兜底建档的空记录判不出来历；判不出受众的缺省不记，设成记
    await sm.ensureSession('zz:orphan');
    await cover('zz:orphan');
    put('a', '一');
    await turn('zz:orphan', '不能念出来的话', () => files.writeFile(at('a'), '二'));
    const { versions: rows } = await versions('a');
    expect(rows).toMatchObject([{ session: '别的会话（判不出来历，看不了内容也恢复不了）' }]);
    expect(rows[0]).not.toHaveProperty('asked');
    const refused = { error: expect.stringContaining(toSource(ACCESS_UNKNOWN)) };
    expect(await call('file_versions', { path: 'a', version: rows[0].version })).toEqual(refused);
    expect(await call('file_restore', { path: 'a', version: rows[0].version })).toEqual(refused);
    expect(read('a')).toBe('二');
  });

  it('旧版本当时在读不得的路径上、后来改了名的：写新名看不了也恢复不了，不出卡、不说是哪个路径；写那个路径的要批', async () => {
    const { session, files, turn, cards, at, put, read, call, versions, grantNone } = await ready();
    put('.env', '密钥');
    await turn(session, '改', () => files.writeFile(at('.env'), '空'));
    await turn(session, '改名', () => files.move(at('.env'), at('说明.txt')));
    const { versions: rows } = await versions('说明.txt');
    expect(rows).toMatchObject([{ path: ELSEWHERE, size: 6 }]);
    cards.length = 0;
    const { version } = rows[0];
    for (const tool of ['file_versions', 'file_restore'])
      expect(await call(tool, { path: '说明.txt', version }), tool).toEqual({ error: HIDDEN });
    // 那个路径现在是链接的，照样按它本身判
    put('别的.txt', '');
    symlinkSync(at('别的.txt'), at('.env'));
    expect(await call('file_versions', { path: '说明.txt', version })).toEqual({ error: HIDDEN });
    rmSync(at('.env'));
    // 现在的路径也要批的，批过才看得出它当时在别处
    const other = '子目录/.env';
    await turn(session, '挪', () => files.move(at('说明.txt'), at(other)));
    expect(cards).toEqual([]);
    for (const tool of ['file_versions', 'file_restore'])
      expect(await call(tool, { path: other, version }), tool).toEqual({ error: HIDDEN });
    expect(read(other)).toBe('空');
    expect(cards.splice(0).flatMap(asks).join()).not.toContain(at('.env'));
    // 只差大小写的是同一个路径
    const written = foldsCase(process.platform) ? '.ENV' : '.env';
    expect(await call('file_versions', { path: written, version })).toMatchObject({ content: '1\t密钥' });
    grantNone();
    cards.length = 0;
    for (const tool of ['file_versions', 'file_restore'])
      expect(await call(tool, { path: '.env', version }), tool).toEqual({ error: '没批' });
    expect(cards.map(asks)).toMatchObject([
      [expect.stringContaining(`读 ${at('.env')}`)],
      [expect.stringContaining(`读 ${at('.env')}`), expect.stringContaining(`写 ${at('.env')}`)],
    ]);
  });

  it('旧版本当时在会话的临时区里的：别的会话里不叫她写那个路径，写明要到哪个会话里恢复；范围外的、判不出来历的不写是哪个', async () => {
    const { sm, proj, session, cover, files, turn, cards, at, read, call, versions } = await ready();
    const outside = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await sm.ensureSession('zz:orphan');
    await cover('zz:orphan');
    /** 会话 id 把会话 from 临时区里的一份挪到 path，再改过 */
    const takeOut = (id: string, path: string, from = id) =>
      turn(id, '整理进项目', async () => {
        const draft = join(dir(sessionTmpIn(dirs.data, from)), '草稿.csv');
        writeFileSync(draft, '原始');
        await files.move(draft, at(path));
        await files.writeFile(at(path), '改过');
      });
    const errorOf = (whose: string) => `这一份当时在${whose}的临时区里，这里看不了也恢复不了，要到那个会话里恢复`;
    for (const [path, id, whose] of [
      ['表.csv', session, `会话 ${session} `],
      ['单.csv', outside, '别的会话'],
      ['册.csv', 'zz:orphan', '别的会话'],
    ]) {
      await takeOut(id, path);
      const other = await projectSession(sm, proj);
      const [{ version }] = (await versions(at(path), other)).versions;
      cards.length = 0;
      for (const tool of ['file_versions', 'file_restore'])
        expect(await call(tool, { path: at(path), version }, other), tool).toEqual({ error: errorOf(whose) });
      expect(cards).toEqual([]);
      expect(read(path)).toBe('改过');
    }
    const [{ version }] = (await versions('表.csv')).versions;
    expect(await call('file_restore', { path: '表.csv', version })).toHaveProperty('restored');
    expect(read('表.csv')).toBe('原始');
    // 从另一个会话的临时区里挪出来的，不把挪它的这个会话写成临时区的主人
    await takeOut(session, '簿.csv', outside);
    const [taken] = (await versions('簿.csv')).versions;
    for (const id of [session, await projectSession(sm, proj)])
      expect(await call('file_restore', { path: at('簿.csv'), version: taken.version }, id)).toEqual({
        error: errorOf('别的会话'),
      });
  });

  it('等批的时候换了档、给的路径读不得了的，照实说，不列也不给内容', async () => {
    const { session, files, turn, call, versions, tier, whileJudging } = await ready();
    const outside = join(dir(join(dirs.base, 'outside')), 'a');
    writeFileSync(outside, '一');
    await turn(session, '改', () => files.writeFile(outside, '二'));
    const [{ version }] = (await versions(outside)).versions;
    whileJudging(() => tier('isolated'));
    for (const args of [{ path: outside }, { path: outside, version }]) {
      await tier('full');
      expect(await call('file_versions', args)).toEqual({ error: `${outside} 刚变成读不得的了` });
    }
  });

  for (const onBoundary of ['ask', 'deny'])
    it(`群里拿版本号来看、来恢复：它在群读不得的地方时的路径不进报错，也不进审批（要人批时 ${onBoundary}）`, async () => {
      const { app, sm, host, session, cover, files, turn, cards, at, put, call, versions } = await ready();
      await cover(GROUP);
      const { sessionSettings: settings } = app.bind({ sessionSettings });
      await settings.use.update(
        { sessionId: GROUP },
        { plugin: reachPlugin.name, key: 'onBoundary', value: onBoundary },
      );
      const home = dir(host.reach.use.homeOf(sm.placeOf(GROUP)!)!);
      put('私人/欠款/清单.md', '原来的');
      await turn(session, '改', () => files.writeFile(at('私人/欠款/清单.md'), '改过的'));
      await turn(session, '挪给群里', () => files.move(at('私人/欠款/清单.md'), join(home, '清单.md')));
      const [{ version }] = (await versions(join(home, '清单.md'), GROUP)).versions;
      cards.length = 0;
      for (const tool of ['file_versions', 'file_restore']) {
        expect(await call(tool, { path: join(home, '清单.md'), version }, GROUP), tool).toEqual({ error: HIDDEN });
        // 拿一个自己写的、读不得的路径来套，说的只有这个路径
        const { error } = await call(tool, { path: at('随便.md'), version }, GROUP);
        expect(error, tool).toMatch(onBoundary === 'deny' ? /随便\.md/ : NO_VERSION);
        expect(error, tool).not.toContain('欠款');
      }
      expect(cards.flatMap(asks).join()).not.toContain('欠款');
    });
});

describe('看一份的内容', () => {
  /** 按给的上限一段一段看完，交回拼起来的内容与各段 */
  async function readAll(host: Awaited<ReturnType<typeof ready>>, version: string, max: number) {
    const parts: Array<{ content: string; startLine: number; endLine: number; totalLines: number; next?: string }> = [];
    for (let startLine = 1; ; ) {
      const part = await host.call('file_versions', { path: 'a', version, startLine }, host.session, max);
      parts.push(part);
      const more = /startLine 写 (\d+) 接着看/.exec(part.next ?? '');
      if (!more) return parts;
      expect(Number(more[1])).toBeGreaterThan(startLine);
      startLine = Number(more[1]);
    }
  }

  it('内容按上限取整行，写明从哪一行接着看，接着看拼起来与原文一致', async () => {
    const host = await ready();
    const lines = Array.from({ length: 40 }, (_, i) => `${i + 1} "引号" \\ 行`);
    host.put('a', `${lines.join('\r\n')}\r\n`);
    await host.turn(host.session, '改', () => host.files.writeFile(host.at('a'), '短'));
    const [{ version, from, to, size }] = (await host.versions('a')).versions;
    const parts = await readAll(host, version, 250);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts[0]).toMatchObject({ path: host.at('a'), version, from, to, size, startLine: 1, totalLines: 40 });
    expect(parts.slice(1).map(({ startLine }) => startLine)).toEqual(
      parts.slice(0, -1).map(({ endLine }) => endLine + 1),
    );
    expect(parts.map(({ content }) => content).join('\n')).toBe(lines.map((line, i) => `${i + 1}\t${line}`).join('\n'));
    // 没给上限的一次给完；只要一段的给到那里，不说没给完
    const whole = await host.call('file_versions', { path: 'a', version });
    expect([whole.endLine, whole.next]).toEqual([40, undefined]);
    const some = await host.call('file_versions', { path: 'a', version, startLine: 3, endLine: 4 });
    expect(some).toMatchObject({ content: `3\t${lines[2]}\n4\t${lines[3]}`, startLine: 3, endLine: 4 });
    expect(some.next).toBeUndefined();
    expect(await host.call('file_versions', { path: 'a', version, startLine: 41 })).toEqual({
      error: '这一份只有 40 行',
    });
    expect(await host.call('file_versions', { path: 'a', version, startLine: 40 })).toHaveProperty('endLine', 40);
    // 写得不合用的行号照最近的算
    expect(await host.call('file_versions', { path: 'a', version, startLine: 0, endLine: 1 })).toMatchObject({
      content: `1\t${lines[0]}`,
      startLine: 1,
    });
    expect(await host.call('file_versions', { path: 'a', version, startLine: 3, endLine: 1 })).toMatchObject({
      content: `3\t${lines[2]}`,
      endLine: 3,
    });
  });

  it('一段只放得下一行的照样给整行；调用方没给上限的，一次至多给两万 token', async () => {
    const host = await ready(1024 * 1024);
    const lines = [500, 500, 40_000].map((length, i) => 'xy长'[i].repeat(length));
    host.put('a', lines.join('\n'));
    await host.turn(host.session, '改', () => host.files.writeFile(host.at('a'), '短'));
    const [{ version }] = (await host.versions('a')).versions;
    const parts = await readAll(host, version, 300);
    expect(parts.slice(0, 2)).toMatchObject([
      { content: `1\t${lines[0]}`, next: '没给完，startLine 写 2 接着看' },
      { content: `2\t${lines[1]}`, next: '没给完，startLine 写 3 接着看' },
    ]);
    const last = await host.call('file_versions', { path: 'a', version, startLine: 3 });
    const tokens = estimateTextTokens(JSON.stringify(last));
    expect(tokens).toBeGreaterThan(19_900);
    expect(tokens).toBeLessThanOrEqual(20_000);
  });

  it('一行就放不下的给开头并写明', async () => {
    const host = await ready();
    host.put('a', `${'长'.repeat(300)}\n尾`);
    await host.turn(host.session, '改', () => host.files.writeFile(host.at('a'), '短'));
    const [{ version }] = (await host.versions('a')).versions;
    const part = await host.call('file_versions', { path: 'a', version }, host.session, 300);
    expect(part.content).toMatch(/^1\t长+$/);
    expect(part).toMatchObject({ startLine: 1, endLine: 1, totalLines: 2 });
    const given = part.content.length - 2;
    expect(given).toBeGreaterThan(50);
    expect(part.next).toBe(`第 1 行太长，只给了开头 ${given} 个字；后面的 startLine 写 2 接着看`);
    expect((await readAll(host, version, 300)).at(-1)?.content).toBe('2\t尾');
  });

  it('太长的一行是最后一行时不说后面还有；不把一个字拆开，写的字数就是给的', async () => {
    const host = await ready();
    host.put('a', '𠀀'.repeat(200));
    host.put('b', 'x'.repeat(900));
    await host.turn(host.session, '改', async () => {
      for (const name of ['a', 'b']) await host.files.writeFile(host.at(name), '短');
    });
    const [{ version }] = (await host.versions('a')).versions;
    for (const max of [150, 151, 152, 153]) {
      const part = await host.call('file_versions', { path: 'a', version }, host.session, max);
      const given = part.content.slice(2);
      expect(given).toBe('𠀀'.repeat(given.length / 2));
      expect(part.next).toBe(`第 1 行太长，只给了开头 ${given.length} 个字`);
    }
    // 一个 token 不止一个字的，按放得下的给
    const [{ version: ascii }] = (await host.versions('b')).versions;
    const part = await host.call('file_versions', { path: 'b', version: ascii }, host.session, 250);
    expect(part.content.length).toBeGreaterThan(300);
  });

  it('空文件照样给；二进制不给内容，写明能整份恢复', async () => {
    const { session, files, turn, at, put, call, versions } = await ready();
    const binary = Buffer.from([0x89, 0x50, 0xff, 0x4e]);
    put('空', '');
    put('图.png', binary);
    put('nul', 'a\0b');
    await turn(session, '改', async () => {
      for (const name of ['空', '图.png', 'nul']) await files.writeFile(at(name), '换掉');
    });
    const seen = async (path: string) => {
      const [{ version }] = (await versions(path)).versions;
      return { version, seen: await call('file_versions', { path, version }) };
    };
    expect((await seen('空')).seen).toMatchObject({ content: '', totalLines: 0 });
    expect((await seen('nul')).seen).not.toHaveProperty('content');
    const { version, seen: image } = await seen('图.png');
    expect(image).toEqual({
      path: at('图.png'),
      version,
      size: 4,
      note: '不是文本，看不了内容；能用 file_restore 整份恢复',
    });
    expect(await call('file_restore', { path: '图.png', version })).toHaveProperty('restored');
    expect(readFileSync(at('图.png'))).toEqual(binary);
  });
});

describe('恢复', () => {
  it('回执写明恢复成哪一份、恢复前的存成了哪一份；照 before 恢复就拿得回来；手改过的说出来', async () => {
    const { session, files, turn, cards, at, put, read, call, versions } = await ready();
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '第二'));
    const [{ version, from, to, size }] = (await versions('a')).versions;
    put('a', '手改过');
    cards.splice(0);
    const done = await call('file_restore', { path: 'a', version });
    expect(done).toEqual({
      path: at('a'),
      restored: { version, from, to, size },
      before: { version: expect.stringMatching(/^t\d+\/0\.bin$/), size: 9 },
      changed: `恢复前的内容${CHANGED}。那些改动也一起退掉了，告诉对方：它们在 before 那一份里，要就拿得回来`,
      message: '已恢复。恢复前的内容存成了 before 这一份，要它就再恢复它。',
    });
    // 旧版本的来历、读现在的、写，在一张卡上
    const own = { ok: true, inRange: true };
    expect(cards).toEqual([[{ ...own, passive: true }, own, own]]);
    expect(read('a')).toBe('一');
    const back = await call('file_restore', { path: 'a', version: done.before.version });
    expect(back).not.toHaveProperty('changed');
    expect(read('a')).toBe('手改过');
    expect(await call('file_restore', { path: 'a', version: done.before.version })).toEqual({
      path: at('a'),
      message: '现在就是这一份，没有改动',
    });
  });

  it('删掉的建回来，连同权限位与上级目录，没有 before', async () => {
    const { session, files, turn, at, put, read, call, versions } = await ready();
    put('d/a', '一');
    await turn(session, '改权限', () => files.writeFile(at('d/a'), '二', { mode: 0o755 }));
    await turn(session, '删', async () => {
      await files.delete(at('d/a'));
      await files.rmdir(at('d'));
    });
    const listed = await versions('d/a');
    expect(listed.now).toBe('没有这个文件了');
    const [{ version, from, to, size }] = listed.versions;
    expect(await call('file_restore', { path: 'd/a', version })).toEqual({
      path: at('d/a'),
      restored: { version, from, to, size },
      message: '已建回来。恢复前没有这个文件',
    });
    expect([read('d/a'), statSync(at('d/a')).mode & 0o777]).toEqual(['二', 0o755]);
  });

  it('手动删掉的建回来，回执不说恢复前的内容改过', async () => {
    const { session, files, turn, at, put, call, versions } = await ready();
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '二'));
    rmSync(at('a'));
    const [{ version }] = (await versions('a')).versions;
    const done = await call('file_restore', { path: 'a', version });
    expect(done.message).toBe('已建回来。恢复前没有这个文件');
    expect(done).not.toHaveProperty('changed');
  });

  for (const [how, close] of [
    ['停用', (app: App) => app.plugins.unload(checkpointPlugin.name)],
    ['改配置重载', (app: App) => app.plugins.reload(checkpointPlugin.name, { config: { maxFileSize: 2048 } })],
  ] as const)
    it(`恢复途中检查点${how}：现在的内容没有谁来存，不写，回执照实说`, async () => {
      const { app, session, files, turn, at, put, read, inTurn, versions, whileJudging } = await ready();
      put('d/a', '一');
      await turn(session, '改', () => files.writeFile(at('d/a'), '二'));
      const [{ version }] = (await versions('d/a')).versions;
      put('d/a', '手改过、还没有备份');
      whileJudging(() => close(app));
      const done = await turn(session, '恢复', () => inTurn('file_restore', { path: 'd/a', version }));
      expect(done.error).toMatch(/^没有恢复，文件没动：/);
      expect(read('d/a')).toBe('手改过、还没有备份');
    });

  it('版本写错、是别的文件的、清理掉了的，都明确说没有，文件不动', async () => {
    const { session, files, turn, cards, at, put, read, call, versions } = await ready();
    put('a', '一');
    put('b', '乙');
    await turn(session, '改', async () => {
      await files.writeFile(at('a'), '二');
      await files.writeFile(at('b'), '乙二');
    });
    const [{ version }] = (await versions('a')).versions;
    const [{ version: others }] = (await versions('b')).versions;
    for (const wrong of [others, `${version} `, 't1/../t1/0.bin', '../../x', ''])
      for (const tool of ['file_versions', 'file_restore'])
        if (wrong || tool === 'file_restore')
          expect(await call(tool, { path: 'a', version: wrong }), `${tool} ${wrong}`).toEqual({ error: NO_VERSION });
    expect(cards.flatMap(asks)).toEqual([]);
    expect(read('a')).toBe('二');
  });

  it('版本号是别的文件的，看得出就当场回、不出卡', async () => {
    const { sm, files, turn, cards, at, put, read, call, versions } = await ready();
    const other = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    put('a', '一');
    put('b', '乙');
    await turn(other, '改', async () => {
      await files.writeFile(at('a'), '二');
      await files.writeFile(at('b'), '乙二');
    });
    const [{ version }] = (await versions('b')).versions;
    cards.length = 0;
    for (const tool of ['file_versions', 'file_restore'])
      expect(await call(tool, { path: 'a', version })).toEqual({ error: NO_VERSION });
    expect(cards).toEqual([]);
    expect(read('a')).toBe('二');
  });

  it('不记检查点的会话里不恢复，写明去哪里说；临时目录下的、现在的内容太大的也不恢复。都不动文件', async () => {
    const { session, files, turn, cards, at, put, read, call, versions } = await ready();
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '二'));
    const [{ version }] = (await versions('a')).versions;
    cards.splice(0);
    expect(await call('file_restore', { path: at('a'), version }, GROUP)).toEqual({
      error:
        '没有恢复，文件没动：这个会话不记检查点，恢复前的内容存不下。让 owner 在设置里把这个会话的「记检查点的会话」设成「记」，或到记检查点的会话里说',
    });
    expect(await call('file_restore', { path: join(dirs.data, 'tmp/a'), version })).toEqual({
      error: '没有恢复，文件没动：临时目录下的文件不留备份',
    });
    // 做不成的不出卡
    expect(cards).toEqual([]);
    expect(read('a')).toBe('二');
    put('a', 'x'.repeat(2048));
    expect(await call('file_restore', { path: 'a', version })).toEqual({
      error:
        '没有恢复，文件没动：现在的内容太大（2 KB，上限 1 KB），存不下。要恢复，先用 file_move 把现在这份挪开，再恢复',
    });
    expect(read('a')).toBe('x'.repeat(2048));
  });

  it('现在是链接的恢复不了：按链接本身判，不为它指到的范围外的地方出卡', async () => {
    const { session, files, turn, cards, at, put, call, versions } = await ready();
    const outside = join(dir(join(dirs.base, 'outside')), '清单.md');
    writeFileSync(outside, '外面的');
    put('清单.md', '一');
    await turn(session, '改', () => files.writeFile(at('清单.md'), '二'));
    rmSync(at('清单.md'));
    symlinkSync(outside, at('清单.md'));
    const [{ version }] = (await versions('清单.md')).versions;
    cards.length = 0;
    expect(await call('file_restore', { path: '清单.md', version })).toEqual({ error: '不允许写入符号链接' });
    expect(asks(cards.flat())).toEqual([]);
    expect(readFileSync(outside, 'utf-8')).toBe('外面的');
  });

  it('写到范围外要批，不批不动；批了的照写。照文件工具的判定', async () => {
    const { session, files, turn, cards, call, versions, tier, grantNone } = await ready();
    const outside = join(dir(join(dirs.base, 'outside')), 'a');
    writeFileSync(outside, '一');
    await turn(session, '改', () => files.writeFile(outside, '二'));
    await tier('workspace');
    const [{ version }] = (await versions(outside)).versions;
    cards.splice(0);
    expect(await call('file_restore', { path: outside, version })).toHaveProperty('restored');
    expect(asks(cards[0])).toEqual([`写 ${outside}：超出了可写范围`]);
    expect(readFileSync(outside, 'utf-8')).toBe('一');
    grantNone();
    const [{ version: second }] = (await versions(outside)).versions;
    expect(await call('file_restore', { path: outside, version: second })).toEqual({ error: '没批' });
    expect(readFileSync(outside, 'utf-8')).toBe('一');
  });
});

describe('隔离档', () => {
  it('改了名搬到范围外的：列出、恢复都要批，现在的路径的读与写在一张卡上，批了就做得成', async () => {
    const { session, files, turn, cards, at, put, call, versions, tier } = await ready();
    const outside = join(dir(join(dirs.base, 'outside')), 'a');
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '二'));
    await turn(session, '搬', () => files.move(at('a'), outside));
    await tier('isolated');
    const { versions: rows } = await versions(outside);
    expect(rows).toMatchObject([{ path: at('a') }]);
    expect(asks(cards.splice(0).flat())).toEqual([expect.stringContaining(`读 ${outside}`)]);
    expect(await call('file_restore', { path: outside, version: rows[0].version })).toHaveProperty('restored');
    expect(cards.map(asks)).toEqual([
      [expect.stringContaining(`读 ${outside}`), expect.stringContaining(`写 ${outside}`)],
    ]);
    expect(readFileSync(outside, 'utf-8')).toBe('一');
    // 读它要批的，批过之后才看得出版本号是别的文件的
    put('b', '乙');
    await turn(session, '改', () => files.writeFile(at('b'), '乙二'));
    const [{ version }] = (await versions('b')).versions;
    for (const tool of ['file_versions', 'file_restore'])
      expect(await call(tool, { path: outside, version }), tool).toEqual({ error: NO_VERSION });
    expect(readFileSync(outside, 'utf-8')).toBe('一');
  });
});

describe('隔离档里经链接写的范围外路径', () => {
  it('批了之后按真实路径列、恢复，删掉了的也恢复得了；没批的不列', async () => {
    const { session, files, turn, cards, versions, call, tier, grantNone } = await ready();
    const real = dir(join(dirs.base, 'outside'));
    symlinkSync(real, join(dirs.base, 'link'));
    const [there, given] = [real, join(dirs.base, 'link')].map(each => join(each, 'a'));
    writeFileSync(there, '一');
    await turn(session, '改', () => files.writeFile(there, '二'));
    await tier('isolated');
    const listed = await versions(given);
    expect(listed).toMatchObject({ path: there, now: { size: 3 }, matched: 1 });
    const [{ version }] = listed.versions;
    expect(await call('file_versions', { path: given, version })).toMatchObject({ path: there, content: '1\t一' });
    cards.splice(0);
    expect(await call('file_restore', { path: given, version })).toMatchObject({ path: there, before: { size: 3 } });
    // 读与写在一张卡上，写的是真实路径
    const [read, write] = ['读', '写'].map(what => expect.stringContaining(`${what} ${there}`));
    expect(cards.map(asks)).toEqual([[read, write]]);
    rmSync(there);
    expect(await versions(given)).toMatchObject({ path: there, now: '没有这个文件了', matched: 2 });
    expect(await call('file_restore', { path: given, version })).toMatchObject({ path: there, restored: { version } });
    expect(readFileSync(there, 'utf-8')).toBe('一');
    grantNone();
    expect(await versions(given)).toEqual({ error: '没批' });
  });
});

describe('登记与提示词', () => {
  it('工具服务后到时补登记：与文件工具同一套门槛、同一个分组，各声明碰哪些范围', async () => {
    const { registered, provideTools } = await start();
    expect(registered.size).toBe(0);
    await provideTools();
    const policy = { level: 'owner', inScope: 0, confirm: false };
    expect([...registered.values()].map(({ definition, ...tool }) => [definition.function.name, tool])).toMatchObject([
      ['file_versions', { groups: ['system'], policy, touches: ['local:read', 'session:read'] }],
      ['file_restore', { groups: ['system'], policy, touches: ['local:read', 'local:write', 'session:read'] }],
    ]);
    expect([...registered.values()].map(tool => tool.definition.function.parameters.required)).toEqual([
      ['path'],
      ['path', 'version'],
    ]);
  });

  it('触及不在时回错误，文件不动', async () => {
    const { app, session, files, turn, at, put, read, call, versions } = await ready();
    put('a', '一');
    await turn(session, '改', () => files.writeFile(at('a'), '二'));
    const [{ version }] = (await versions('a')).versions;
    await app.plugins.unload(reachPlugin.name);
    for (const args of [{ path: at('a') }, { path: at('a'), version }])
      expect((await call('file_versions', args)).error).toContain('reach');
    expect((await call('file_restore', { path: at('a'), version })).error).toContain('reach');
    expect(read('a')).toBe('二');
  });

  it('没选这两个工具的会话里没有那句提示词，不给工具的一轮也没有', async () => {
    const { session, prompt, setSelected, provideTools } = await start();
    const view = { sessionId: session, inputs: [], dryRun: false, messages: [] };
    const built = (tools: string[]) => prompt()!.build({ ...view, tools: new Set(tools) } as never);
    expect(built(['search_tools'])).toBeNull();
    await provideTools();
    expect(built(['search_tools'])).toBeNull();
    setSelected(['file_read', 'file_restore']);
    expect(built(['search_tools'])).toBe(
      '要把文件改回以前的样子，或找回删掉、改坏的内容：先用 file_versions 看旧版本，再用 file_restore 恢复；不要凭上下文重写一份当作恢复。',
    );
    expect(built([])).toBeNull();
    expect(prompt()!.build({ ...view, sessionId: undefined, tools: new Set(['search_tools']) } as never)).toBeNull();
  });
});
