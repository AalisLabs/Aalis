import { vi } from 'vitest';
import { afterCut, type Message, settledBefore } from '../../packages/schema-message/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { mulberry32, stream } from '../helpers/interleave.js';
import { arrived, createWorld, type Home, ticks } from './memory-vector-world.js';

// 向量记忆的参照模型：按种子排出一串操作（说话、定稿、改写、回滚、撤销、补记、清空、删会话、换记忆后端、时钟往回调、某一步失败与恢复、
// 停下、崩溃、再启动），每条消息记着此刻该不该召回得到，静下来时对着向量库核。只看结果，不看插件里怎样做。
//
// 插件听到了、也记得下的，结果是定的。下面几种两可：插件没在运行时发生的改动；通知还没处理完就停下、崩溃、换走的；这次运行里进度写不进，
// 或读不出进度、没等读出来就停了的；没清成的清空管到的；另一家后端里清空过、删过的会话在这一家里的（向量库是同一个）。

/** 哪一类多一些：mixed 平均，unreadable 启动时读不出进度，finalize 停下、启动前后定稿，clear 清空与回滚、撤销挤在一起，switch 换记忆后端 */
export type Flavor = 'mixed' | 'unreadable' | 'finalize' | 'clear' | 'switch';

interface Msg {
  id: string;
  /** 在哪家记忆后端的历史里 */
  home: Home;
  sessionId: string;
  timestamp: number;
  role: 'assistant' | 'user';
  /** arrived 还没定稿；half 定稿了、附件还没识别完；final 最后的样子 */
  state: 'arrived' | 'half' | 'final';
  content: string;
  /** 有过的正文 */
  versions: Set<string>;
  inHistory: boolean;
  /** 在历史里的：向量该有、两可、不该有 */
  expect: 'must' | 'may' | 'not';
  /** 收的可以是以前的正文 */
  stale: boolean;
  /** 不在历史里的：向量许不许留着 */
  mayRemain: boolean;
  /** 回滚掉的，撤销时放回 */
  rolledBack?: boolean;
  /** 还没定稿时从历史里没了（清空、回滚）：定稿时在它到的位置另记 */
  recordAgain?: boolean;
  /** 随会话删了 */
  gone?: boolean;
  /** 最近一次写进历史或放回来排在第几：叫清空在它之后的才清掉它 */
  addedAt: number;
  /** 最近一次改动在哪次运行里 */
  touchedRun: number;
  /** 写进历史或放回来，是在哪次运行里 */
  bornRun: number;
  /** 从哪次运行起插件记着它在等定稿：这之后停着时识别完的，下次启动也按识别完的收 */
  waitRun?: number;
  /** 回滚又撤销过，插件不再等它的定稿 */
  unwatched?: boolean;
}

/** 能单独失败的几步 */
const FAILABLE = [
  'saveProgress',
  'deleteProgress',
  'list',
  'read',
  'tail',
  'sessions',
  'embed',
  'add',
  'save',
  'delete',
  'wipe',
] as const;
const SESSIONS = ['A', 'B'];

/** 跑一个种子，交回与模型对不上的几处，和全程记录 */
export async function runSequence(seed: number, flavor: Flavor, steps = 40) {
  const r = stream(seed);
  const latency = r.pick([0, 1, 2, 4]);
  const stall = r.pick([0, 0, 0.02, 0.1]);
  /** 这一次启动读进度很慢：放开它之前一直不返回 */
  let slow: { promise: Promise<void> } | undefined;
  /** 清空时取历史末尾、列会话很慢：放开之前一直不返回 */
  let lagging: { promise: Promise<void> } | undefined;
  /** 换走之后哪一步都不返回的那一家，放开为止 */
  let stuck: ({ home: Home } & ReturnType<typeof deferred<void>>) | undefined;
  const release = () => {
    if (stuck) trace.push(`放开 ${stuck.home}`);
    stuck?.resolve();
    stuck = undefined;
  };
  const w = await createWorld({
    hook(op, _detail, home) {
      if (home && home === stuck?.home) return stuck.promise;
      if (op === 'listProgress') return slow?.promise;
      if (op === 'tail' || op === 'sessions') return lagging?.promise;
    },
    random: mulberry32(~seed),
    latency,
    stall,
    embedLatency: r.pick([0, 3, 12, 40]),
    store: r.pick(['flat', 'immediate']),
    concurrency: r.pick([1, 2, 10, 0]),
    max: r.pick([1, 2, 10, 500]),
  });
  for (const id of SESSIONS) w.sessions.add(id);
  /** 卡住的一步多花的拍数，等静下来时要算上 */
  const slack = stall && 130;
  const trace: string[] = [];
  const problems: string[] = [];
  const all: Msg[] = [];
  let clock = 100;
  /** 本机时钟比存档的慢多少：往回调过。存档的时间戳照样往后走 */
  let behind = 0;
  let serial = 0;
  let order = 0;
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock + 1 - behind);
  /** 这一次运行：unread 启动时读不出进度，lossy 进度写不进过，healthy 没有哪一步失败过 */
  let run = { id: 0, on: false, unread: false, lossy: false, healthy: true, startedAt: 0 };
  /** 读不出进度的这次启动，何时又读得出 */
  let readable: Promise<void> | undefined;
  /** 读得出进度的这次启动，何时读完、把听到的做了：这之前来的通知当场交回，还没做 */
  let loaded: Promise<void> | undefined;
  /** 每家后端最近一次在用是哪次运行，历次启动里最晚的时刻 */
  const lastRun: Record<Home, number> = { one: 0, two: 0 };
  const lastStart: Record<Home, number> = { one: 0, two: 0 };
  /** 还没处理完的通知与清空：没等处理完就停下时，结果放宽 */
  const inFlight = new Set<{ loosen(): void; clearing?: boolean }>();
  const clearing = () => [...inFlight].some(item => item.clearing);
  /** 写入通知在哪次运行里还没派发完：存档等它完了才往下做，这之前不会定稿 */
  const dispatching = new Map<Msg, number>();
  /** 删过之后还没再说过话的会话（带上哪一家）：停着时写进它历史的，下次有它的通知时才收 */
  const unheard = new Set<string>();
  /** 会话删了、向量没清成的（带上哪一家）：这一家之后再清一遍，会把别家同名会话的一起删掉 */
  const undeleted = new Set<string>();
  const at = (sessionId: string, home: Home = w.selected) => `${home}/${sessionId}`;
  const other = (home: Home): Home => (home === 'one' ? 'two' : 'one');

  const memory = () => w.mems[w.selected];
  const here = (m: Msg) => m.home === w.selected;
  const inSession = (sessionId: string) => all.filter(m => here(m) && m.sessionId === sessionId);
  const alive = (sessionId: string) => inSession(sessionId).filter(m => m.inHistory);
  const loosen = (m: Msg) => {
    if (m.expect === 'must') m.expect = 'may';
  };
  /** 这次启动之前到的：那时还没定稿也按记下的样子收 */
  const early = (m: Msg) => m.timestamp < run.startedAt;

  // ===== 改历史、发通知 =====

  /** 一件要靠通知才知道的事。插件听不到、记不下的当场放宽（unsure） */
  function notify(messages: Msg[], send: () => Promise<void>, unsure: () => void) {
    for (const m of messages) m.touchedRun = run.id;
    if (!run.on || run.lossy || run.unread) unsure();
    if (!run.on) return;
    const work = send();
    const item = { loosen: unsure };
    inFlight.add(item);
    void Promise.all([work, loaded]).then(() => inFlight.delete(item));
    return work;
  }
  /** 存档等着的通知：进度还没读出来时也当场交回，后面的消息才写得进历史 */
  function prompt(sent: Promise<void>) {
    if (!slow && stuck?.home !== w.selected) return sent;
    let back = false;
    void sent.then(() => {
      back = true;
    });
    void ticks(2).then(() => back || problems.push('进度还没读出来，写进历史的通知没有当场交回'));
    return sent;
  }

  /** 存档的时钟：同一会话里只往后走 */
  const next = () => {
    clock += 10;
    return clock;
  };
  function create(sessionId: string, role: Msg['role'], state: Msg['state'], suffix = '', timestamp = next()) {
    const id = `m${++serial}`;
    const content = `<${id}>${suffix}`;
    const m: Msg = {
      id,
      home: w.selected,
      sessionId,
      timestamp,
      role,
      state,
      content,
      versions: new Set([content]),
      inHistory: true,
      expect: 'must',
      stale: false,
      mayRemain: false,
      addedAt: ++order,
      touchedRun: run.id,
      bornRun: run.id,
    };
    all.push(m);
    trace.push(`写 ${sessionId}@${timestamp} ${content} ${state}`);
    return m;
  }
  const messageOf = ({ state, role, timestamp, content }: Msg): Message =>
    state === 'arrived' ? arrived(timestamp, content) : { role, content, timestamp };
  const written = (sessionId: string, message: Message) =>
    prompt(w.emit('message-archive:written', { sessionId, message }));
  const finalized = ({ sessionId, content, timestamp }: Msg) =>
    prompt(
      w.emit('inbound:message:archived', {
        sessionId,
        incoming: { sessionId, platform: 'webui', content },
        archivedMessage: { role: 'user', content, timestamp },
      }),
    );
  async function record(sessionId: string, message: Message) {
    await memory().saveMessage(sessionId, message);
    if (run.on) unheard.delete(at(sessionId));
    return { sent: written(sessionId, message) };
  }
  function revise(m: Msg, suffix: string) {
    m.content = `<${m.id}>${suffix}`;
    m.versions.add(m.content);
    trace.push(`改 ${m.sessionId}@${m.timestamp} ${m.content}`);
  }
  const replace = (m: Msg) => w.mems[m.home].replaceMessageAt(m.sessionId, m.timestamp, m.content, {});

  function dispatch(m: Msg, sent: Promise<void>) {
    if (!run.on) return;
    dispatching.set(m, run.id);
    void sent.then(() => dispatching.delete(m));
  }
  /** 写下的这一句之后还有定稿：插件记下了，停着时识别完的下次启动也对得上 */
  function awaitFinal(m: Msg, sent: Promise<void>) {
    dispatch(m, sent);
    if (!run.on || run.unread) return;
    const { id } = run;
    void Promise.all([sent, loaded]).then(async () => {
      await ticks(20 + latency * 6 + slack);
      if (run.on && run.id === id && !run.lossy) m.waitRun = id;
    });
  }

  async function say(sessionId: string) {
    const m = create(sessionId, 'assistant', 'final');
    await record(sessionId, messageOf(m));
  }
  /** 群里的一句：到了就记，判定之后才定稿 */
  async function hear(sessionId: string) {
    const m = create(sessionId, 'user', 'arrived', '占位');
    awaitFinal(m, (await record(sessionId, messageOf(m))).sent);
  }
  /** 网页与终端来的一句：当场就是定稿的样子，带附件的识别完再补 */
  async function tell(sessionId: string) {
    const half = r.chance(0.6);
    const m = create(sessionId, 'user', half ? 'half' : 'final', half ? '半' : '定');
    const { sent } = await record(sessionId, messageOf(m));
    if (half) awaitFinal(m, sent);
    else void sent.then(() => finalized(m));
  }
  /** 一轮完了的记录，不收录 */
  async function endTurn(sessionId: string) {
    const metadata = { turnRecord: { from: clock, outcome: 'silent' } };
    await record(sessionId, { role: 'system', content: '', timestamp: next(), metadata });
  }
  async function finalize(m: Msg) {
    if (run.on && dispatching.get(m) === run.id) return;
    if (m.state === 'half') {
      revise(m, '定');
      m.state = 'final';
      m.stale = false;
      await replace(m);
      notify(
        [m],
        () => finalized(m),
        () => {
          if (run.on || m.waitRun !== lastRun[m.home] || m.unwatched) m.stale = true;
        },
      );
      return;
    }
    const half = r.chance(0.4);
    revise(m, half ? '半' : '定');
    m.state = half ? 'half' : 'final';
    let sent: Promise<void> | undefined;
    if (m.recordAgain) {
      Object.assign(m, { recordAgain: false, rolledBack: false, inHistory: true, mayRemain: false, bornRun: run.id });
      m.expect = run.on ? 'must' : 'may';
      m.addedAt = ++order;
      m.touchedRun = run.id;
      await memory().saveMessage(m.sessionId, messageOf(m));
      sent = notify(
        [m],
        () => written(m.sessionId, messageOf(m)),
        () => {
          loosen(m);
          m.stale = true;
        },
      );
      if (sent) dispatch(m, sent);
    } else await replace(m);
    m.touchedRun = run.id;
    if (half) return;
    notify(
      [m],
      () => Promise.resolve(sent).then(() => finalized(m)),
      () => {
        if (early(m)) m.stale = true;
      },
    );
  }
  async function rewrite(m: Msg) {
    revise(m, `改${++serial}`);
    m.stale = false;
    await replace(m);
    const messages = [messageOf(m)];
    notify(
      [m],
      () => w.emit('memory:messages-rewritten', { sessionId: m.sessionId, messages }),
      () => {
        m.stale = true;
        if (run.lossy) loosen(m);
      },
    );
  }
  async function rollback(sessionId: string) {
    const list = alive(sessionId).sort((a, b) => a.timestamp - b.timestamp);
    if (!list.length) return;
    const pending = list.filter(m => m.state === 'arrived');
    const taken = r.chance(0.6) ? list.slice(-r.pick([1, 2, 3])) : [r.pick(pending.length ? pending : list)];
    for (const m of taken) {
      Object.assign(m, { inHistory: false, rolledBack: true, mayRemain: false });
      m.recordAgain = m.state === 'arrived';
    }
    const timestamps = taken.map(m => m.timestamp);
    trace.push(`回滚 ${sessionId}@${timestamps}`);
    await memory().deleteMessagesByTimestamps(sessionId, timestamps);
    notify(
      taken,
      () => w.emit('memory:messages-deleted', { sessionId, timestamps }),
      () => {
        for (const m of taken) m.mayRemain = true;
      },
    );
    // 判定不等回滚：正删着就在原位另记
    const passed = taken.find(m => m.recordAgain);
    if (!passed || r.chance(0.3)) return;
    await ticks(1 + latency * r.int(6));
    await finalize(passed);
  }
  async function undo(sessionId: string) {
    const list = inSession(sessionId).filter(m => m.rolledBack && !m.gone);
    if (!list.length) return;
    const back = r.chance(0.7) ? list : [r.pick(list)];
    const timestamps = back.map(m => m.timestamp);
    trace.push(`撤销 ${sessionId}@${timestamps}`);
    for (const m of back) {
      Object.assign(m, { rolledBack: false, inHistory: true, stale: false, bornRun: run.id, touchedRun: run.id });
      Object.assign(m, { recordAgain: false, expect: 'must', addedAt: ++order });
      if (m.state === 'half') m.unwatched = true;
      await memory().saveMessage(sessionId, messageOf(m));
    }
    notify(
      back,
      () => w.emit('memory:messages-inserted', { sessionId, timestamps }),
      () => {
        for (const m of back) {
          loosen(m);
          m.stale = true;
        }
      },
    );
  }
  /** 补进以前的一句 */
  async function backfill(sessionId: string) {
    const timestamp = 105 + 10 * r.int(Math.max(1, (clock - 100) / 10)) + r.int(4);
    if (all.some(m => m.sessionId === sessionId && m.timestamp === timestamp)) return;
    const m = create(sessionId, 'user', 'final', '补', timestamp);
    await memory().saveMessage(sessionId, messageOf(m));
    notify(
      [m],
      () => w.emit('memory:messages-inserted', { sessionId, timestamps: [timestamp] }),
      () => loosen(m),
    );
  }

  // ===== 清空与删会话 =====

  /** types 缺省时历史与向量都清；deleting 是会话随后也没了。清到叫它的那一刻，途中写进来的、放回来的照收 */
  async function clear(sessionId: string | undefined, types?: string[], deleting = false) {
    const home = w.selected;
    const calledAt = ++order;
    const covered = all.filter(m => sessionId === undefined || m.sessionId === sessionId);
    const messages = covered.filter(here);
    const clearsHistory = !types || types.includes('context');
    trace.push(`清空 ${sessionId ?? '全部'} ${types ?? '历史与向量'}`);
    /** 清理链还没走完时又说了话 */
    const speak = async () => {
      if (!sessionId || !r.chance(0.3)) return;
      await say(sessionId);
      await ticks(r.pick([0, 5, 30]));
    };
    const clearHistory = async () => {
      await speak();
      for (const m of all) {
        if (m.home !== home || (sessionId !== undefined && m.sessionId !== sessionId)) continue;
        if (m.inHistory) {
          m.inHistory = false;
          m.mayRemain = true;
          if (m.state === 'arrived') m.recordAgain = true;
        }
        m.rolledBack = false;
        if (deleting) Object.assign(m, { gone: true, recordAgain: false });
      }
      await (sessionId === undefined ? w.mems[home].clearAll() : w.mems[home].clearSession(sessionId));
      await speak();
    };
    const heard = run.on && (!types || types.includes('vector'));
    const work = w.clear(
      sessionId === undefined ? 'all' : 'session',
      sessionId,
      types,
      clearsHistory ? clearHistory : undefined,
    );
    if (!heard) {
      await work;
      return;
    }
    for (const m of covered) if (!here(m)) loosen(m);
    const item = {
      clearing: true,
      loosen() {
        for (const m of messages) {
          loosen(m);
          m.stale = true;
          if (!m.inHistory && !deleting) m.mayRemain = true;
        }
      },
    };
    inFlight.add(item);
    const cleared = await work;
    inFlight.delete(item);
    trace.push(`清空 ${sessionId ?? '全部'} ${cleared ? '清成了' : '没清成'}`);
    for (const m of messages) {
      if (m.addedAt > calledAt) continue;
      if (cleared) {
        m.expect = 'not';
        m.mayRemain = false;
      } else {
        loosen(m);
        m.stale = true;
      }
    }
    return cleared;
  }
  /** 与会话管理一样：先报删了，再清它的历史与向量 */
  async function deleteSession(sessionId: string) {
    trace.push(`删会话 ${sessionId}`);
    unheard.add(at(sessionId));
    const doomed = inSession(sessionId);
    const unsure = !run.on || run.lossy || run.unread;
    let reported = false;
    void w.emit('session:deleted', sessionId).then(() => {
      reported = true;
    });
    for (let i = 0; i < 2000 && !reported; i++) await ticks(1);
    const cleared = await Promise.race([clear(sessionId, undefined, true), ticks(2000)]);
    if (cleared) undeleted.delete(at(sessionId));
    else undeleted.add(at(sessionId));
    // 删没删成，最后都不该留着
    for (const m of doomed) m.mayRemain = unsure;
  }

  // ===== 失败、停下、崩溃、启动 =====

  function toggleFailure() {
    const on = FAILABLE.filter(op => w.fails[op]);
    if (on.length && r.chance(0.6)) {
      for (const op of on) w.fails[op] = false;
      trace.push(`恢复 ${on}`);
      return;
    }
    const op = r.pick(FAILABLE);
    trace.push(`开始失败 ${op}`);
    w.fails[op] = true;
    run.healthy = false;
    if (op !== 'saveProgress' && op !== 'deleteProgress') return;
    run.lossy = true;
    for (const item of inFlight) if (!item.clearing) item.loosen();
    for (const m of all) {
      if (m.touchedRun !== run.id) continue;
      m.stale = true;
      if (!m.inHistory) m.mayRemain = true;
    }
  }
  /** 选中的那一家从此刻起照它的历史与进度收 */
  function begin(unread: boolean) {
    const lossy = !!(w.fails.saveProgress || w.fails.deleteProgress);
    const healthy = !FAILABLE.some(op => w.fails[op]);
    run = { id: run.id + 1, on: true, unread, lossy, healthy, startedAt: Date.now() };
    lastRun[w.selected] = run.id;
    lastStart[w.selected] = Math.max(lastStart[w.selected], run.startedAt);
    return run;
  }
  async function start(broken?: 'listProgress' | 'floor') {
    trace.push(`启动${broken ? `，读不出 ${broken}` : ''}`);
    if (broken) w.fails[broken] = true;
    begin(!!broken);
    const holding =
      !broken && r.chance(flavor === 'unreadable' || flavor === 'clear' ? 0.4 : 0.1) ? deferred() : undefined;
    slow = holding;
    await w.start();
    if (!broken) {
      const { id } = run;
      loaded = (async () => {
        if (holding) await ticks(r.pick([10, 40, 120]));
        holding?.resolve();
        if (slow === holding) slow = undefined;
        await ticks(12 + latency * 8 + slack);
        if (run.id === id) loaded = undefined;
      })();
      return;
    }
    if (r.chance(0.3)) await deleteSession(r.pick(SESSIONS));
    const recover = async () => {
      await ticks(12 + latency * 8 + slack);
      w.fails[broken] = false;
    };
    if (r.chance(0.67)) {
      await recover();
      // 读不出时来的通知，要等读得出之后下一次通知才做
      await say(r.pick(SESSIONS));
    } else readable = recover();
  }
  /** 换一家记忆后端。换走的那一家有时从这一刻起哪一步都不返回，换回它之后才放开 */
  async function change() {
    const from = w.selected;
    const to = other(from);
    trace.push(`换成 ${to}`);
    if (!run.on) {
      w.select(to);
      return;
    }
    for (const item of [...inFlight]) {
      if (item.clearing) continue;
      item.loosen();
      inFlight.delete(item);
    }
    if (!stuck && r.chance(0.5)) {
      trace.push(`卡住 ${from}`);
      stuck = { home: from, ...deferred() };
    }
    w.select(to);
    const { id } = begin(!!(w.fails.listProgress || w.fails.floor));
    loaded = (async () => {
      if (stuck?.home === to) {
        await ticks(r.pick([0, 10, 60]));
        release();
      }
      await slow?.promise;
      await ticks(60 + latency * 30 + slack * 4);
      if (run.id === id) loaded = undefined;
    })();
  }
  async function stop() {
    await readable;
    readable = loaded = undefined;
    release();
    trace.push('停下');
    const waiting = [...inFlight];
    run.on = false;
    for (const item of waiting) if (!item.clearing) item.loosen();
    // 在做的清空等它做完，由它自己的结果定
    await w.stop();
    for (const item of waiting) if (inFlight.has(item)) item.loosen();
    inFlight.clear();
  }
  async function crash() {
    await readable;
    readable = loaded = undefined;
    trace.push('崩溃');
    for (const m of all) m.recordAgain = false;
    for (const item of [...inFlight]) item.loosen();
    inFlight.clear();
    run.on = false;
    w.crash();
    release();
  }

  // ===== 核对 =====

  /** 等到没有哪一步还在做 */
  async function quiet() {
    await loaded;
    for (let calm = 0, rounds = 0; calm < 4 || inFlight.size; rounds++) {
      if (rounds > 3000 || calm > 40) return problems.push('静不下来，或通知、清空一直不返回');
      const before = JSON.stringify([...w.counts]);
      await ticks(30 + latency * 12 + slack);
      calm = JSON.stringify([...w.counts]) === before ? calm + 1 : 0;
    }
  }
  /** midway：运行到一半时核，还可以等的不算 */
  async function check(when: string, midway = false) {
    const rows = await w.rows();
    for (const m of all) {
      if (midway && run.unread && m.touchedRun !== run.id) continue;
      const [got, ...more] = rows.filter(row => row.sessionId === m.sessionId && row.timestamp === m.timestamp);
      const report = (what: string) =>
        problems.push(`${when}：${at(m.sessionId, m.home)}@${m.timestamp} ${m.content} ${m.state} ${what}`);
      if (more.length) report(`有 ${more.length + 1} 份`);
      // 另一家的，换到它时才接着做
      if (!here(m)) continue;
      if (undeleted.has(at(m.sessionId, other(m.home)))) loosen(m);
      if (!m.inHistory) {
        if (got && !m.mayRemain) report(`该删掉的还在：${got.content}`);
      } else if (m.state === 'arrived' && !early(m)) {
        // 时钟往回调之前的一次启动已按记下的样子收过的不算
        if (got && !m.mayRemain && m.timestamp > lastStart[m.home]) report(`没定稿却收了：${got.content}`);
      } else if (!got) {
        const later =
          midway && (m.state === 'half' || unheard.has(at(m.sessionId)) || (run.unread && m.bornRun !== run.id));
        if (m.expect === 'must' && !later) report('召回不到');
      } else if (m.expect === 'not') report(`清掉的又收回来：${got.content}`);
      else if (m.state === 'final' && got.content !== m.content && !(m.stale && m.versions.has(got.content)))
        report(`收的是旧的：${got.content}`);
    }
  }
  /** 召回：还没定稿的与删掉的不给，库里别的都给；历史或截断点这时读不出，别的照样给 */
  async function checkRecall(when: string, sessionId: string) {
    const broken = r.pick([undefined, 'read', 'tail'] as const);
    if (broken) w.fails[broken] = true;
    const recalled = await w.recall(sessionId).catch((err: Error) => {
      problems.push(`${when}：读不出 ${broken} 时召回失败：${err.message}`);
      return [];
    });
    if (broken) w.fails[broken] = false;
    const rows = (await w.rows()).filter(row => row.sessionId === sessionId);
    const cut = broken === 'tail' ? Number.NEGATIVE_INFINITY : settledBefore(await memory().getFullHistory(sessionId));
    for (const m of inSession(sessionId)) {
      const got = recalled.some(text => text.includes(`<${m.id}>`));
      const report = (what: string) =>
        problems.push(`${when}${broken ? `（读不出 ${broken}）` : ''}：${m.timestamp} ${m.content} ${what}`);
      const waiting = m.inHistory && m.state === 'arrived' && afterCut(messageOf(m), cut);
      if (got && broken !== 'read') {
        if (waiting) report('还没定稿就召回了');
        if (!m.inHistory && !m.mayRemain && !run.unread) report('删掉了还召回');
      }
      // 一次至多给 15 条
      if (!got && m.inHistory && !waiting && rows.length <= 15 && rows.some(row => row.timestamp === m.timestamp))
        report('库里有却没召回');
    }
  }
  /** 进度里还没对过的位置 */
  async function todos() {
    const docs = await memory().listMetadata('memory-vector-progress');
    return docs.flatMap(({ key, data: { upTo, wipe, ...kinds } }) =>
      wipe
        ? [`${key} 整个会话`]
        : Object.values(kinds as Record<string, number[]>).flatMap(ts => ts.map(t => `${key}@${t}`)),
    );
  }

  function setClock(back: number) {
    behind = back;
    trace.push(`时钟慢 ${back}`);
  }

  async function act() {
    const sessionId = r.pick(SESSIONS);
    const some = () => r.pick([sessionId, sessionId, undefined]);
    /** 叫清与前后的通知分出先后，不等它清完；有时随即又说一句，那时历史的末尾还没取到 */
    const call = async (id: string | undefined, types?: string[]) => {
      await ticks(1);
      const lag = r.chance(0.3) ? deferred() : undefined;
      lagging = lag;
      void clear(id, types);
      await ticks(1);
      if (r.chance(0.4)) await say(id ?? sessionId);
      if (!lag) return;
      await ticks(r.pick([0, 5, 30]));
      lag.resolve();
    };
    if ((flavor === 'clear' || flavor === 'switch') && r.chance(0.35)) {
      if (flavor === 'switch' && r.chance(0.5)) return change();
      if (r.chance(0.3)) return rollback(sessionId);
      if (r.chance(0.3)) return undo(sessionId);
      if (r.chance(0.8)) return call(some(), ['vector']);
      return deleteSession(sessionId);
    }
    const waiting = all.filter(m => here(m) && (m.inHistory || m.recordAgain) && !m.gone && m.state !== 'final');
    const settled = all.filter(m => here(m) && m.inHistory && m.state === 'final');
    const kinds: [number, () => unknown][] = [
      [24, () => say(sessionId)],
      [7, () => hear(sessionId)],
      [5, () => tell(sessionId)],
      [6, () => endTurn(sessionId)],
      [12, () => (waiting.length ? finalize(r.pick(waiting)) : hear(sessionId))],
      [6, () => settled.length && rewrite(r.pick(settled))],
      [6, () => rollback(sessionId)],
      [5, () => undo(sessionId)],
      [4, () => backfill(sessionId)],
      [2, () => call(some(), ['context'])],
      [4, () => call(some(), ['vector'])],
      [1, () => call(r.pick([sessionId, undefined]))],
      [2, () => deleteSession(sessionId)],
      [2, change],
      [2, () => setClock(r.pick([0, 200, 5000]))],
      [5, toggleFailure],
      [3, () => ticks(r.pick([5, 30, 100]))],
    ];
    let left = r.int(kinds.reduce((sum, [weight]) => sum + weight, 0));
    for (const [weight, doIt] of kinds) {
      left -= weight;
      if (left < 0) return doIt();
    }
  }
  /** 停下或崩溃，停着的启动；前后各有机会定稿一句 */
  async function interrupt() {
    const finalizeOne = async () => {
      const waiting = all.filter(m => here(m) && m.inHistory && m.state !== 'final');
      if (waiting.length && r.chance(flavor === 'finalize' ? 0.7 : 0.2)) await finalize(r.pick(waiting));
    };
    await finalizeOne();
    if (r.chance(0.5)) await ticks(r.pick([0, 1, 2, 5]));
    if (run.on) await (r.chance(0.5) ? stop() : crash());
    else await start(r.chance(flavor === 'unreadable' ? 0.6 : 0.2) ? r.pick(['listProgress', 'floor']) : undefined);
    await finalizeOne();
  }

  if (r.chance(0.2)) setClock(r.pick([200, 5000]));
  await start();
  for (let i = 0; i < steps && !problems.length; i++) {
    const often = !run.on ? 0.35 : flavor === 'clear' && clearing() ? 0.3 : 0.08;
    await (r.chance(often) ? interrupt() : act());
    await ticks(r.pick([0, 0, 1, 3, 10]));
    // 一直好着的一次运行：静下来当场核。读不出进度时来的通知，要等读得出之后下一次通知才做
    if (!run.on || !run.healthy || readable || loaded || !r.chance(0.12)) continue;
    await quiet();
    await check(`第 ${i} 步`, true);
    for (const sessionId of SESSIONS) await checkRecall(`第 ${i} 步`, sessionId);
  }
  // 都恢复了再启动，之后各会话再说一句、停下、再启动：每一步都对得上，不留待办。两家后端各来一遍
  for (const op of FAILABLE) w.fails[op] = false;
  setClock(0);
  if (run.on && !problems.length) await (r.chance(0.5) ? stop() : crash());
  for (const home of new Set([w.selected, ...all.map(m => m.home)])) {
    if (problems.length) break;
    if (run.on) await stop();
    w.select(home);
    trace.push(`最后核 ${home}`);
    await start();
    await quiet();
    await check('最后启动');
    for (const sessionId of SESSIONS) await say(sessionId);
    await quiet();
    await check('最后再说一句');
    await stop();
    await check('停下之后盘上');
    await start();
    await quiet();
    await check('最后再启动');
    for (const at of await todos()) problems.push(`留着做完了的待办 ${at}`);
    for (const m of all)
      while (here(m) && m.inHistory && m.state !== 'final') {
        await finalize(m);
        await ticks(1);
      }
    await quiet();
    await check('最后都定稿');
    for (const at of await todos()) problems.push(`都定稿之后还留着待办 ${at}`);
  }
  release();
  await w.close();
  now.mockRestore();
  return { problems, trace };
}
