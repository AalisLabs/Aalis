import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthorityService } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type {} from '../../packages/api-gateway/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, definePlugin, type Logger, lifecycle, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import { brief } from '../../packages/plugin-commands/src/help.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// /help：所有平台同一份纯文本（QQ、终端与 WebUI 时间线里的通知都原样显示），不用加粗、反引号、代码围栏与空格对列；
// 概览与详情只列调用者能用的指令，判据与执行时的权限判据同一份。用不了的指令在帮助里当作不存在：
// `/help <它>` 与指令不存在时回同一句，`<它> -h` 与裸敲子指令都用不了的分组回的也是这一句；直接执行它，拒绝提示照旧。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent } as unknown as Logger;
const allowAll = { authorize: () => null } as unknown as AuthorityService;
const caller = { sessionId: 's', platform: 'test', people: [{ platform: 'test', userId: 'u' }] };
const OPEN = { policy: { level: 0, confirm: false } };

/** 没有加粗、反引号与代码围栏，不用空格对列（行首缩进除外） */
function expectPlain(text: string): void {
  expect(text).not.toMatch(/\*\*|`/);
  for (const line of text.split('\n')) expect(line.trimStart(), line).not.toMatch(/ {2}/);
}

describe('help: 摘要取描述的第一句', () => {
  it('按句子切分取第一句（与语言无关，英文的句点同样算），分号与换行另算句末；句末标点不留', () => {
    expect(brief('舞萌 DX 查分。绑定好友码后可以不写查询目标')).toBe('舞萌 DX 查分');
    expect(brief('清空当前会话记忆；用 --type 选择类型')).toBe('清空当前会话记忆');
    expect(brief('要现在重启吗？会断开连接')).toBe('要现在重启吗');
    expect(brief('第一行\n第二行')).toBe('第一行');
    expect(brief('Lists the commands you can use. Add a name for its usage')).toBe('Lists the commands you can use');
    expect(brief('Clears this session; pick types with --type')).toBe('Clears this session');
    expect(brief('Works with v1.5 and e.g. later builds. More here')).toBe('Works with v1.5 and e.g. later builds');
  });

  it('第一句里的逗号、顿号、冒号与括号不切', () => {
    expect(brief('关系图体检：先整理再压缩，报告全过程。整理含别名')).toBe('关系图体检：先整理再压缩，报告全过程');
    expect(brief('设定当前对话的模型（会话级覆盖）')).toBe('设定当前对话的模型（会话级覆盖）');
  });

  it('按显示宽度截断：中日韩文字记 2 列，上限 48 列；截断处尾部的标点与空白去掉，省略号紧跟文字', () => {
    const cjk = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯';
    expect(brief(cjk)).toBe(cjk);
    expect(brief(`${cjk}辰`)).toBe(`${cjk}…`);
    expect(brief('a'.repeat(48))).toBe('a'.repeat(48));
    expect(brief('查看当前对话生效的模型 / 人设 / 深度思考 / 名称及来源')).toBe(
      '查看当前对话生效的模型 / 人设 / 深度思考 / 名称…',
    );
    expect(brief(`${'a'.repeat(46)}, more words`)).toBe(`${'a'.repeat(46)}…`);
    expect(brief('')).toBe('');
  });

  it('显示宽度：各文字共用的长音符与中点、注音、竖排与兼容形式、emoji（含按 emoji 显示的文本字符与键帽）记 2 列；半角片假名、半角谚文与拉丁区的中点、修饰符记 1 列', () => {
    for (const wide of ['ー', '・', 'ㄅ', '︰', '😀', '❤️', '#️⃣']) {
      expect(brief(`${wide}${'a'.repeat(47)}`), wide).toBe(`${wide}${'a'.repeat(46)}…`);
    }
    for (const narrow of ['ｱ', 'ﾡ', '·', 'ˇ']) expect(brief(narrow.repeat(48)), narrow).toBe(narrow.repeat(48));
  });
});

describe('help: 各平台通用的纯文本', () => {
  function registry(): CommandRegistry {
    const r = new CommandRegistry(silent, fixedRef(allowAll), ref());
    r.command('clear', '清空当前会话记忆；用 --type 选择类型', { examples: ['/clear', '/clear -t context,vector'] })
      .option('type', '-t <type:string[]>', {
        description: '清理类型，可重复或用逗号分隔',
        choices: [{ value: 'all', description: '全部类型' }, { value: 'context', description: '消息历史' }, 'vector'],
      })
      .option('force', '--force', { description: '不问直接清' })
      .action(() => 'ok');
    r.command('clear.all', '【危险】清空全部会话').action(() => 'ok');
    r.command('song <keyword:string> [page:number]', '搜索曲目。按曲名、艺术家或别名找')
      .argument('keyword', '曲名、艺术家或别名')
      .action(() => 'ok');
    r.command('status', '显示系统状态').action(() => 'ok');
    r.command('relation', '关系图的查看与维护');
    r.command('relation.show <id:string>', '查看节点').action(() => 'ok');
    r.command('relation.cleanup.person <id:string>', '删除人物').action(() => 'ok');
    r.command('relation.cleanup.event <id:string>', '删除事件').action(() => 'ok');
    r.command('tags.add', '加标签').action(() => 'ok');
    return r;
  }

  it('概览：一行一条「- /指令 — 摘要，子指令数」，自动分组只报子指令数，末尾提示详情与 -h', () => {
    expect(registry().overview(caller)).toBe(
      [
        '可用指令（5 条）：',
        '- /clear — 清空当前会话记忆，1 个子指令',
        '- /relation — 关系图的查看与维护，2 个子指令',
        '- /song — 搜索曲目',
        '- /status — 显示系统状态',
        '- /tags — 1 个子指令',
        '',
        '详情：/help 指令名，或在指令后加 -h',
      ].join('\n'),
    );
  });

  it('详情按用法、示例、参数、选项、子指令排列；选项一行一个，取值与说明逐项列在下面', () => {
    expect(registry().detail(['clear'], caller)).toBe(
      [
        '/clear — 清空当前会话记忆；用 --type 选择类型',
        '',
        '用法：/clear [选项]',
        '',
        '示例：',
        '- /clear',
        '- /clear -t context,vector',
        '',
        '选项：',
        '- --type, -t <type>：清理类型，可重复或用逗号分隔',
        '  - all：全部类型',
        '  - context：消息历史',
        '  - vector',
        '- --force：不问直接清',
        '',
        '子指令：',
        '- /clear all — 【危险】清空全部会话',
      ].join('\n'),
    );
  });

  it('位置参数写成 <名字> 与 [名字]，带说明的列在「参数」下', () => {
    expect(registry().detail(['song'], caller)).toBe(
      [
        '/song — 搜索曲目。按曲名、艺术家或别名找',
        '',
        '用法：/song <keyword> [page]',
        '',
        '参数：',
        '- <keyword>：曲名、艺术家或别名',
      ].join('\n'),
    );
  });

  it('分组的详情：用法写 <子指令>；子指令里的自动分组不显示占位文字，只报子指令数', () => {
    expect(registry().detail(['relation'], caller)).toBe(
      [
        '/relation — 关系图的查看与维护',
        '',
        '用法：/relation <子指令>',
        '',
        '子指令：',
        '- /relation cleanup — 2 个子指令',
        '- /relation show — 查看节点',
      ].join('\n'),
    );
    expect(registry().detail(['relation', 'cleanup'], caller)).toBe(
      [
        '/relation cleanup',
        '',
        '用法：/relation cleanup <子指令>',
        '',
        '子指令：',
        '- /relation cleanup event — 删除事件',
        '- /relation cleanup person — 删除人物',
      ].join('\n'),
    );
  });
});

describe('help: 示例跟着当前的前缀', () => {
  it.each([
    ['!', '!pick'],
    ['$&', '$&pick'],
    ['', 'pick'],
  ])('前缀是「%s」：示例行首的 / 换成它，与用法一行同一个写法；行里别处的 / 与不以 / 开头的示例照写', (prefix, head) => {
    const r = new CommandRegistry(silent, fixedRef(allowAll), ref());
    r.command('pick', '选一个', { examples: ['/pick <实例>/<模型>', 'pick 见 /tmp/x'] }).action(() => 'ok');
    // 登记之后才改的前缀：渲染时现取
    r.prefix = prefix;
    expect(r.detail(['pick'], caller)).toBe(
      [`${head} — 选一个`, '', `用法：${head}`, '', '示例：', `- ${head} <实例>/<模型>`, '- pick 见 /tmp/x'].join('\n'),
    );
  });
});

describe('help: 没有权限插件时按执行时的 fail-closed 列', () => {
  it('只列默认等级能用、不用确认的指令；没写声明的只有 owner、要确认，不列', () => {
    const r = new CommandRegistry(silent, ref(), ref());
    r.command('open', '公开', OPEN).action(() => 'ok');
    r.command('ask', '要确认', { policy: { level: 0, confirm: true } }).action(() => 'ok');
    r.command('high', '要等级', { policy: { level: 1, confirm: false } }).action(() => 'ok');
    r.command('plain', '没写声明').action(() => 'ok');
    expect(r.overview(caller)).toBe(
      ['可用指令（1 条）：', '- /open — 公开', '', '详情：/help 指令名，或在指令后加 -h'].join('\n'),
    );
    expect(r.detail(['ask'], caller)).toBe('没有指令 ask。敲 /help 看可用指令。');
  });
});

describe('斜杠菜单的指令列表（listFor）', () => {
  it('只列调用者能用的、有处理函数的指令，过滤与 /help 相同（没有权限插件时按执行时的 fail-closed）；分组节点不列；按点路径排，摘要是说明的第一句', () => {
    const r = new CommandRegistry(silent, ref(), ref());
    r.command('open', '公开。后面是细节', OPEN).action(() => 'ok');
    r.command('ask', '要确认', { policy: { level: 0, confirm: true } }).action(() => 'ok');
    r.command('high', '要等级', { policy: { level: 1, confirm: false } }).action(() => 'ok');
    r.command('plain', '没写声明').action(() => 'ok');
    r.command('grp.child <x:string>', '子指令；用法见帮助', OPEN).action(() => 'ok');
    r.command('grp.secret', '受限的子指令', { policy: { level: 1, confirm: false } }).action(() => 'ok');
    expect(r.listFor(caller)).toEqual([
      { name: 'grp.child', summary: '子指令' },
      { name: 'open', summary: '公开' },
    ]);
  });

  it('权限服务放行、分组节点够得着时，分组节点照样不列', () => {
    const r = new CommandRegistry(silent, fixedRef(allowAll), ref());
    r.command('grp.child', '子指令', OPEN).action(() => 'ok');
    expect(r.listFor(caller).map(entry => entry.name)).toEqual(['grp.child']);
  });
});

describe('help: 登记', () => {
  /** 守卫一律放行：这一组只看登记与参数解析 */
  const r = () => {
    const reg = new CommandRegistry(silent, fixedRef(allowAll), ref());
    reg.setExecutionGuard(async () => ({ ok: true }));
    return reg;
  };

  it('-h 与 --help 是保留选项：声明它们的选项登记时抛错', () => {
    expect(() => r().command('a').option('help', '')).toThrow(/保留/);
    expect(() => r().command('a').option('host', '-h <host:string>')).toThrow(/保留/);
    expect(() => r().command('a').option('more', '--help')).toThrow(/保留/);
    expect(() => r().command('a').option('h', '<n:number>')).toThrow(/保留/);
  });

  it('argument 只给 DSL 里声明过的位置参数加说明', () => {
    expect(() => r().command('a <x:string>').argument('y', '说明')).toThrow(/没有位置参数 y/);
    const reg = r();
    reg.command('a <x:string>').argument('x', '说明');
    expect(reg.get('a')?.positionalArgs).toEqual([{ name: 'x', type: 'string', required: true, description: '说明' }]);
  });

  it('取值可以只写值，也可以带说明；string 选项按值校验', async () => {
    const reg = r();
    reg
      .command('unit')
      .option('to', '-t <to:string>', { choices: ['c', { value: 'f', description: '华氏' }] })
      .action(argv => String(argv.options.to));
    const run = (args: string[]) => reg.run('unit', { ...caller, args, raw: '' }).then(toSource);
    expect(await run(['-t', 'f'])).toBe('f');
    expect(await run(['-t', 'k'])).toMatch(/^选项 --to 只能是：c, f\n/);
  });

  it.each([
    ['缺长选项的取值', 'calc', ['1', '--top'], '选项 --top 缺少取值'],
    ['缺短选项的取值', 'calc', ['1', '-t'], '选项 -t 缺少取值'],
    ['缺必填选项', 'calc', ['1'], '缺少必填选项：--unit'],
    ['缺位置参数', 'calc', ['-u', 'c'], '缺少必填参数：n'],
    ['缺 raw 参数', 'tell', ['x'], '缺少必填参数：words'],
    ['长选项要数字', 'calc', ['1', '--top', 'x'], '选项 --top 需要数字，收到「x」'],
    ['短选项的取值不在可选的里', 'calc', ['1', '-u', 'k'], '选项 --unit 只能是：c, f'],
    ['位置参数要数字', 'calc', ['一', '-u', 'c'], '参数 n 需要数字，收到「一」'],
  ])('参数写错：%s，报错后附上用法，不执行', async (_label, name, args, error) => {
    const reg = r();
    const ran = vi.fn(() => 'ok');
    reg
      .command('calc <n:number>', '算')
      .option('top', '-t <top:number>')
      .option('unit', '-u <unit:string>', { required: true, choices: ['c', 'f'] })
      .action(ran);
    reg.command('tell <who:string> <words:raw>', '说').action(ran);
    const raw = `/${name} ${args.join(' ')}`;
    expect(toSource(await reg.run(name, { ...caller, args, raw }))).toBe(`${error}\n\n${reg.detail([name], caller)}`);
    expect(ran).not.toHaveBeenCalled();
  });

  it('取值可以是函数：帮助与取值校验每次现取', async () => {
    const reg = r();
    const units: string[] = ['c'];
    reg
      .command('unit')
      .option('to', '-t <to:string>', { choices: () => units })
      .action(argv => String(argv.options.to));
    const run = (args: string[]) => reg.run('unit', { ...caller, args, raw: '' }).then(toSource);
    expect(await run(['-t', 'f'])).toMatch(/^选项 --to 只能是：c\n/);
    units.push('f');
    expect(reg.detail(['unit'], caller).split('\n').slice(-2)).toEqual(['  - c', '  - f']);
    expect(await run(['-t', 'f'])).toBe('f');
  });

  it('负数没有同名选项时是位置参数；有同名选项的照旧当选项', async () => {
    const reg = r();
    reg.command('level <target:string> <level:number>').action((_argv, target, level) => `${target} ${level}`);
    reg
      .command('pick [n:number]')
      .option('one', '-1')
      .action((argv, n) => `${String(n)} ${String(argv.options.one)}`);
    const run = (name: string, args: string[]) => reg.run(name, { ...caller, args, raw: '' }).then(toSource);
    expect(await run('level', ['x:1', '-1'])).toBe('x:1 -1');
    expect(await run('level', ['x:1', '-2.5'])).toBe('x:1 -2.5');
    expect(await run('pick', ['-1'])).toBe('undefined true');
    expect(await run('pick', ['-2'])).toBe('-2 undefined');
  });

  it('选项名本身以 no- 开头：--no-xxx 按名字取，不当作 xxx 的反写', async () => {
    const reg = r();
    reg
      .command('sync')
      .option('no-llm', '--no-llm', { description: '不用模型' })
      .option('cache', '--cache')
      .action(argv => JSON.stringify(argv.options));
    const run = (args: string[]) => reg.run('sync', { ...caller, args, raw: '' }).then(toSource);
    expect(await run(['--no-llm'])).toBe('{"no-llm":true}');
    expect(await run(['--no-cache'])).toBe('{"cache":false}');
  });
});

// ════════════════════════════════════════════════════════════
// 真实的网关、指令与权限插件：同一句 /help 在 QQ 群与 WebUI 里由不同等级的人发出
// ════════════════════════════════════════════════════════════

const MEMBER = { platform: 'onebot', userId: '30001', sessionId: 'onebot:10000:group:20001', sessionType: 'group' };
const OWNER = { platform: 'webui', userId: 'console', sessionId: 'webui:s1', sessionType: 'private' };
type Who = typeof MEMBER;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(appConfig: object = {}) {
  const { app } = hostedApp(appConfig);
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin);
  app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(authorityPlugin);
  for (const p of [gatewayPlugin, commandsPlugin, authorityPlugin]) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }
  const host = app.bind({ events, commands });
  const ran: string[] = [];
  host.commands.use
    .command('probe <keyword:text>', '探针。按关键词查找', { ...OPEN, examples: ['/probe 苹果'] })
    .argument('keyword', '要找的词')
    .option('mode', '-m <mode:string>', {
      description: '查找方式',
      choices: [{ value: 'exact', description: '完全一致' }, 'fuzzy'],
    })
    .action(() => {
      ran.push('probe');
      return 'found';
    });
  host.commands.use.command('admin.reset', '重置', { policy: { level: 2, confirm: false } }).action(() => {
    ran.push('reset');
    return 'reset';
  });
  host.commands.use.command('mixed.open', '公开的', OPEN).action(() => 'open');
  host.commands.use.command('mixed.secret', '受限的', { policy: { level: 2, confirm: false } }).action(() => 'secret');
  const replies: string[] = [];
  host.events.use.on('outbound:message', msg => {
    replies.push(msg.content);
  });
  /** 以 who 的身份发一句，取这一句的回复 */
  const ask = async (who: Who, content: string): Promise<string> => {
    const before = replies.length;
    await host.events.use.emit('inbound:message', { ...who, content } as IncomingMessage);
    await vi.waitFor(() => expect(replies.length).toBe(before + 1));
    return replies[before];
  };
  return { app, ask, ran };
}

const HINT = '详情：/help 指令名，或在指令后加 -h';

describe('help: 按调用者的等级过滤', () => {
  it('斜杠菜单的指令列表与 /help 同一个过滤：群成员看不到受限的指令，owner 看得到', async () => {
    const { app } = await setup();
    const service = app.bind({ commands }).commands.use;
    const listed = (who: Who) =>
      service
        .listFor({
          sessionId: who.sessionId,
          platform: who.platform,
          people: [{ platform: who.platform, userId: who.userId }],
        })
        .map(entry => entry.name);
    expect(listed(MEMBER)).toEqual(['help', 'mixed.open', 'probe', 'status']);
    expect(listed(OWNER)).toEqual(expect.arrayContaining(['admin.reset', 'mixed.open', 'mixed.secret', 'probe']));
  });

  it('0 级群成员的概览只列能用的，用不了的一条都不出现、也不提数目；owner 的概览列全部', async () => {
    const { ask } = await setup();
    expect(await ask(MEMBER, '/help')).toBe(
      ['可用指令（3 条）：', '- /mixed — 1 个子指令', '- /probe — 探针', '- /status — 显示系统状态', '', HINT].join(
        '\n',
      ),
    );
    const owner = await ask(OWNER, '/help');
    expect(owner.split('\n')[0]).toBe('可用指令（11 条）：');
    for (const line of [
      '- /admin — 1 个子指令',
      '- /authority — 查看自己或指定用户的权限等级',
      '- /clear — 清空当前会话记忆，1 个子指令',
      '- /level — 设置用户的权限等级',
      '- /memory — 记忆服务的维护，1 个子指令',
      '- /mixed — 2 个子指令',
      '- /perm — 设置用户所属的权限组',
      '- /restart — 重启应用',
      '- /shutdown — 关闭应用',
    ]) {
      expect(owner).toContain(line);
    }
  });

  it('/help <用不了的指令> 与指令不存在时一样；owner 照常看到详情', async () => {
    const { ask } = await setup();
    expect(await ask(MEMBER, '/help nosuch')).toBe('没有指令 nosuch。敲 /help 看可用指令。');
    expect(await ask(MEMBER, '/help shutdown')).toBe('没有指令 shutdown。敲 /help 看可用指令。');
    expect(await ask(MEMBER, '/help clear all')).toBe('没有指令 clear all。敲 /help 看可用指令。');
    expect(await ask(MEMBER, '/help admin')).toBe('没有指令 admin。敲 /help 看可用指令。');
    expect(await ask(OWNER, '/help shutdown')).toBe('/shutdown — 关闭应用\n\n用法：/shutdown');
  });

  it('直接执行用不了的指令：拒绝提示照旧点名指令', async () => {
    const { ask } = await setup();
    expect(await ask(MEMBER, '/shutdown')).toBe('权限不足：「command:shutdown」只限 owner');
  });

  it('-h 与 --help 回的就是 /help <指令>：忽略同时写的参数，不执行；用不了的同样当作不存在', async () => {
    const { ask, ran } = await setup();
    const detail = await ask(MEMBER, '/help probe');
    expect(detail.split('\n')[0]).toBe('/probe — 探针。按关键词查找');
    expect(await ask(MEMBER, '/probe -h')).toBe(detail);
    expect(await ask(MEMBER, '/probe 苹果 -m exact --help')).toBe(detail);
    expect(ran).toEqual([]);
    expect(await ask(MEMBER, '/clear all -h')).toBe(await ask(MEMBER, '/help clear all'));
    const ownerDetail = await ask(OWNER, '/help clear all');
    expect(ownerDetail).toMatch(/^\/clear all — 【危险】/);
    expect(await ask(OWNER, '/clear all -h')).toBe(ownerDetail);
    expect(await ask(OWNER, '/help clear.all')).toBe(ownerDetail);
    expect(await ask(MEMBER, '/probe -- -h')).toBe('found');
  });

  it('裸敲分组：只列调用者能用的子指令；子指令都用不了的分组当作不存在', async () => {
    const { ask } = await setup();
    expect(await ask(MEMBER, '/mixed')).toBe('/mixed\n\n用法：/mixed <子指令>\n\n子指令：\n- /mixed open — 公开的');
    expect(await ask(OWNER, '/mixed')).toContain('- /mixed secret — 受限的');
    expect(await ask(MEMBER, '/admin')).toBe('没有指令 admin。敲 /help 看可用指令。');
  });

  it('多出来的词：能用的指令指向它的帮助；用不了的只回错误，不指向把它当作不存在的帮助', async () => {
    const { ask, ran } = await setup();
    expect(await ask(OWNER, '/admin reset now')).toBe('未知子指令或多余参数：now。输入 /help admin reset 查看用法。');
    expect(await ask(MEMBER, '/admin reset now')).toBe('未知子指令或多余参数：now。');
    expect(ran).toEqual([]);
    expect(await ask(OWNER, '/admin reset')).toBe('reset');
    expect(ran).toEqual(['reset']);
  });

  it('分组后面写错的子指令名：同样照多出来的词报，不回整段用法；打头的 -- 不算词；子指令都用不了的分组照旧当作不存在', async () => {
    const { ask } = await setup();
    expect(await ask(MEMBER, '/mixed opne')).toBe('未知子指令或多余参数：opne。输入 /help mixed 查看用法。');
    expect(await ask(MEMBER, '/mixed -- opne')).toBe('未知子指令或多余参数：opne。输入 /help mixed 查看用法。');
    expect(await ask(MEMBER, '/mixed --')).toBe(await ask(MEMBER, '/help mixed'));
    expect(await ask(MEMBER, '/mixed opne -h')).toBe(await ask(MEMBER, '/help mixed'));
    expect(await ask(MEMBER, '/admin opne')).toBe('没有指令 admin。敲 /help 看可用指令。');
  });

  it('参数写错：能用的指令附上用法；用不了的只回错误', async () => {
    const { ask } = await setup();
    expect(await ask(MEMBER, '/probe x --bogus')).toBe(`未知选项：--bogus\n\n${await ask(MEMBER, '/help probe')}`);
    expect(await ask(MEMBER, '/clear all --bogus')).toBe('未知选项：--bogus');
    expect(await ask(MEMBER, '/probe')).toBe(`缺少必填参数：keyword\n\n${await ask(MEMBER, '/help probe')}`);
    expect(await ask(MEMBER, '/clear all --type')).toBe('选项 --type 缺少取值');
    expect(await ask(OWNER, '/clear all --bogus')).toBe(`未知选项：--bogus\n\n${await ask(OWNER, '/help clear all')}`);
  });

  it('判据与执行同一份：authorityOverrides 放开的列出，deniedCapabilities 禁掉的不列', async () => {
    const { ask } = await setup({
      authorityOverrides: { 'command:restart': { level: 0 } },
      deniedCapabilities: ['command:status'],
    });
    const overview = await ask(MEMBER, '/help');
    expect(overview).toContain('- /restart — 重启应用');
    expect(overview).not.toContain('/status');
    expect(await ask(MEMBER, '/status')).toBe('已被系统禁用：command:status');
  });

  it('停用权限插件之后帮助与执行一致：都按 fail-closed，owner 的帮助不列受限指令，直接执行也被拒', async () => {
    const { app, ask } = await setup();
    expect(await ask(OWNER, '/admin reset')).toBe('reset');
    await app.plugins.disable(authorityPlugin.name);
    expect(await ask(OWNER, '/help')).not.toContain('/admin');
    expect(await ask(OWNER, '/admin reset')).toContain('未安装权限插件');
    expect(await ask(OWNER, '/probe 苹果')).toBe('found');
  });

  it('QQ 群与 WebUI 里的回复都是纯文本：没有 Markdown 记号与空格对列', async () => {
    const { ask } = await setup();
    for (const who of [MEMBER, OWNER]) {
      for (const line of ['/help', '/help clear', '/help probe', '/mixed', '/probe -h'])
        expectPlain(await ask(who, line));
    }
  });
});

describe('/status：只给计数', () => {
  it('群成员调用：写插件在跑与出错的个数、工具数、指令数，不列服务名、不用 emoji；末尾写「逐项检查用 /doctor」', async () => {
    const { app, ask } = await setup();
    await app.plugins.register(
      definePlugin({
        name: 'zz-broken',
        apply() {
          throw new Error('坏了');
        },
      }),
    );
    expect(await ask(MEMBER, '/status')).toMatch(
      /^系统状态：\n\n- 插件：在跑 7 个，出错 1 个\n- 已注册工具：0 个\n- 已注册指令：\d+ 个\n\n逐项检查用 \/doctor$/,
    );
  });

  it('激活失败、回滚还卡在清理上（deactivating）的插件：等满 30 秒照答，从失败那一刻起算出错', async () => {
    const { app, ask } = await setup();
    const rollback = deferred();
    const slowBroken = definePlugin({
      name: 'zz-broken-slow',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => rollback.promise);
        throw new Error('坏了');
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      await app.plugins.register(slowBroken);
      expect(app.plugins.getPlugin(slowBroken.name)?.state, '前置：回滚卡在清理上').toBe('deactivating');
      const answer = ask(MEMBER, '/status');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await answer).toContain('- 插件：在跑 7 个，出错 1 个');
    } finally {
      vi.useRealTimers();
      rollback.resolve();
    }
  });
});
