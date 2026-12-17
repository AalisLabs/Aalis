import { afterEach, describe, expect, it } from 'vitest';
import { scriptedInstance, settle, terminalOn } from '../fixtures/terminal.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 输入框里按 Tab 补全指令名：光标前的文字是某条指令写法的开头时才补。候选是会话服务 commands/list 给的（前缀加名字，分组指令的
// 各级空格隔开，被压住的层写成名字加短 hash），加终端自己处理的三条指令；没有会话时只有后者。只有一个对得上补成它加一个空格；
// 几个对得上补到它们共同的开头，已经是时在输入行下面列出它们，不改输入；对不上时撤下候选，输入不变。
// 实例是照会话协议回应的替身，终端是假 TTY
// ════════════════════════════════════════════════════════════

const listing = (prefix: string, names: string[]) => ({
  prefix,
  commands: names.map(name => ({ name, summary: `<${name} 的说明>` })),
});
const LISTING = listing('/', ['help', 'history', 'memory clear', 'memory list', 'ping', 'ping_a1b2c3']);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 起终端，commands/list 按 reply 回；session 为真时先说一句，建出会话 s1 */
async function setup(
  reply: () => unknown = () => LISTING,
  { session = true, rows = 30, columns = 100 }: { session?: boolean; rows?: number; columns?: number } = {},
) {
  const instance = scriptedInstance({ 'commands/list': reply });
  const term = await terminalOn(async () => instance.endpoint, { rows, columns });
  cleanups.push(() => term.exit());
  if (session) {
    await term.say('<建会话>');
    await settle();
  }
  /** 按 Tab：终端送来的是制表符 */
  const tab = async () => {
    term.tty.input.emit('keypress', '\t', { name: 'tab', sequence: '\t' });
    await settle();
  };
  /** 输入框的第一行在帧里的位置 */
  const inputRow = () => term.lines().findIndex(line => line.startsWith('│❯ You'));
  /** 输入框里的字（提示符之后，行尾空白看不到） */
  const input = () =>
    term
      .lines()
      [inputRow()].replace(/^│❯ You /, '')
      .replace(/\s*│$/, '');
  /** 输入行下面那一行框里的字；下面是框的底边时为 undefined */
  const below = () =>
    term
      .lines()
      [inputRow() + 1].match(/^│(.*)│$/)?.[1]
      .trim();
  return { ...term, instance, tab, inputRow, input, below };
}

describe('输入框的 Tab 补全指令名', () => {
  it('只有一个对得上：补成完整的写法加一个空格，光标在空格之后；列表按这个会话现取', async () => {
    const term = await setup();
    await term.type('/hi');
    await term.tab();
    await term.type('x');
    expect(term.input()).toBe('/history x');
    expect(term.instance.called('commands/list').map(r => r.params)).toEqual([{ sessionId: 's1' }]);
  });

  it('几个对得上：补到它们共同的开头，不列出候选', async () => {
    const term = await setup();
    await term.type('/p');
    await term.tab();
    expect(term.input()).toBe('/ping');
    expect(term.below()).toBeUndefined();
  });

  it('已经是共同的开头时再按：在输入行下面列出候选，输入不变', async () => {
    const term = await setup();
    await term.type('/p');
    await term.tab();
    await term.tab();
    expect(term.input()).toBe('/ping');
    expect(term.below()).toBe('/ping  /ping_a1b2c3');
    await term.type('x');
    expect(term.input(), '光标没动').toBe('/pingx');
  });

  it('列出的候选只在输入与光标还是列出时的样子时显示：打字、移光标就不显示，交出这一行之后不再出现', async () => {
    const term = await setup();
    await term.type('/ping');
    await term.tab();
    expect(term.below()).toBe('/ping  /ping_a1b2c3');
    await term.key('left');
    expect(term.below(), '移了光标').toBeUndefined();
    await term.key('right');
    await term.type('_');
    expect(term.below(), '打了字').toBeUndefined();
    await term.key('left');
    expect(term.below(), '光标回到原处，字不一样').toBeUndefined();
    await term.key('right');
    await term.key('backspace');
    await term.tab();
    expect(term.below()).toBe('/ping  /ping_a1b2c3');
    await term.key('return');
    await settle();
    await term.type('/ping');
    expect(term.below(), '交出之后打出同样的字').toBeUndefined();
  });

  it('光标后面还有字：补光标前的，光标后的字原样留在后面，光标停在补上的之后', async () => {
    const term = await setup();
    await term.type('/hisx');
    await term.key('left');
    await term.tab();
    await term.type('y');
    expect(term.input()).toBe('/history yx');
  });

  it('列出的候选按写法排，终端自己的与实例的排在一起', async () => {
    const term = await setup();
    await term.type('/');
    await term.tab();
    expect(term.below()).toBe(
      '/continue  /help  /history  /memory clear  /memory list  /new  /ping  /ping_a1b2c3  /resume',
    );
  });

  it('一个都对不上：输入不变，不列出', async () => {
    const term = await setup();
    await term.type('/zz');
    await term.tab();
    expect(term.input()).toBe('/zz');
    expect(term.below()).toBeUndefined();
  });

  it('再次按 Tab 时按这次取回的指令列候选，没有匹配项就撤下候选，保留输入', async () => {
    let names = ['hello', 'helper'];
    const term = await setup(() => listing('/', names));
    await term.type('/hel');
    await term.tab();
    expect(term.below()).toBe('/hello  /helper');
    names = ['help', 'helm'];
    await term.tab();
    expect(term.below()).toBe('/helm  /help');
    names = [];
    await term.tab();
    expect(term.instance.called('commands/list')).toHaveLength(3);
    expect(term.below()).toBeUndefined();
    expect(term.input()).toBe('/hel');
  });

  it('补成唯一匹配项后，删回输入的前缀也不再显示已下线的候选', async () => {
    const names = ['help', 'hello'];
    const term = await setup(() => listing('/', names));
    await term.type('/hel');
    await term.tab();
    expect(term.below()).toBe('/hello  /help');
    names.pop();
    await term.tab();
    expect(term.input()).toBe('/help');
    await term.key('backspace');
    await term.key('backspace');
    expect(term.input()).toBe('/hel');
    expect(term.below()).toBeUndefined();
  });

  it('光标前的文字不是指令写法的开头（参数里、句中、空的输入框）：照旧什么都不做', async () => {
    const term = await setup();
    for (const text of ['/help me', '你好 /he', '/history ']) {
      await term.type(text);
      await term.tab();
      expect(term.input()).toBe(text.trimEnd());
      expect(term.below()).toBeUndefined();
      await term.type('x');
      expect(term.input(), '光标没动').toBe(`${text}x`);
      await term.key('return');
      await settle();
    }
    await term.tab();
    expect(term.input(), '空的输入框').toBe('');
    expect(term.below()).toBeUndefined();
  });

  it('终端自己的指令也补得出；还没有会话时只有它们，不向实例取', async () => {
    const term = await setup(undefined, { session: false });
    await term.type('/con');
    await term.tab();
    await term.type('x');
    expect(term.input()).toBe('/continue x');
    expect(term.instance.called('commands/list')).toEqual([]);
  });

  it('实例登记了与终端同名的指令：只算一个', async () => {
    const term = await setup(() => listing('/', ['new', 'news']));
    await term.type('/new');
    await term.tab();
    expect(term.below()).toBe('/new  /news');
  });

  it('取不到列表（没有指令服务）：只有终端自己的指令', async () => {
    const term = await setup(() => {
      throw new Error('<没有指令服务>');
    });
    await term.type('/res');
    await term.tab();
    await term.type('x');
    expect(term.input()).toBe('/resume x');
  });

  it('名字加短 hash 的写法与别的前缀：照 commands/list 给的写法补', async () => {
    const term = await setup(() => listing('#', ['ping', 'ping_a1b2c3']));
    await term.type('#ping_');
    await term.tab();
    await term.type('x');
    expect(term.input()).toBe('#ping_a1b2c3 x');
  });

  it('分组指令的名字各级空格隔开：整段照写法补，后面一级同样补得出', async () => {
    const term = await setup();
    await term.type('/me');
    await term.tab();
    await term.tab();
    expect(term.below()).toBe('/memory clear  /memory list');
    await term.type('c');
    expect(term.input()).toBe('/memory c');
    await term.tab();
    await term.type('x');
    expect(term.input()).toBe('/memory clear x');
  });

  it('排队切换的会话已生效时，丢弃原会话的补全结果，原样发出输入', async () => {
    const sent = deferred();
    const commands = deferred<typeof LISTING>();
    const instance = scriptedInstance({ 'turn/send': () => sent.promise, 'commands/list': () => commands.promise });
    const term = await terminalOn(async () => instance.endpoint);
    cleanups.push(() => term.exit());
    await term.say('第一句');
    await term.say('/resume other');
    await term.type('/proj');
    await term.key('tab');
    expect(instance.called('commands/list')[0].params.sessionId).toBe('s1');
    sent.resolve();
    await settle();
    expect(instance.called('session/subscribe').at(-1)?.params.sessionId).toBe('other');
    commands.resolve(listing('/', ['project_old']));
    await settle();
    await term.key('return');
    expect(instance.called('turn/send').at(-1)?.params).toEqual({ sessionId: 'other', content: '/proj' });
  });

  it('取回之前输入或光标变了：这一次 Tab 作罢', async () => {
    let release = () => {};
    const term = await setup(
      () =>
        new Promise(resolve => {
          release = () => resolve(LISTING);
        }),
    );
    await term.type('/hi');
    await term.tab();
    await term.type('s');
    await term.key('left');
    release();
    await settle();
    expect(term.input(), '改了字，光标还在原处').toBe('/his');
    await term.key('end');
    await term.key('backspace');
    await term.tab();
    await term.key('left');
    release();
    await settle();
    await term.type('x');
    expect(term.input(), '字没变，移了光标').toBe('/hxi');
  });

  describe('候选一行排几个、最多几行', () => {
    const names = Array.from({ length: 30 }, (_, i) => `/cmd-${String(i + 1).padStart(2, '0')}`);
    /** 框里的一行候选：缩进到输入的那一列；42 列宽时框内 40 列，提示符占 6 列，余下 34 列刚好排四个 */
    const row = (from: number) => new RegExp(`^│ {6}${names.slice(from, from + 4).join('  ')}\\s*│$`);
    const open = async (rows: number) => {
      const term = await setup(
        () =>
          listing(
            '/',
            names.map(name => name.slice(1)),
          ),
        { rows, columns: 42 },
      );
      await term.type('/cmd-');
      await term.tab();
      return term.lines();
    };

    it('放不下时：一个候选不拆到两行，正文至少留 3 行，末行写明省略了多少行', async () => {
      const lines = await open(14);
      expect(lines).toHaveLength(14);
      expect(lines[0]).toContain('Aalis');
      expect(lines.slice(6, 13)).toEqual([
        expect.stringMatching(/^│❯ You \/cmd-\s*│$/),
        expect.stringMatching(row(0)),
        expect.stringMatching(row(4)),
        expect.stringMatching(row(8)),
        expect.stringMatching(row(12)),
        expect.stringMatching(/^│ {6}…（省略 4 行）…\s*│$/),
        expect.stringMatching(/^╰─+╯$/),
      ]);
    });

    it('刚好放得下时全列出', async () => {
      const lines = await open(17);
      expect(lines).toHaveLength(17);
      expect(lines.slice(7, 16)).toEqual([
        ...[0, 4, 8, 12, 16, 20, 24, 28].map(from => expect.stringMatching(row(from))),
        expect.stringMatching(/^╰─+╯$/),
      ]);
    });

    it('输入占满了地方：一行也放不下时不列，终端高了再列', async () => {
      const term = await setup(undefined, { rows: 16 });
      await term.type('/ping');
      for (let i = 0; i < 7; i++) {
        // Ctrl+J：终端发来的是 \n
        term.tty.input.write('\n');
        await settle();
        await term.type('x');
      }
      await term.key('home');
      for (let i = 0; i < 5; i++) await term.key('right');
      await term.tab();
      expect(term.lines()).toHaveLength(16);
      expect(term.frame()).not.toContain('/ping_a1b2c3');
      expect(term.frame()).not.toContain('省略');
      term.tty.output.rows = 17;
      term.tty.output.emit('resize');
      await settle();
      expect(term.lines()).toHaveLength(17);
      expect(term.lines()[term.inputRow() + 8]).toMatch(/^│ {6}\/ping {2}\/ping_a1b2c3\s*│$/);
    });
  });

  it('帮助页的编辑一节写着 Tab', async () => {
    const term = await setup(undefined, { session: false });
    await term.ctrl('g');
    expect(term.frame()).toMatch(/Tab\s+补全指令名/);
  });
});

it.each(['左右移动', '增删', '首尾移动', '原位按 End'])('补全期间%s，只有输入和光标都没变过才补', async action => {
  const gate = deferred<unknown>();
  const term = await setup(() => gate.promise);
  await term.type('/fox');
  await term.tab();
  if (action === '左右移动') {
    await term.key('left');
    await term.key('right');
  }
  if (action === '增删') {
    await term.type('y');
    await term.key('backspace');
  }
  if (action === '首尾移动') await term.key('home');
  if (action === '首尾移动' || action === '原位按 End') await term.key('end');
  gate.resolve(listing('/', ['foxy']));
  await settle();
  expect(term.input()).toBe(action === '原位按 End' ? '/foxy' : '/fox');
});

it('三个候选在共同开头之后分叉，补全到分叉处', async () => {
  const term = await setup(() => listing('/', ['bluebird', 'bluebell', 'bluejay']));
  await term.type('/bl');
  await term.tab();
  expect(term.input()).toBe('/blue');
});

it('等待补全期间在原位向后删除，光标没动也不补', async () => {
  const gate = deferred<unknown>();
  const term = await setup(() => gate.promise);
  await term.type('/fox!');
  await term.key('left');
  await term.tab();
  await term.key('delete');
  gate.resolve(listing('/', ['foxy']));
  await settle();
  expect(term.input()).toBe('/fox');
});
