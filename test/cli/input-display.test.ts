import { expect, it, onTestFinished, vi } from 'vitest';
import { runTerminal } from '../../packages/cli/src/client.js';
import { SOURCE_LANGUAGE } from '../../packages/cli/src/language.js';
import { RequestFailed } from '../../packages/cli/src/session-view.js';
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

it('退格删除一个增补平面汉字后不发送半个代理对', async () => {
  const s = await open();
  await s.write('甲𠮷\x7f乙\r');
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲乙');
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

it('终端用 CSI u 编码 Shift+Enter 时按换行处理', async () => {
  const s = await open();
  await s.write('甲\x1b[13;2u乙\r');
  expect(s.instance.called('turn/send')[0].params.content).toBe('甲\n乙');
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
