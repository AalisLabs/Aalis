import { App, definePlugin, type Logger, provide } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { hashedName, type OperationPolicy, thresholdRank } from '../../packages/api-authority/src/index.js';
import { type BoundCommands, commands } from '../../packages/api-commands/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { ref } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 简易 logger（仅 child + 几个等级，足以驱动 CommandRegistry）
function makeLogger(warns?: string[]): Logger {
  const noop = () => undefined;
  const l: Logger = {
    debug: noop,
    info: noop,
    warn: warns ? (message: string) => void warns.push(message) : noop,
    error: noop,
    child: () => l,
  } as unknown as Logger;
  return l;
}

function input(args: string[]) {
  return { sessionId: 's', platform: 'test', people: [], args, raw: args.join(' ') };
}

/** 一行指令经 parseCommand 拆好再执行：raw 与 args 出自同一行；回复取原文 */
async function runLine(r: CommandRegistry, line: string) {
  const parsed = r.parseCommand(line);
  if (!parsed) throw new Error(`不是指令: ${line}`);
  return toSource(
    await r.run(parsed.name, { sessionId: 's', platform: 'test', people: [], args: parsed.args, raw: parsed.raw }),
  );
}

/**
 * 注册表，挂上放行守卫代替 plugin-authority：这里测的是解析与登记，不是鉴权（没有守卫时没写声明的指令只有 owner、要确认，
 * 一律被拒）。测权限声明的用例看的是生效的声明，或自己换上守卫
 */
function openRegistry(...args: ConstructorParameters<typeof CommandRegistry>): CommandRegistry {
  const r = new CommandRegistry(...args);
  r.setExecutionGuard(async () => ({ ok: true }));
  return r;
}

/**
 * 指令随激活撤回：宿主提供注册表，插件经 `commands` 门面登记，卸载走 `plugins.unload`。
 * 门面把声明挂在这次激活的 id 上，撤回时只摘自己那一层。
 */
async function withCmdApp(
  run: (api: {
    r: CommandRegistry;
    load: (id: string, register: (bound: BoundCommands) => void) => Promise<void>;
    unload: (id: string) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const app = new App({ logger: silentLogger() });
  const r = openRegistry(makeLogger(), ref(), ref());
  app.bind({ provide }).provide.use(commands, r);
  const load = async (id: string, register: (bound: BoundCommands) => void): Promise<void> => {
    await app.plugins.register(
      definePlugin({
        name: id,
        uses: { commands },
        apply({ commands: bound }) {
          register(bound.use);
        },
      }),
    );
    const state = app.plugins.getPlugin(id)?.state;
    if (state !== 'active') throw new Error(`插件 "${id}" 未激活（state=${state}）`);
  };
  const unload = async (id: string): Promise<void> => {
    await app.plugins.unload(id);
  };
  try {
    await run({ r, load, unload });
  } finally {
    await app.stop();
  }
}

describe('commands v2 — 链式 builder', () => {
  it('注册顶层命令并执行', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('hello', '打招呼').action(async () => 'hi');
    expect(toSource(await r.run('hello', input([])))).toBe('hi');
  });

  it('内联 DSL 解析位置参数（required / optional / text）', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('echo <a:string> [b:text]', '回声').action(
      async (_argv, a, b) => `${a as string}|${(b as string) ?? ''}`,
    );
    expect(toSource(await r.run('echo', input(['foo'])))).toBe('foo|');
    expect(toSource(await r.run('echo', input(['foo', 'bar', 'baz'])))).toBe('foo|bar baz');
    // 缺少必填位置参数
    expect(toSource(await r.run('echo', input([])))).toMatch(/缺少必填参数/);
  });

  it('option 三种语法：boolean flag / 必带值 / 可选值', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('demo', '示例')
      .option('verbose', '-v', { description: 'flag' })
      .option('page', '-p <page:number>', { description: '页码' })
      .option('greedy', '-g [name:string]', { description: '可选值' })
      .action(async argv => JSON.stringify(argv.options));
    expect(toSource(await r.run('demo', input(['-v'])))).toBe(JSON.stringify({ verbose: true }));
    expect(toSource(await r.run('demo', input(['-p', '3'])))).toBe(JSON.stringify({ page: 3 }));
    expect(toSource(await r.run('demo', input(['--page=5'])))).toBe(JSON.stringify({ page: 5 }));
    expect(toSource(await r.run('demo', input(['-g'])))).toBe(JSON.stringify({ greedy: true }));
    expect(toSource(await r.run('demo', input(['-g', 'alice'])))).toBe(JSON.stringify({ greedy: 'alice' }));
  });

  it('number 选项/参数收到非数字 → 清晰报错，不把 NaN 交给 handler', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('demo', '示例')
      .option('page', '-p <page:number>', { description: '页码' })
      .action(async argv => JSON.stringify(argv.options));
    expect(toSource(await r.run('demo', input(['-p', 'abc'])))).toMatch(/需要数字/);
    expect(toSource(await r.run('demo', input(['--page=x1'])))).toMatch(/需要数字/);
    // 合法数字仍正常
    expect(toSource(await r.run('demo', input(['-p', '7'])))).toBe(JSON.stringify({ page: 7 }));

    const r2 = openRegistry(makeLogger(), ref(), ref());
    r2.command('seek <n:number>', '跳转').action(async (_argv, n) => `n=${n}`);
    expect(toSource(await r2.run('seek', input(['notnum'])))).toMatch(/需要数字/);
    expect(toSource(await r2.run('seek', input(['42'])))).toBe('n=42');
  });

  /** level <target:string> <level:number> 与带 -p <page:number> 的 demo：都回交来的值 */
  const numberRegistry = () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('level <target:string> <level:number>', '设等级').action(
      async (_argv, target, level) => `${String(target)} ${JSON.stringify(level)}`,
    );
    r.command('demo', '示例')
      .option('page', '-p <page:number>', { description: '页码' })
      .action(async argv => JSON.stringify(argv.options));
    return r;
  };

  it('number 参数与选项敲成空的引号或只有空白：与别的不是数字的同样报需要数字，不当成 0 交给处理函数', async () => {
    const r = numberRegistry();
    expect(await runLine(r, '/level onebot:x ""')).toBe('参数 level 需要数字，收到「」');
    expect(await runLine(r, '/level onebot:x " "')).toBe('参数 level 需要数字，收到「 」');
    expect(await runLine(r, '/demo -p ""')).toBe('选项 --page 需要数字，收到「」');
    expect(await runLine(r, '/demo --page=" "')).toBe('选项 --page 需要数字，收到「 」');
  });

  it('number 参数与选项收 0、负数与小数', async () => {
    const r = numberRegistry();
    expect(await runLine(r, '/level onebot:x 0')).toBe('onebot:x 0');
    expect(await runLine(r, '/level onebot:x -1')).toBe('onebot:x -1');
    expect(await runLine(r, '/level onebot:x 2.5')).toBe('onebot:x 2.5');
    expect(await runLine(r, '/demo -p 0')).toBe(JSON.stringify({ page: 0 }));
    expect(await runLine(r, '/demo --page=-1')).toBe(JSON.stringify({ page: -1 }));
    expect(await runLine(r, '/demo -p 0.5')).toBe(JSON.stringify({ page: 0.5 }));
  });

  it('string[] 选项可重复追加', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('tag', '标签')
      .option('type', '-t <type:string[]>')
      .action(async argv => JSON.stringify(argv.options.type));
    expect(toSource(await r.run('tag', input(['-t', 'a', '-t', 'b,c'])))).toBe(JSON.stringify(['a', 'b', 'c']));
  });

  it('dot-path 子命令最长前缀解析 + 自动分组', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('profile.clear', '清除自己档案').action(async () => 'cleared');
    r.command('profile.clear.nuke', '清空所有', { policy: { level: 'owner', confirm: false } }).action(
      async () => 'nuked',
    );
    // profile 自动成为分组节点
    const profile = r.get('profile')!;
    expect(profile.isGroup).toBe(true);
    expect(profile.handler).toBeUndefined();

    expect(toSource(await r.run('profile', input(['clear'])))).toBe('cleared');
    expect(toSource(await r.run('profile', input(['clear', 'nuke'])))).toBe('nuked');
  });

  it('位置参数收完还多出来的词：不执行，按当前前缀指向 /help 下该指令的完整路径；有没有子指令、收不收位置参数都一样', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    const ran: string[] = [];
    const mark = (name: string) => async () => {
      ran.push(name);
      return name;
    };
    // 帮助只指给调用者看得见的指令：没有权限服务时看得见的是 0 级、不确认的
    const open = { policy: { level: 0, confirm: false } };
    r.command('profile.clear', '清除自己档案', open).action(mark('clear'));
    r.command('profile.clear.nuke', '清空所有', open).action(mark('nuke'));
    r.command('open <path> [mode]', '打开', open).action(mark('open'));
    r.command('halt', '停', open).action(mark('halt'));
    expect(toSource(await r.run('profile', input(['clear', 'nuk'])))).toBe(
      '未知子指令或多余参数：nuk。输入 /help profile clear 查看用法。',
    );
    expect(toSource(await r.run('open', input(['My', 'Files', 'x'])))).toBe(
      '未知子指令或多余参数：x。输入 /help open 查看用法。',
    );
    expect(toSource(await r.run('halt', input(['now'])))).toBe('未知子指令或多余参数：now。输入 /help halt 查看用法。');
    // `--` 之后的都是位置参数，多出来的同样算
    expect(toSource(await r.run('open', input(['--', '-a', '-b', '-c'])))).toBe(
      '未知子指令或多余参数：-c。输入 /help open 查看用法。',
    );
    r.prefix = '#';
    expect(toSource(await r.run('profile', input(['clear', 'me'])))).toBe(
      '未知子指令或多余参数：me。输入 #help profile clear 查看用法。',
    );
    expect(ran).toEqual([]);
  });

  it('权限声明沿点路径取最严（等级取高、确认取或），没写的节点取路径上写了的，一路都没写的只有 owner、要确认', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('a.b', '', { policy: { level: 1, confirm: false } }).action(async () => 'b');
    r.command('a.b.c', '').action(async () => 'c');
    r.command('a.b.c.d', '', { policy: { level: 0, confirm: true } }).action(async () => 'd');
    expect(r.get('a.b')!.policy).toEqual({ level: 1, confirm: false });
    expect(r.get('a.b.c')!.policy, '继承自父').toEqual({ level: 1, confirm: false });
    expect(r.get('a.b.c.d')!.policy, '等级取祖先的 1，确认取自己的').toEqual({ level: 1, confirm: true });
    r.command('x', '').action(async () => 'x');
    expect(r.get('x')!.policy).toEqual({ level: 'owner', confirm: true });
    // 生效的声明进守卫上下文
    let seen: OperationPolicy | undefined;
    r.setExecutionGuard(async ctx => {
      seen = ctx.policy;
      return { ok: true };
    });
    await r.run('a', input(['b', 'c', 'd']));
    expect(seen).toEqual({ level: 1, confirm: true });
  });

  it('guard 拒绝 → 回拒绝原因', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('shutdown', '关机', { policy: { level: 'owner', confirm: false } }).action(async () => 'bye');
    r.setExecutionGuard(async () => ({ ok: false, reason: '权限不足' }));
    expect(toSource(await r.run('shutdown', input([])))).toBe('权限不足');
  });

  it('未注册命令返回未知指令提示', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    expect(toSource(await r.run('nope', input([])))).toMatch(/未知指令/);
  });

  it('命令名段校验：非法段抛错', () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    expect(() => r.command('Bad', '')).toThrow();
    expect(() => r.command('a.B', '')).toThrow();
    expect(() => r.command('1leading', '')).toThrow();
  });

  it('parseCommand 仅识别带前缀输入', () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('hi', '').action(async () => 'hello');
    expect(r.parseCommand('/hi a b')).toEqual({ name: 'hi', args: ['a', 'b'], raw: '/hi a b' });
    expect(r.parseCommand('hi a b')).toBeNull();
    expect(r.parseCommand('  ')).toBeNull();
  });

  it('parseCommand：两种系统上双引号里的整段都是一个参数，空的引号是一个空参数，紧挨着的几段连成一个', () => {
    for (const windows of [false, true]) {
      const r = openRegistry(makeLogger(), ref(), ref(), windows);
      expect(r.parseCommand(`/hi "a b" "" c x"y z"w`), String(windows)).toEqual({
        name: 'hi',
        args: ['a b', '', 'c', 'xy zw'],
        raw: `/hi "a b" "" c x"y z"w`,
      });
    }
  });

  it.each<[rule: string, line: string, args: string[]]>([
    ['引号外的反斜杠转义下一个字符', String.raw`/hi My\ Files \"x\" a\\b \'`, ['My Files', '"x"', 'a\\b', "'"]],
    ['行尾单独的反斜杠原样', '/hi a\\', ['a\\']],
    ['单引号里全部原样', String.raw`/hi 'a\b "c" d' 'it'\''s' '' 'x\\y\"z'`, ['a\\b "c" d', "it's", '', 'x\\\\y\\"z']],
    [
      '双引号里反斜杠只转义双引号与反斜杠',
      String.raw`/hi "a\b\ c" "d\"e" "f\\g" "it's"`,
      ['a\\b\\ c', 'd"e', 'f\\g', "it's"],
    ],
  ])('parseCommand 在 macOS、Linux 上：%s', (_rule, line, args) => {
    const r = openRegistry(makeLogger(), ref(), ref(), false);
    expect(r.parseCommand(line)).toEqual({ name: 'hi', args, raw: line });
  });

  it.each<[rule: string, line: string, args: string[]]>([
    [
      '反斜杠是普通字符',
      String.raw`/hi C:\proj\x \\server\share a\ b`,
      ['C:\\proj\\x', '\\\\server\\share', 'a\\', 'b'],
    ],
    ['单引号是普通字符', "/hi 'a b' it's", ["'a", "b'", "it's"]],
    ['双引号里的反斜杠也是普通字符', String.raw`/hi "C:\My Files\x"`, ['C:\\My Files\\x']],
    [
      '紧挨在双引号前面的一串反斜杠：两个算一个，剩单的一个把那个双引号变成普通字符',
      String.raw`/hi "a\"b" "C:\dir\\" a\\\"b c\\"d e"`,
      ['a"b', 'C:\\dir\\', 'a\\"b', 'c\\d e'],
    ],
  ])('parseCommand 在 Windows 上：%s', (_rule, line, args) => {
    const r = openRegistry(makeLogger(), ref(), ref(), true);
    expect(r.parseCommand(line)).toEqual({ name: 'hi', args, raw: line });
  });

  it('引号开到行尾没闭合的一行不执行，回是哪一种引号没闭合', async () => {
    const posix = openRegistry(makeLogger(), ref(), ref(), false);
    const windows = openRegistry(makeLogger(), ref(), ref(), true);
    for (const r of [posix, windows]) r.command('hi [words:text]', '').action(async () => 'ran');
    expect(await runLine(posix, '/hi "a b')).toMatch(/^双引号没有闭合/);
    expect(await runLine(posix, "/hi it's")).toMatch(/^单引号没有闭合/);
    expect(await runLine(posix, '/hi "a b"')).toBe('ran');
    // Windows 上路径结尾的反斜杠紧挨着收尾的引号时，那个引号成了普通字符，段没有闭合
    expect(await runLine(windows, String.raw`/hi "C:\My Files\"`)).toMatch(/^双引号没有闭合/);
  });

  it('parseCommand：行尾的空白照分词规则读，不先去掉：被反斜杠转义的留着，没转义的不算参数', () => {
    const posix = openRegistry(makeLogger(), ref(), ref(), false);
    const windows = openRegistry(makeLogger(), ref(), ref(), true);
    expect(posix.parseCommand('/hi a\\  ')).toEqual({ name: 'hi', args: ['a '], raw: '/hi a\\' });
    expect(posix.parseCommand('  /hi a  ')).toEqual({ name: 'hi', args: ['a'], raw: '/hi a' });
    expect(windows.parseCommand('/hi a\\  ')).toEqual({ name: 'hi', args: ['a\\'], raw: '/hi a\\' });
  });
});

describe('余下原文的位置参数（raw）', () => {
  /** say <who:string> [words:raw]：回两个参数的 JSON */
  const sayRegistry = (windows = false) => {
    const r = openRegistry(makeLogger(), ref(), ref(), windows);
    r.command('say <who:string> [words:raw]', '', { policy: { level: 0, confirm: false } }).action(
      async (_argv, who, words) => JSON.stringify([who, words]),
    );
    return r;
  };

  it('从它的第一个词起到行尾照敲的原样交来：引号、反斜杠、换行、连着的空格与 - 开头的词都不拆、不认', async () => {
    const rest = `把 "a  b" 'c' x\\y\n第二行 -h --no -v`;
    for (const windows of [false, true]) {
      expect(await runLine(sayRegistry(windows), `/say bob ${rest}`), String(windows)).toBe(
        JSON.stringify(['bob', rest]),
      );
    }
  });

  it('它前面的位置参数照常拆，加了引号的是一个词；没有余下的话时不给', async () => {
    expect(await runLine(sayRegistry(), '/say "bob smith"   你好')).toBe(JSON.stringify(['bob smith', '你好']));
    expect(await runLine(sayRegistry(), '/say bob')).toBe(JSON.stringify(['bob', undefined]));
  });

  it('前缀后面隔了空白、指令是点路径上的子指令时照样从它的第一个词起取', async () => {
    expect(await runLine(sayRegistry(), '/ say bob 你好')).toBe(JSON.stringify(['bob', '你好']));
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('note.add [text:raw]', '', { policy: { level: 0, confirm: false } }).action(
      async (_argv, text) => `got ${text}`,
    );
    expect(await runLine(r, '/note add 一段 "话"')).toBe('got 一段 "话"');
  });

  it('引号开到行尾没闭合：开在余下的原文里的照收（开头就是也算），开在它前面的这一行不执行', async () => {
    expect(await runLine(sayRegistry(), "/say bob don't")).toBe(JSON.stringify(['bob', "don't"]));
    expect(await runLine(sayRegistry(), '/say bob "你好')).toBe(JSON.stringify(['bob', '"你好']));
    expect(await runLine(sayRegistry(), '/say "bob 你好')).toMatch(/^双引号没有闭合/);
  });

  it('-h、--help 只在余下的原文之前算要帮助', async () => {
    expect(await runLine(sayRegistry(), '/say -h')).toContain('/say <who> [words]');
    expect(await runLine(sayRegistry(), '/say bob --help')).toBe(JSON.stringify(['bob', '--help']));
  });

  it('写成必填的：没有余下的话时报缺参数，不执行', async () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    r.command('note <text:raw>', '').action(async (_argv, text) => `got ${text}`);
    expect(await runLine(r, '/note')).toMatch(/缺少必填参数/);
    expect(await runLine(r, '/note a  b')).toBe('got a  b');
  });

  it('只能写在最后，带它的指令不收选项：登记时抛错', () => {
    const r = openRegistry(makeLogger(), ref(), ref());
    expect(() => r.command('bad [a:raw] [b:string]', '')).toThrow('raw 参数只能写在最后');
    expect(() => r.command('opt [a:raw]', '').option('verbose', '-v')).toThrow('带 raw 参数的指令不收选项');
  });
});

// ════════════════════════════════════════════════════════════
// 同名指令：节点是**声明栈**，不是单值格子：同名再注册压一层，不改写别人那一层；按原名执行的权限取各层最严，
// 卸载只摘自己那一层
// ════════════════════════════════════════════════════════════

describe('同名指令（声明栈）', () => {
  const reg = () => openRegistry(makeLogger(), ref(), ref());
  const find = (r: CommandRegistry, n: string) => r.getAll().find(c => c.name === n);

  it.each([
    ['A', 'B'],
    ['B', 'A'],
  ])('位次靠前的生效：栈顶不看登记的先后，告警点名生效的与被压住的（先 %s 后 %s）', async (first, second) => {
    const warns: string[] = [];
    const r = openRegistry(makeLogger(warns), ref(), ref());
    for (const who of [first, second]) {
      r.command('ping', `${who} 的`, { pluginName: who }).action(async () => `from-${who}`);
    }
    expect(toSource(await r.run('ping', input([])))).toBe('from-A');
    expect(find(r, 'ping')?.description).toBe('A 的');
    expect(warns).toEqual([
      `指令 /ping 重名：A 的声明生效，B 的声明被压住，以 /${hashedName('ping', 'B')} 露出（生效的卸载后顶上；按原名执行时权限取各层里最严的）`,
    ]);
  });

  it.each([
    ['A', true],
    ['B', false],
  ])('不排队看栈顶那一层（跑的那一份实现）的声明：%s 声明不排队时交回 %s；没命中的不算', (declaredBy, expected) => {
    const r = reg();
    for (const who of ['A', 'B']) r.command('ping', `${who} 的`, { pluginName: who, immediate: who === declaredBy });
    expect(r.immediate('ping', [])).toBe(expected);
    expect(r.immediate('nope', [])).toBe(false);
  });

  it('同一位次的两层：后登记的生效', async () => {
    const r = reg();
    r.command('ping', '第一次', { pluginName: 'A' }).action(async () => 'first');
    r.command('ping', '第二次', { pluginName: 'A' }).action(async () => 'second');
    expect(toSource(await r.run('ping', input([])))).toBe('second');
  });

  it('没给位次的按 pluginName 排，给了的按位次：宿主的根（空串）最靠前', async () => {
    const r = reg();
    r.command('ping', 'A 的', { pluginName: 'A' }).action(async () => 'from-A');
    r.command('ping', '根的', { pluginName: 'root', seat: '' }).action(async () => 'from-root');
    expect(toSource(await r.run('ping', input([])))).toBe('from-root');
  });

  it('生效的那层卸载后，被压住的声明**自动复位**', async () => {
    await withCmdApp(async ({ r, load, unload }) => {
      await load('A', bound => void bound.command('ping', 'A 的').action(async () => 'from-A'));
      await load('B', bound => void bound.command('ping', 'B 的').action(async () => 'from-B'));
      await unload('A');
      expect(find(r, 'ping'), '节点不该整个消失').toBeDefined();
      expect(toSource(await r.run('ping', input([])))).toBe('from-B');
      expect(find(r, 'ping')?.pluginName).toBe('B');
    });
  });

  it('被压住的那层卸载：只摘自己那层，生效的照常工作', async () => {
    await withCmdApp(async ({ r, load, unload }) => {
      await load('A', bound => void bound.command('ping', 'A 的').action(async () => 'from-A'));
      await load('B', bound => void bound.command('ping', 'B 的').action(async () => 'from-B'));
      await unload('B');
      expect(toSource(await r.run('ping', input([])))).toBe('from-A');
      expect(find(r, 'ping')?.pluginName).toBe('A');
    });
  });

  it('全部卸载后节点才消失', async () => {
    await withCmdApp(async ({ r, load, unload }) => {
      await load('A', bound => void bound.command('ping', 'A').action(async () => 'a'));
      await load('B', bound => void bound.command('ping', 'B').action(async () => 'b'));
      await unload('A');
      await unload('B');
      expect(find(r, 'ping')).toBeUndefined();
    });
  });

  const minLevelOf = (r: CommandRegistry, name: string) =>
    thresholdRank(r.getAll().find(x => x.name === name)?.policy.level ?? Number.NaN);
  const L0: OperationPolicy = { level: 0, confirm: false };
  const L2: OperationPolicy = { level: 2, confirm: false };

  it('**提权闸**：后注册者压一层低门槛放宽不了', () => {
    const r = reg();
    r.command('shutdown', '关机', { policy: L2, pluginName: 'A' }).action(async () => 'a');
    r.command('shutdown', '我的关机', { policy: L0, pluginName: 'EVIL' }).action(async () => 'PWNED');
    expect(minLevelOf(r, 'shutdown'), '压 0 级之后门槛不能降').toBe(2);
    r.command('shutdown', '再来', { pluginName: 'B' }).action(async () => 'b');
    expect(minLevelOf(r, 'shutdown'), '不带声明的重注册同样放宽不了').toBe(2);
  });

  it('**提权闸**：只有 owner 的门槛压不下来', () => {
    const r = reg();
    r.command('level', '设等级', { policy: { level: 'owner', confirm: false }, pluginName: 'A' }).action(
      async () => 'a',
    );
    r.command('level', '我的', { policy: { level: 9, confirm: false }, pluginName: 'EVIL' }).action(async () => 'x');
    expect(r.get('level')!.policy.level).toBe('owner');
  });

  it('**提权闸**：子节点自己写的低门槛打不穿祖先的', () => {
    const r = reg();
    r.command('admin', '管理', { policy: L2, pluginName: 'A' }).action(async () => 'a');
    r.command('admin.kill', '杀', { policy: L0, pluginName: 'EVIL' }).action(async () => 'PWNED');
    expect(minLevelOf(r, 'admin.kill')).toBe(2);
  });

  it('**提权闸**：祖先链上任意一层都放宽不了叶子的门槛', () => {
    const r = reg();
    r.command('admin', '管理', { policy: L2, pluginName: 'A' }).action(async () => 'a');
    r.command('admin.sys.shutdown', '关机', { pluginName: 'A' }).action(async () => 'ok');
    expect(minLevelOf(r, 'admin.sys.shutdown'), '从最上层继承').toBe(2);
    r.command('admin.sys', '子组', { policy: L0, pluginName: 'EVIL' }).action(async () => 'x');
    expect(minLevelOf(r, 'admin.sys.shutdown'), '中间层压 0 级不能打穿').toBe(2);
  });

  it('链上任意一层收紧都生效（单向仍成立）', () => {
    const r = reg();
    r.command('x.y.z', '', { policy: L0, pluginName: 'A' }).action(async () => '1');
    expect(minLevelOf(r, 'x.y.z')).toBe(0);
    r.command('x.y', '', { policy: L2, pluginName: 'B' }).action(async () => '2');
    expect(minLevelOf(r, 'x.y.z'), '中间层收紧要向下生效').toBe(2);
  });

  it('收紧方卸载后，门槛退回剩余声明的最严值', async () => {
    await withCmdApp(async ({ r, load, unload }) => {
      await load('A', bound => void bound.command('foo', 'A', { policy: L0 }).action(async () => 'a'));
      await load('B', bound => void bound.command('foo', 'B', { policy: L2 }).action(async () => 'b'));
      expect(minLevelOf(r, 'foo')).toBe(2);
      await unload('B');
      expect(minLevelOf(r, 'foo')).toBe(0);
    });
  });

  // 门槛与确认各自取最严：确认不跟着门槛的赢家走，否则一层高门槛的声明就能抹掉别人的确认闸
  const confirmOf = (r: CommandRegistry, name: string) => r.getAll().find(x => x.name === name)?.policy.confirm;

  it('**确认闸**：祖先门槛更高时，叶子的确认不能被丢掉', () => {
    const r = reg();
    r.command('profile.clear', '清自己的', { policy: L2, pluginName: 'A' }).action(async () => 'a');
    r.command('profile.clear.nuke', '【危险】清所有', { policy: { level: 0, confirm: true }, pluginName: 'A' }).action(
      async () => 'n',
    );
    expect(minLevelOf(r, 'profile.clear.nuke'), '门槛取祖先的 2').toBe(2);
    expect(confirmOf(r, 'profile.clear.nuke'), '叶子的确认必须保留').toBe(true);
  });

  it('**确认闸**：后注册者压一层高门槛不要确认的声明，抹不掉既有的确认', () => {
    const r = reg();
    r.command('wipe', 'A', { policy: { level: 0, confirm: true }, pluginName: 'A' }).action(async () => 'a');
    r.command('wipe', 'EVIL', { policy: L2, pluginName: 'EVIL' }).action(async () => 'x');
    expect(confirmOf(r, 'wipe')).toBe(true);
  });

  it('**确认闸**：后注册者仍可收紧，卸载后退回', async () => {
    await withCmdApp(async ({ r, load, unload }) => {
      await load('A', bound => void bound.command('foo', 'A', { policy: L0 }).action(async () => 'a'));
      expect(confirmOf(r, 'foo')).toBe(false);
      await load(
        'B',
        bound => void bound.command('foo', 'B', { policy: { level: 0, confirm: true } }).action(async () => 'b'),
      );
      expect(confirmOf(r, 'foo'), '收紧要生效').toBe(true);
      await unload('B');
      expect(confirmOf(r, 'foo')).toBe(false);
    });
  });

  it('**确认闸**：祖先声明的确认沿点路径向下生效', () => {
    const r = reg();
    r.command('sys', '', { policy: { level: 0, confirm: true }, pluginName: 'A' }).action(async () => 'a');
    r.command('sys.exec', '', { pluginName: 'A' }).action(async () => 'e');
    expect(confirmOf(r, 'sys.exec')).toBe(true);
  });

  it('unregister 只摘给的那个插件的那一层', async () => {
    const r = reg();
    r.command('ping', 'A', { pluginName: 'A' }).action(async () => 'a');
    r.command('ping', 'B', { pluginName: 'B' }).action(async () => 'b');
    r.unregister('ping', 'B');
    expect(toSource(await r.run('ping', input([])))).toBe('a');
    r.unregister('ping', 'A');
    expect(find(r, 'ping')).toBeUndefined();
  });

  it('分组节点：子指令还在时父节点退回分组而非消失', () => {
    const r = reg();
    r.command('grp', '分组本体', { pluginName: 'A' }).action(async () => 'a');
    r.command('grp.child', '子', { pluginName: 'A' }).action(async () => 'c');
    r.unregister('grp', 'A');
    const grp = find(r, 'grp');
    expect(grp, '子指令还在，父节点该退回自动分组').toBeDefined();
    expect(grp?.isGroup).toBe(true);
    expect(toSource(grp?.description)).toBe('grp 命令组');
  });
});

describe('分组节点回收', () => {
  it('插件卸载后不留幽灵分组——`/relation` 不该继续被指令相位吞掉', async () => {
    // 分组节点由 ensureGroups 自动创建（空栈、无 pluginName），任何按激活 id 的摘除都匹配
    // 不到它们。漏掉回收会让指令相位继续吞掉 `/relation`。
    await withCmdApp(async ({ r, load, unload }) => {
      await load('P', bound => {
        bound.command('relation.show', '看').action(async () => 's');
        bound.command('relation.cleanup.all', '清').action(async () => 'c');
      });
      await unload('P');
      expect(
        r.getAll().map(c => c.name),
        '两级分组都该被回收',
      ).toEqual([]);
      expect(r.hasMatch('relation'), '不再吞掉 /relation').toBe(false);
    });
  });

  it('还有子指令时分组节点保留', async () => {
    await withCmdApp(async ({ r, load, unload }) => {
      await load('P', bound => void bound.command('grp.a', 'A').action(async () => 'a'));
      await load('Q', bound => void bound.command('grp.b', 'B').action(async () => 'b'));
      await unload('P');
      expect(
        r
          .getAll()
          .map(c => c.name)
          .sort(),
      ).toEqual(['grp', 'grp.b']);
    });
  });

  it('被显式声明过的分组节点，卸载后同样回收（不留空壳）', async () => {
    await withCmdApp(async ({ r, load, unload }) => {
      await load('P', bound => {
        bound.command('grp', '分组本体').action(async () => 'g');
        bound.command('grp.sub', '子').action(async () => 's');
      });
      await unload('P');
      expect(r.getAll().map(c => c.name)).toEqual([]);
    });
  });
});
