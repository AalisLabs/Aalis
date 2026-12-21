import { expect, it, onTestFinished, vi } from 'vitest';
import { runTerminal } from '../../packages/cli/src/client.js';
import { SOURCE_LANGUAGE } from '../../packages/cli/src/language.js';
import en from '../../packages/cli/src/locales/en.js';
import { RequestFailed } from '../../packages/cli/src/session-view.js';
import { fingerprint } from '../../packages/schema-i18n/src/index.js';
import { said, scriptedInstance, settle, terminalOn } from '../fixtures/terminal.js';
import { deferred } from '../helpers/deferred.js';
import { fakeTerminal } from '../helpers/tty.js';

async function open(instance = scriptedInstance(), rows = 24, columns = 80) {
  const term = await terminalOn(async () => instance.endpoint, { rows, columns });
  onTestFinished(async () => {
    vi.useRealTimers();
    await term.exit();
  });
  const write = async (data: string) => {
    term.tty.input.write(Buffer.from(data));
    await settle();
  };
  return { ...term, instance, write };
}

function openEnglish(rows: number) {
  const instance = scriptedInstance({}, () => ({ ...SOURCE_LANGUAGE, chain: ['en'] }));
  return open(instance, rows, 40);
}

it('多行消息保留首尾空白，只有空白的输入不发，本地指令忽略首尾空白', async () => {
  const s = await open();
  const paste = (text: string) => s.write(`\x1b[200~${text}\x1b[201~\r`);
  await paste(' \t\n');
  expect(s.instance.called('session/create')).toHaveLength(0);
  const text = '\t甲\n\t乙\t \n';
  await paste(text);
  expect(s.instance.called('turn/send')[0].params.content).toBe(text);
  await paste('  /new\t');
  expect(s.instance.called('session/unsubscribe')).toHaveLength(1);
  expect(s.instance.called('turn/send')).toHaveLength(1);
});

it('退格删除一个增补平面汉字后不发送半个代理对', async () => {
  const s = await open();
  await s.write('甲 𠮷\x7f乙\r');
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲 乙');
});

it('带粘贴边界的多行输入在用户回车前留在输入框', async () => {
  const s = await open();
  await s.write('\x1b[200~甲\r乙\x1b[201~');
  expect(s.instance.called('turn/send')).toEqual([]);
});

it('九行输入的光标落在当前显示的第九行', async () => {
  const s = await open();
  await s.write('1\n2\n3\n4\n5\n6\n7\n8\n9');
  const line = s.lines().findIndex(text => text.startsWith('│') && text.includes('9')) + 1;
  expect(line).toBeGreaterThan(0);
  expect(s.tty.writes.at(-1)).toBe(`\x1b[${line};9H\x1b[?25h`);
});

it('32 列 10 行窗口的一帧不越过屏幕底部', async () => {
  const s = await open(scriptedInstance(), 10, 32);
  expect(s.lines().length).toBeLessThanOrEqual(10);
});

async function resubscribing() {
  const snapshot = deferred();
  const instance = scriptedInstance({
    'commands/list': () => ({ prefix: '/', commands: [] }),
    'session/create': () => ({ session: { id: `s${instance.called('session/create').length}` } }),
    'session/subscribe': () =>
      instance.called('session/subscribe').length === 2 ? snapshot.promise : { epoch: 'e1', seq: 0, items: [] },
  });
  const s = await open(instance);
  await s.say('开始');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  instance.drop();
  await vi.advanceTimersByTimeAsync(1000);
  await settle();
  expect(instance.called('session/subscribe')).toHaveLength(2);
  return { s, snapshot };
}

it('重订阅被拒时逐条报告未发出的消息，只有拒绝后输入的话才新建会话', async () => {
  const { s, snapshot } = await resubscribing();
  await s.say('等待一');
  await s.say('等待二');
  snapshot.reject(new RequestFailed('会话已删除', 'not-found'));
  await settle();
  expect(s.instance.called('session/create')).toHaveLength(1);
  expect(s.instance.called('turn/send')).toHaveLength(1);
  expect(s.lines().filter(line => line.includes('这一行没有发出：会话已删除'))).toHaveLength(2);
  await s.say('下一句');
  expect(s.instance.called('turn/send').map(r => r.params)).toEqual([
    { sessionId: 's1', content: '开始' },
    { sessionId: 's2', content: '下一句' },
  ]);
});

it('重订阅被拒时仍按顺序执行排队的切换指令，指令后的话发到指定会话', async () => {
  const { s, snapshot } = await resubscribing();
  await s.say('等待');
  await s.say('/resume other');
  await s.say('切换后');
  snapshot.reject(new RequestFailed('会话已删除', 'not-found'));
  await settle();
  expect(s.instance.called('turn/send').map(r => r.params)).toEqual([
    { sessionId: 's1', content: '开始' },
    { sessionId: 'other', content: '切换后' },
  ]);
});

it('实例已收下这一行、回应之前断线：写这一行可能已经发出，不写没有发出，重连之后也不重发', async () => {
  const reply = deferred<Record<string, never>>();
  const s = await open(scriptedInstance({ 'turn/send': () => reply.promise }));
  await s.say('<你好>');
  await vi.waitFor(() => expect(s.instance.called('turn/send')).toHaveLength(1));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  s.instance.drop();
  await settle();
  expect(s.frame()).toContain('这一行可能已经发出');
  expect(s.frame()).not.toContain('这一行没有发出');
  await vi.advanceTimersByTimeAsync(1000);
  await settle();
  expect(s.instance.connects()).toBe(2);
  expect(s.instance.called('turn/send')).toHaveLength(1);
  reply.resolve({});
});

it('重连订阅被拒后下一句话建新会话', async () => {
  let id = 0;
  const s = await open(
    scriptedInstance({
      'session/create': () => ({ session: { id: `s${++id}` } }),
      'session/subscribe': ({ sessionId }) => {
        if (sessionId === 'gone') throw new RequestFailed('会话已删除', 'not-found');
        return { epoch: 'e1', seq: 0, items: [] };
      },
    }),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  s.instance.drop();
  await s.say('/resume gone');
  await vi.advanceTimersByTimeAsync(1000);
  await settle();
  expect(s.frame()).toContain('会话已删除');
  await s.say('下一句');
  expect(s.instance.called('turn/send')[0].params.sessionId).toBe('s1');
});

it('全局语言切换后，原宽度下的空列表提示和本地指令用法都随之重画', async () => {
  const instance = scriptedInstance({ 'sessions/list': () => ({ sessions: [] }) });
  const s = await open(instance);
  await s.say('/resume');
  await s.say('/new extra');
  expect(s.frame()).toContain('「我的」区没有会话');
  expect(s.frame()).toContain('/new  另起一个会话');
  instance.endpoint.language = async () => ({ ...SOURCE_LANGUAGE, chain: ['en'] });
  instance.push('session/config/changed', {});
  await settle();
  expect(s.frame()).toContain('You have no sessions');
  expect(s.frame()).toContain('/new  Start another session');
});

it('较早一轮取语言晚到时仍显示最后一次设置的英文', async () => {
  const instance = scriptedInstance();
  const s = await open(instance);
  const slow = deferred<typeof SOURCE_LANGUAGE>();
  instance.endpoint.language = () => slow.promise;
  instance.push('session/config/changed', {});
  instance.endpoint.language = async () => ({ ...SOURCE_LANGUAGE, chain: ['en'] });
  instance.push('session/config/changed', {});
  await settle();
  const english = s.lines()[0];
  expect(english).not.toContain('已连接');
  slow.resolve(SOURCE_LANGUAGE);
  await settle();
  expect(s.lines()[0]).toBe(english);
});

it('长行继续输入时光标附近的新字仍可见', async () => {
  const s = await open();
  await s.write(`${'汉'.repeat(40)}尾`);
  expect(s.lines().find(line => line.startsWith('│❯ You'))).toContain('尾');
});

it('帮助页收到只有附件的回复也显示未读', async () => {
  const s = await open();
  await s.say('发一张图');
  await s.ctrl('g');
  s.instance.push('item/completed', {
    sessionId: 's1',
    epoch: 'e1',
    seq: 1,
    item: { ...said('a', ''), turnId: 't', attachments: [{ kind: 'image', name: 'photo.png' }] },
  });
  await settle();
  expect(s.lines()[0]).toContain('CHAT(1)');
});

it('第一次语言请求比重连拒绝还晚结束时退出后不再接管终端', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const existing = new Set(process.listeners('exit'));
  const tty = fakeTerminal(24, 80);
  onTestFinished(() => {
    vi.useRealTimers();
    for (const fn of process.listeners('exit')) if (!existing.has(fn)) process.off('exit', fn);
    tty.input.removeAllListeners();
    tty.input.destroy();
    tty.output.removeAllListeners();
  });
  const first = scriptedInstance();
  const next = scriptedInstance({
    initialize: () => {
      throw new RequestFailed('协议不合', 'unsupported');
    },
  });
  const language = deferred<typeof SOURCE_LANGUAGE>();
  first.endpoint.language = () => language.promise;
  const exit = runTerminal({
    ...tty,
    error: () => {},
    displayName: 'demo',
    data: '/demo',
    env: {},
    find: async () => (first.connects() ? next.endpoint : first.endpoint),
  });
  await settle();
  first.drop();
  await vi.advanceTimersByTimeAsync(1000);
  await settle();
  language.resolve(SOURCE_LANGUAGE);
  expect(await exit).toBe(1);
  expect(tty.input.listenerCount('keypress')).toBe(0);
});

it.each([
  ['CSI u', '\x1b[13;2u'],
  ['modifyOtherKeys', '\x1b[27;2;13~'],
])('终端用 %s 编码 Shift+Enter 时按换行处理', async (_, sequence) => {
  const s = await open();
  await s.write(`甲${sequence}乙\r`);
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲\n乙');
});

it.each([
  ['Alt+Enter', '\x1b\r'],
  ['Alt+Ctrl+J', '\x1b\n'],
  ['Ctrl+J', '\n'],
])('按 %s 时按换行处理', async (_, sequence) => {
  const s = await open();
  await s.write(`甲${sequence}乙\r`);
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲\n乙');
});

it('跨块的 Shift+Enter 只匹配完整编码，其他按键仍按原顺序输入', async () => {
  const s = await open();
  await s.write('甲\x1b[27;2;1');
  await s.write('3~乙\x1b[27;2;12~13~\r');
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲\n乙12~13~');
});

it('Shift+Enter 的编码被粘贴打断后，数字和波浪号仍是正文', async () => {
  const s = await open();
  await s.write('\x1b[27;2;1\x1b[200~甲\x1b[201~3~\r');
  expect(s.instance.called('turn/send')[0].params.content).toBe('1甲3~');
});

it('回复恰好占满一行时先清行再写正文，保留最右列的字', async () => {
  const s = await open(scriptedInstance(), 24, 100);
  const text = `${'a'.repeat(86)}X`;
  await s.say('开始');
  s.instance.push('item/completed', { sessionId: 's1', epoch: 'e1', seq: 1, item: said('a', text) });
  await settle();
  const row = s.rawLines().findIndex(line => line.includes(text));
  expect(s.lines()[row]).toHaveLength(100);
  expect(s.rawLines()[row].split('\x1b[K')).toEqual(['', expect.stringContaining(text)]);
});

async function switchWhileEditing(text: string, key: 'tab' | 'up', beforeSwitch: string) {
  const gate = deferred();
  const s = await open(
    scriptedInstance({
      'turn/send': () => gate.promise,
      'commands/list': () => ({ prefix: '/', commands: [{ name: 'histAlpha' }, { name: 'histBeta' }] }),
    }),
  );
  await s.say('开始');
  await s.say('/resume other');
  await s.type(text);
  await s.key(key);
  expect(s.frame()).toContain(beforeSwitch);
  gate.resolve();
  await settle();
  expect(s.instance.called('session/subscribe').at(-1)?.params.sessionId).toBe('other');
  return s;
}

it('排队的会话切换完成时撤下原会话的指令候选，保留正在编辑的文字', async () => {
  const s = await switchWhileEditing('/hist', 'tab', '/histAlpha');
  expect(s.instance.called('commands/list').map(r => r.params.sessionId)).toEqual(['s1']);
  expect(s.frame()).not.toContain('/histAlpha');
  expect(s.frame()).toContain('/hist');
});

const LOCAL_CANDIDATES = '/continue  /new  /resume';
async function showLocalCandidates(s: Awaited<ReturnType<typeof open>>) {
  await s.type('/');
  await s.key('tab');
  expect(s.frame()).toContain(LOCAL_CANDIDATES);
}

it('首句建好会话就撤下无会话时列出的本地候选，不等订阅快照', async () => {
  const created = deferred<{ session: { id: string } }>();
  const snapshot = deferred();
  const s = await open(
    scriptedInstance({ 'session/create': () => created.promise, 'session/subscribe': () => snapshot.promise }),
  );
  await s.say('开始');
  await showLocalCandidates(s);
  created.resolve({ session: { id: 's1' } });
  await settle();
  expect(s.instance.called('session/subscribe')).toHaveLength(1);
  expect(s.frame()).not.toContain(LOCAL_CANDIDATES);
});

it('重订阅被拒时撤下已失去的会话的候选', async () => {
  const { s, snapshot } = await resubscribing();
  await showLocalCandidates(s);
  snapshot.reject(new RequestFailed('会话已删除', 'not-found'));
  await settle();
  expect(s.frame()).not.toContain(LOCAL_CANDIDATES);
});

it('没有输入历史时按上下键不重画，也不改变草稿', async () => {
  const s = await open();
  await s.type('草稿');
  const count = s.tty.writes.length;
  await s.key('up');
  await s.key('down');
  expect(s.tty.writes).toHaveLength(count);
  await s.key('return');
  expect(s.instance.called('turn/send')[0].params.content).toBe('草稿');
});

it('上下翻到历史两端再返回时恢复多行草稿及光标', async () => {
  const s = await open();
  await s.say('第一条');
  await s.say('第二条');
  await s.write('\x1b[200~草稿一\n草稿二\x1b[201~');
  await s.key('left');
  for (const key of ['up', 'up', 'up']) await s.key(key);
  expect(s.frame()).toContain('第一条');
  await s.key('down');
  expect(s.frame()).toContain('第二条');
  await s.key('down');
  await s.key('down');
  await s.write('第\r');
  expect(s.instance.called('turn/send').map(r => r.params.content)).toEqual(['第一条', '第二条', '草稿一\n草稿第二']);
});

it('从历史中发送消息后，向下翻不再恢复发送前的草稿', async () => {
  const s = await open();
  await s.say('历史');
  await s.type('草稿');
  for (const key of ['up', 'return', 'down', 'return']) await s.key(key);
  expect(s.instance.called('turn/send').map(r => r.params.content)).toEqual(['历史', '历史']);
});

it('浏览历史时排队的会话切换完成，向下翻不带回原会话草稿', async () => {
  const s = await switchWhileEditing('草稿', 'up', '/resume other');
  await s.key('down');
  expect(s.frame()).not.toContain('草稿');
});

it('没有会话时，40 列的本地指令用法保留接回会话的参数和各条说明', async () => {
  const s = await openEnglish(24);
  await s.say('/continue');
  const usage = s.frame().replace(/\s|│/g, '');
  for (const line of [`/new ${en.helpNew}`, `/resume ${en.helpResume}`, `/continue ${en.helpContinue}`])
    expect(usage).toContain(line.replace(/\s/g, ''));
});

it.each([100, 300])('重新收到相同的 %i 条历史时，最新的发送失败提示仍显示在末尾', async count => {
  const items = Array.from({ length: count }, (_, i) => said(`id${i}`, `历史${i}`));
  const instance = scriptedInstance({
    'session/subscribe': () => ({ epoch: 'e1', seq: 0, items, approvals: [] }),
    'turn/send': () => {
      throw new RequestFailed('会话忙');
    },
  });
  const term = await open(instance);
  await term.say('请接着做');
  expect(term.frame()).toContain('这一行没有发出');
  instance.push('session/resync', { sessionId: 's1', epoch: 'e1', seq: 1 });
  await settle();
  expect(instance.called('session/subscribe')).toHaveLength(2);
  expect(term.frame()).toContain('这一行没有发出');
});

it('40 列下最近一轮被打断时，恢复指令完整显示在续行', async () => {
  const instance = scriptedInstance({
    'session/subscribe': () => ({
      epoch: 'e1',
      seq: 1,
      approvals: [],
      items: [{ kind: 'turn', itemId: 't1', turnId: 't1', at: 0, outcome: 'interrupted' }],
    }),
  });
  const s = await open(instance, 24, 40);
  await s.say('/resume s1');
  expect(s.frame()).toMatch(/◆ System │ 这一轮被打断。输入\n +│ \/continue 接着做/);
});

it('40 列下发送失败的原因按可用宽度折行，保留换行和末尾', async () => {
  const reason = `原因${'长'.repeat(20)}\n请查\t会话`;
  const instance = scriptedInstance({
    'turn/send': () => {
      throw new Error(reason);
    },
  });
  const s = await open(instance, 24, 40);
  await s.say('开始');
  const lines = s.lines();
  const start = lines.findIndex(line => line.includes('这一行没有发出'));
  expect(lines.slice(start, start + 4).map(line => line.split('│ ')[1])).toEqual([
    '这一行没有发出：原因长长长',
    '长'.repeat(13),
    '长'.repeat(4),
    '请查       会话',
  ]);
  expect(lines).toHaveLength(24);
});

it('一行超过窗口宽度的普通回复可在聊天页读到末尾', async () => {
  const s = await open();
  await s.say('请详细说明');
  s.instance.push('item/completed', {
    sessionId: 's1',
    epoch: 'e1',
    seq: 1,
    item: { ...said('a', `这是开头${'汉'.repeat(40)}这是结尾`), turnId: 't' },
  });
  await settle();
  expect(s.frame()).toContain('这是开头');
  expect(s.frame().match(/汉/g)).toHaveLength(40);
  expect(s.frame()).toContain('这是结尾');
});

it('跨过增补平面汉字再向前删除保持左右字符完整', async () => {
  const s = await open();
  await s.write('𠮷𠮷乙\x1b[D\x1b[D\x1b[D\x1b[C\x1b[3~\r');
  expect(s.instance.called('turn/send')[0].params.content).toBe('𠮷乙');
});
it('多行粘贴合并跨块的换行并在确认后只发送一次', async () => {
  const s = await open();
  await s.write('\x1b[200~甲\r');
  await s.write('\n乙\r丙\x1b[201~\r');
  expect(s.instance.called('turn/send').map(r => r.params.content)).toEqual(['甲\n乙\n丙']);
});
it('多行输入回到开头时首行和光标一起回到可见区', async () => {
  const s = await open();
  await s.write('首行\n2\n3\n4\n5\n6\n7\n8\n9');
  await s.key('home');
  expect(s.frame()).toContain('首行');
});

it('跨屏的回复能翻到开头再回到末尾', async () => {
  const s = await open();
  await s.say('说明');
  s.instance.push('item/completed', {
    sessionId: 's1',
    epoch: 'e1',
    seq: 1,
    item: { ...said('a', `开头${'字'.repeat(680)}结尾`), turnId: 't' },
  });
  await settle();
  expect(s.frame()).toContain('结尾');
  await s.key('pageup');
  expect(s.frame()).toContain('开头');
  await s.key('pageup');
  expect(s.frame()).toContain('开头');
  await s.key('pagedown');
  expect(s.frame()).toContain('结尾');
  await s.key('pageup');
  await s.key('return');
  expect(s.frame(), '提交空行也回到末尾').toContain('结尾');
});
it.each([
  [13, 80],
  [24, 39],
])('窗口 %i 行 %i 列放不下界面时提示放大且不接受盲发', async (rows, columns) => {
  const s = await open(scriptedInstance(), rows, columns);
  await s.write('消息\r');
  expect(s.frame()).toContain('请放大');
  expect(s.instance.called('turn/send')).toEqual([]);
});

it('接管时开启粘贴边界，退出时关闭，粘贴的制表符和换行原样发送', async () => {
  const s = await open();
  expect(s.tty.writes.join('')).toContain('\x1b[?2004h');
  await s.write('\x1b[200~甲\t乙\n丙\x1b[201~\r');
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲\t乙\n丙');
  await s.exit();
  expect(s.tty.writes.join('')).toContain('\x1b[?2004l');
});

it.each([
  [13, 40],
  [14, 32],
])('缩到 %i 行 %i 列时立即暂停输入，恢复最小尺寸后立即接受回车', async (rows, columns) => {
  const s = await open();
  await s.type('草稿');
  Object.assign(s.tty.output, { rows, columns }).emit('resize');
  await s.write('甲\x1b[200~乙\x1b[201~\r');
  expect(s.frame()).toContain('请放大');
  expect(s.instance.called('turn/send')).toEqual([]);
  Object.assign(s.tty.output, { rows: 14, columns: 40 }).emit('resize');
  await s.write('\r');
  expect(s.instance.called('turn/send').map(r => r.params.content)).toEqual(['草稿']);
});

it('帮助页的粘贴不进入聊天输入框', async () => {
  const s = await open();
  await s.ctrl('g');
  await s.write('\x1b[200~甲\x1b[201~');
  await s.ctrl('t');
  await s.say('乙');
  expect(s.instance.called('turn/send')[0].params.content).toBe('乙');
});

it('最低可用高度的输入框给正文留三行', async () => {
  const s = await open(scriptedInstance(), 14, 40);
  await s.write('1\n2\n3\n4\n5\n6\n7\n8');
  expect(s.lines().length).toBe(14);
  expect(s.frame()).toContain('8');
});

it('断线后返回的语言不改变断线提示', async () => {
  const s = await open();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = deferred<typeof SOURCE_LANGUAGE>();
  s.instance.endpoint.language = () => pending.promise;
  s.instance.push('session/config/changed', {});
  s.instance.drop();
  await settle();
  const first = s.lines()[0];
  pending.resolve({ ...SOURCE_LANGUAGE, chain: ['en'] });
  await settle();
  expect(s.lines()[0]).toBe(first);
});

it('语言暂时不可用时仍按最后取到的语言显示', async () => {
  const instance = scriptedInstance();
  instance.endpoint.language = async () => ({ ...SOURCE_LANGUAGE, chain: ['en'] });
  const s = await open(instance);
  const first = s.lines()[0];
  instance.endpoint.language = async () => undefined;
  instance.push('session/config/changed', {});
  await settle();
  expect(s.lines()[0]).toBe(first);
});

it('窄屏帮助页折行后仍能读到翻页提示的后半句', async () => {
  const s = await open(scriptedInstance(), 24, 40);
  await s.ctrl('g');
  await s.key('end');
  expect(
    s
      .lines()
      .map(line => line.trim())
      .join(''),
  ).toContain('选择和复制用终端原生操作');
});

it('时间线将正文、昵称和附件名里的控制字符画成可见文字', async () => {
  const s = await open();
  await s.say('开始');
  s.instance.push('item/completed', {
    sessionId: 's1',
    epoch: 'e1',
    seq: 1,
    item: {
      ...said('u', '甲\r乙\n第二行\u202e'),
      kind: 'user-message',
      speaker: { owner: false, nickname: '名\x1b[2J\n字' },
      attachments: [{ kind: 'file', name: '附\x07件' }],
    },
  });
  await settle();
  expect(s.frame()).toContain('甲\\x0D乙');
  expect(s.frame()).toContain('第二行⟨U+202E⟩');
  expect(s.frame()).toContain('名\\x1B[2J\\x0A字');
  expect(s.frame()).toContain('附\\x07件');
});

it.each([10, 20, 24])('48 列下昵称占 %i 个汉字，正文按首行余宽和续行宽度完整折行', async n => {
  const s = await open(scriptedInstance(), 24, 48);
  await s.say('开始');
  s.instance.push('item/completed', {
    sessionId: 's1',
    epoch: 'e1',
    seq: 1,
    item: {
      ...said('u', n === 24 ? '正文应可见' : `正文应可见${'甲'.repeat(5)}X${'甲'.repeat(17)}\n末行`),
      kind: 'user-message',
      speaker: { owner: false, nickname: '长'.repeat(n) },
    },
  });
  await settle();
  const first = s.lines().find(line => line.includes('长'))!;
  if (n === 10) expect(first).toContain(`正文应可见${'甲'.repeat(5)}X`);
  else expect(first).not.toContain('正');
  expect(s.frame()).toContain('正文应可见');
  if (n !== 24) {
    expect(s.frame().match(/甲/g)).toHaveLength(22);
    expect(s.frame()).toContain('│ 末行');
  }
});

it.each(['', '\x1b[20'])('粘贴中断在正文或结束标记中间时一次 Ctrl+C 就关闭连接、复原终端并退出（%j）', async tail => {
  const s = await open();
  await s.write(`\x1b[200~abc${tail}`);
  await s.write('\x03');
  expect(s.instance.live()).toBe(0);
  expect(await s.exited).toBe(0);
  expect(s.tty.writes.join('')).toContain('\x1b[?1049l');
  expect(s.tty.input.listenerCount('end')).toBe(0);
});

it('制表位从终端第一列起每八列一个，移动光标不改变对齐和发出的内容', async () => {
  const s = await open();
  const text = '甲\t乙\t丙\nA\tB';
  await s.write(`\x1b[200~${text}\x1b[201~`);
  expect(s.frame()).toContain('甲       乙      丙');
  expect(s.frame()).toMatch(/A {8}B +│/);
  expect(s.tty.writes.at(-1)).toContain(';18H');
  await s.key('left');
  await s.key('left');
  expect(s.frame()).toContain('A        B');
  expect(s.tty.writes.at(-1)).toContain(';9H');
  await s.key('return');
  expect(s.instance.called('turn/send')[0].params.content).toBe(text);
});

const waitForOther =
  (pending: Promise<void>) =>
  ({ sessionId }: Record<string, unknown>) =>
    sessionId === 'other' ? pending : { epoch: 'e1', seq: 0, items: [] };

it.each(['已连接', '正在重连'])('%s时首句新建的会话订阅被拒，逐条报告失败，下一次输入才另建会话', async status => {
  const snapshot = deferred();
  let listed: ReturnType<typeof deferred<{ tasks: [] }>> | undefined;
  const instance = scriptedInstance({
    'background/list': () => listed?.promise ?? { tasks: [] },
    'session/create': () => ({ session: { id: `s${instance.called('session/create').length}` } }),
    'session/subscribe': () =>
      instance.called('session/create').length === 1 ? snapshot.promise : { epoch: 'e1', seq: 0, items: [] },
  });
  const s = await open(instance);
  if (status === '正在重连') {
    listed = deferred();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    instance.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(instance.called('background/list')).toHaveLength(2);
  }
  await s.say('请先读说明');
  await s.say('按说明执行');
  await s.say('汇报结果');
  snapshot.reject(new RequestFailed('会话已删除', 'not-found'));
  await settle();
  expect(s.lines()[0]).toContain(status);
  expect(instance.called('session/create')).toHaveLength(1);
  expect(instance.called('turn/send')).toEqual([]);
  expect(s.frame()).toContain('没能订上会话 s1：会话已删除');
  expect(s.lines().filter(line => line.includes('这一行没有发出：会话已删除'))).toHaveLength(3);
  listed?.resolve({ tasks: [] });
  await s.say('下一句');
  expect(s.lines()[0]).toContain('已连接');
  expect(instance.called('turn/send').map(r => r.params)).toEqual([{ sessionId: 's2', content: '下一句' }]);
});

it('手动切换被拒时逐条报告等待中的消息，只有拒绝后输入的话才新建会话', async () => {
  const snapshot = deferred();
  const s = await open(scriptedInstance({ 'session/subscribe': waitForOther(snapshot.promise) }));
  await s.say('/resume other');
  await s.say('继续上次的计划');
  await s.say('再列出进度');
  snapshot.reject(new RequestFailed('会话已删除', 'not-found'));
  await settle();
  expect(s.instance.called('session/create')).toEqual([]);
  expect(s.instance.called('turn/send')).toEqual([]);
  expect(s.frame()).toContain('没能订上会话 other：会话已删除');
  expect(s.lines().filter(line => line.includes('这一行没有发出：会话已删除'))).toHaveLength(2);
  await s.say('下一句');
  expect(s.instance.called('turn/send').map(r => r.params)).toEqual([{ sessionId: 's1', content: '下一句' }]);
});

it('等待切换快照时断线，提示未订上，重连时不把未确认的目标当成当前会话', async () => {
  const gate = deferred();
  const s = await open(
    scriptedInstance({
      'session/subscribe': waitForOther(gate.promise),
    }),
  );
  await s.say('开始');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await s.say('/resume other');
  await s.say('等快照');
  s.instance.drop();
  await settle();
  expect(s.frame()).toContain('没能订上会话 other：没有连上 Aalis');
  expect(s.frame()).toContain('这一行没有发出：没有连上 Aalis');
  await vi.advanceTimersByTimeAsync(1001);
  await settle();
  expect(s.instance.called('session/subscribe')).toHaveLength(2);
  await s.say('下一句');
  expect(s.instance.called('session/create')).toHaveLength(2);
});

it.each(['/new', '/resume other'])('等待上一句回执后执行 %s，退订时清掉屏幕上的会话内容', async command => {
  const gate = deferred();
  const next = deferred();
  const s = await open(
    scriptedInstance({
      'turn/send': () => gate.promise,
      'session/subscribe': waitForOther(next.promise),
    }),
  );
  await s.say('开始');
  s.instance.push('item/completed', { sessionId: 's1', epoch: 'e1', seq: 1, item: said('a', '会话正文') });
  await s.say(command);
  expect(s.frame()).toContain('会话正文');
  gate.resolve();
  await settle();
  expect(s.instance.called('session/unsubscribe')).toHaveLength(1);
  expect(s.frame()).not.toContain('会话正文');
});

it('重连期间提交的消息在当前会话快照返回后才发送', async () => {
  const list = deferred<unknown>();
  const snapshot = deferred<unknown>();
  let reconnect = false;
  const s = await open(
    scriptedInstance({
      'background/list': () => (reconnect ? list.promise : { tasks: [] }),
      'session/subscribe': () => (reconnect ? snapshot.promise : { epoch: 'e1', seq: 0, items: [] }),
    }),
  );
  await s.say('第一句');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  reconnect = true;
  s.instance.drop();
  await vi.advanceTimersByTimeAsync(1001);
  await settle();
  expect(s.instance.connects()).toBe(2);
  await s.say('第二句');
  expect(s.instance.called('turn/send')).toHaveLength(1);
  list.resolve({ tasks: [] });
  await settle();
  expect(s.instance.called('session/subscribe')).toHaveLength(2);
  expect(s.instance.called('turn/send')).toHaveLength(1);
  snapshot.resolve({ epoch: 'e2', seq: 0, items: [] });
  await settle();
  expect(s.instance.called('turn/send').map(r => r.params.content)).toEqual(['第一句', '第二句']);
});

const OWNER = { platform: 'webui', userId: 'console', owner: true };
const MEMBER = { platform: 'onebot', userId: '30001', nickname: '<群\n友>', owner: false };
const card = (id: string) => ({
  id,
  sessionId: 'session-0000aaaa',
  tool: 'custom_tool_update',
  approver: 'owner',
  contentHash: id,
  options: ['approve', 'approve-turn', 'deny'],
  reason: '说明',
  facts: { params: {} },
});

it.each(['pwd', '首行\n中间\n末行'])('40 列 14 行的英文审批卡保留三行事实和全部应答项，命令为 %s', async command => {
  const s = await openEnglish(14);
  s.instance.push('approval/requested', {
    approval: { ...card('a'), tool: 'exec', sessionId: 's1', reason: 'build', facts: { command, params: {} } },
  });
  await settle();
  expect(s.lines()).toHaveLength(14);
  expect(s.frame()).toContain('only the owner');
  expect(s.frame()).toMatch(command === 'pwd' ? /build.*pwd/s : /3 lines omitted.*末行/s);
  expect(s.lines().filter(line => /^│.*│$/.test(line))).toHaveLength(6);
  expect(s.frame()).toMatch(/Approve\s+Approve for this turn.*Deny/s);
  expect(s.frame()).not.toContain('Enter confirm');
});

it('应答项译文各占一行时仍显示三项、审批人、原因和命令', async () => {
  const turn = 'Approve all requests for this turn';
  const instance = scriptedInstance({}, () => ({
    chain: ['fr', 'en'],
    packs: new Map([
      ['@aalis/cli', new Map([['approveTurn', [{ language: 'fr', text: turn, from: fingerprint('这一轮都批') }]]])],
    ]),
  }));
  const s = await open(instance, 14, 40);
  instance.push('approval/requested', { approval: { ...card('a'), facts: { command: 'pwd', params: {} } } });
  await settle();
  expect(s.lines()).toHaveLength(14);
  for (const t of ['only the owner', '说明', 'pwd', turn, /│ +Approve +│/, /│ +Deny +│/]) expect(s.frame()).toMatch(t);
});

it.each([14, 15, 24])('英文审批卡在 40 列 %i 行下始终显示选中的那一项，回车提交该项', async rows => {
  const s = await openEnglish(rows);
  s.instance.push('approval/requested', { approval: card('a') });
  await settle();
  await s.key('right');
  expect(s.frame()).toContain('❯ Deny');
  expect(s.frame()).toContain('only the owner');
  expect(s.frame()).toContain('说明');
  expect(s.frame().includes('Ctrl+N deny')).toBe(rows >= 15);
  await s.key('left');
  expect(s.frame()).toContain('❯ Approve for this turn');
  await s.key('left');
  expect(s.frame()).toMatch(/❯ Approve\s+(?:Approve for this turn|│)/);
  expect(s.lines()).toHaveLength(rows);
  await s.key('right');
  await s.key('right');
  await s.key('return');
  expect(s.instance.called('approval/respond')[0].params.decision).toBe('deny');
});

it('审批结算到下一帧之间按快捷键不应答，下一帧只应答画出的卡片', async () => {
  const s = await open(scriptedInstance(), 24, 48);
  for (const id of ['a', 'b']) s.instance.push('approval/requested', { approval: card(id) });
  await settle();
  expect(s.frame()).toMatch(/custom.*会话 sess.*还有 1 张/);
  s.instance.push('approval/settled', { approvalId: 'a', state: 'denied', source: 'answer', at: 0 });
  await s.ctrl('y');
  expect(s.instance.called('approval/respond')).toEqual([]);
  await s.ctrl('n');
  expect(s.instance.called('approval/respond').map(r => r.params)).toEqual([
    { approvalId: 'b', contentHash: 'b', decision: 'deny' },
  ]);
});

it('已显示的卡片被替换时丢弃过期按键和迟到的应答错误', async () => {
  const reply = deferred();
  const s = await open(scriptedInstance({ 'approval/respond': () => reply.promise }));
  const push = (hash: string) =>
    s.instance.push('approval/requested', { approval: { ...card('a'), contentHash: hash, reason: hash } });
  push('第一版');
  await s.ctrl('y');
  expect(s.instance.called('approval/respond')).toHaveLength(0);
  await s.ctrl('y');
  push('第二版');
  await s.ctrl('n');
  expect(s.instance.called('approval/respond')).toHaveLength(1);
  reply.reject(new RequestFailed('应答已失效'));
  await settle();
  expect(s.frame()).toContain('第二版');
  expect(s.frame()).not.toContain('应答已失效');
});

it.each([
  ['卡片显示期间开始', true, false, '草稿'],
  ['卡片显示期间结束', false, true, '草稿'],
  ['卡片只在中途出现', false, false, '草稿甲乙'],
] as const)('粘贴时%s，按粘贴边界决定是否写入草稿', async (_, atStart, atEnd, expected) => {
  const s = await open();
  await s.type('草稿');
  if (!atStart) await s.write('\x1b[200~甲');
  s.instance.push('approval/requested', { approval: card('a') });
  await s.shown('custom_tool_update');
  if (atStart) await s.write('\x1b[200~甲');
  if (atEnd) await s.write('乙\x1b[201~');
  s.instance.push('approval/settled', { approvalId: 'a', state: 'denied', source: 'answer', at: 0 });
  await settle();
  if (!atEnd) await s.write('乙\x1b[201~');
  await s.key('return');
  expect(s.instance.called('turn/send')[0].params.content).toBe(expected);
});

it.each([
  [{ state: 'approved', source: 'answer' }, '已批准'],
  [{ state: 'approved', source: 'answer', forTurn: true, by: OWNER }, '已批准，这一轮都批'],
  [{ state: 'approved', source: 'answer', forTurn: true, by: MEMBER }, '已批准，这一轮都批，<群\\x0A友>'],
  [{ state: 'denied', source: 'answer', by: OWNER }, '已拒绝'],
  [{ state: 'denied', source: 'answer', by: { ...MEMBER, nickname: undefined } }, '已拒绝，30001'],
  [{ state: 'denied', source: 'answer', by: { platform: 'onebot', owner: false } }, '已拒绝，onebot'],
  [{ state: 'denied', source: 'unqualified', by: MEMBER }, '已按拒绝，要的人自己批不了'],
  [{ state: 'expired', source: 'absent' }, '已按拒绝，没人在场'],
  [{ state: 'denied', source: 'subtask' }, '已按拒绝，子会话里不出审批卡'],
  [{ state: 'expired', source: 'timeout' }, '已按拒绝，等待超时'],
  [{ state: 'denied', source: 'next-message' }, '已按拒绝，卡在等时来了别的消息'],
  [{ state: 'cancelled', source: 'settings-changed' }, '已撤销，会话的档位、审批设置或权限变了'],
  [{ state: 'cancelled', source: 'turn-ended' }, '已撤销，回合已结束'],
  [{ state: 'cancelled', source: 'shutdown' }, '已撤销，审批服务已停止'],
])('审批结算后聊天区留一行：有人答的写结果，不是 owner 的写出是谁；别的写原因（$1）', async (settlement, line) => {
  const s = await open();
  s.instance.push('approval/requested', { approval: card('a') });
  await settle();
  s.instance.push('approval/settled', { approvalId: 'a', at: 0, ...settlement });
  await settle();
  expect(
    s.lines().filter(text => text.endsWith(` 审批 custom_tool_update：${line}`)),
    s.frame(),
  ).toHaveLength(1);
});

it('最后一张卡结算到画面刷新之间按回车不会发送草稿', async () => {
  const s = await open();
  await s.type('草稿');
  s.instance.push('approval/requested', { approval: card('a') });
  await settle();
  s.instance.push('approval/settled', { approvalId: 'a', state: 'approved', source: 'answer', at: 0 });
  await s.key('return');
  expect(s.instance.called('turn/send')).toEqual([]);
  expect(s.frame()).toContain('草稿');
});

it('队尾增加或结算其他审批，不清掉当前卡片上的选择', async () => {
  const s = await open();
  s.instance.push('approval/requested', { approval: card('a') });
  await settle();
  await s.key('left');
  s.instance.push('approval/requested', { approval: card('b') });
  s.instance.push('approval/settled', { approvalId: 'b', state: 'denied', source: 'answer', at: 0 });
  await s.key('return');
  expect(s.instance.called('approval/respond').map(r => r.params.approvalId)).toEqual(['a']);
});

it('断线撤卡到刷新之间的回车不发送草稿，按键仍可退出', async () => {
  const s = await open();
  await s.type('草稿');
  s.instance.push('approval/requested', { approval: card('a') });
  await settle();
  s.instance.drop();
  await s.key('return');
  expect(s.frame()).toContain('草稿');
  expect(await s.exit()).toBe(0);
});

it('移动到末尾再前移并删除字符，光标位置与提交内容一致', async () => {
  const s = await open();
  await s.type('甲乙丙');
  for (const key of ['home', 'end', 'left', 'left', 'right', 'delete', 'return']) await s.key(key);
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲乙');
});

it('窄窗里保留超长译文折行的尾词和审批卡的排队张数', async () => {
  const instance = scriptedInstance({}, () => ({
    chain: ['fr'],
    packs: new Map([
      [
        '@aalis/cli',
        new Map([
          ['helpChat', [{ language: 'fr', text: `${'x'.repeat(26)} fin`, from: fingerprint('聊天与指令输入') }]],
          [
            'cardHeading',
            [{ language: 'fr', text: 'Confirmation de la demande en attente', from: fingerprint('需要批准') }],
          ],
        ]),
      ],
    ]),
  }));
  const s = await open(instance, 24, 40);
  await s.ctrl('g');
  expect(s.frame()).toContain('xx fin');
  for (const id of ['a', 'b']) instance.push('approval/requested', { approval: card(id) });
  await settle();
  expect(s.frame()).toContain('Confirmation');
  expect(s.frame()).toContain('1 more');
});
