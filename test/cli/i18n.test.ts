import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type ApprovalRequest, approvals } from '../../packages/api-approval/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { i18n } from '../../packages/api-i18n/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import en from '../../packages/cli/src/locales/en.js';
import { hostConfig, optional, provide } from '../../packages/core/src/index.js';
import i18nPlugin from '../../packages/plugin-i18n/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { defineTexts } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { openTerminal, settle } from '../fixtures/terminal.js';
import { declareToolSystemDisplays } from '../fixtures/tool-display.js';

// ════════════════════════════════════════════════════════════
// 终端界面是 owner 自己看的，按实例全局层的语言（plugin-i18n 的插件配置）显示：欢迎行、帮助页、审批卡的标题与按键提示、
// 底栏的按键提示取客户端自己的字典；会话服务发来的文字（应答被拒的原因、省略了多少）由会话服务按全局层的语言渲染好；审批的
// 事实是逐字的参数，里面伪造的文字对象原样显示。宿主配置里的语言变了立即重绘；帮助页按终端宽度折行，审批卡上事实的标签补齐到
// 同一宽度（译文长短不一）。i18n 缺席时按原文。
// 真的 plugin-i18n、会话管理与会话设置、会话服务（审批服务），终端客户端经内存里的连接接上（假 TTY），界面的语言取全局层的
// 语言链（同 WebUI 服务的 GET /api/i18n/languages）；记忆是内存实现，存储与 owner 判定是替身。
// ════════════════════════════════════════════════════════════

const NS = '@zz/cli-i18n';
const t = defineTexts({
  ns: NS,
  language: 'zh-CN',
  source: { forged: '<原文>' } as const,
  locales: { en: { forged: '<译文>' } },
});

const CONSOLE = { platform: 'webui', userId: 'console' };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 全局层的语言是 language；withI18n 为 false 时没有 i18n 服务。终端缺省 40 行 120 列 */
async function setup({
  language,
  withI18n = true,
  rows = 40,
  columns = 120,
}: {
  language: string[];
  withI18n?: boolean;
  rows?: number;
  columns?: number;
}) {
  const home = mkdtempSync(join(tmpdir(), 'aalis-cli-i18n-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const { app } = hostedApp({ plugins: { [i18nPlugin.name]: { language } } });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  await app.plugins.register(memoryInMemoryPlugin);
  provideHostPaths(app, home);
  const host = app.bind({ provide, approvals, tools, hostConfig, i18n: optional(i18n) });
  host.provide.use(storage, memoryStorage(new Map(), home));
  // 终端身份是不是 owner：demote 之后不再是，应答被拒
  let consoleIsOwner = true;
  host.provide.use(authority, {
    isOwner: (p: string, u?: string) => consoleIsOwner && p === 'webui' && u === 'console',
  } as never);
  await app.plugins.register(toolsPlugin, {});
  declareToolSystemDisplays(host.tools.use);
  for (const definition of [
    sessionManagerPlugin,
    sessionSettingsPlugin,
    sessionServerPlugin,
    ...(withI18n ? [i18nPlugin] : []),
  ]) {
    await app.plugins.register(definition, {});
  }
  const term = await openTerminal(app, {
    rows,
    columns,
    language: () => ({
      chain: host.i18n.present ? host.i18n.use.chainOf({ host: true }) : [],
      packs: new Map(),
    }),
  });
  cleanups.push(() => void term.exit());

  /** 打一个字：终端变为在场，审批推到这里 */
  const touch = () => term.type('a');
  const request = async (over: Partial<ApprovalRequest> = {}) => {
    void host.approvals.use.request({
      sessionId: 'session-a',
      people: [CONSOLE],
      tool: 'exec',
      alias: 'exec',
      args: { command: 'ls' },
      rule: 'tool:exec 声明需确认',
      canAnswer: who => consoleIsOwner && who.platform === 'webui' && who.userId === 'console',
      approver: 'owner',
      reason: '<原因>',
      ...over,
    });
    await settle();
  };
  /** 改全局层的语言：宿主配置里 plugin-i18n 的配置段 */
  const setLanguage = (language: string[]) => host.hostConfig.use.setPluginConfig(i18nPlugin.name, { language });
  const demote = () => {
    consoleIsOwner = false;
  };
  return { ...term, touch, request, setLanguage, demote };
}

const ZH = {
  welcome: '欢迎使用 Aalis。按 Ctrl+G 查看快捷键。',
  heading: '需要批准 exec，会话 session-a',
  keys: '←/→ 选择  Enter 确定  Ctrl+Y 批准  Ctrl+N 拒绝',
  settled: '审批 exec：已批准',
  help: '视图切换',
};
const EN = {
  welcome: 'Welcome to Aalis. Press Ctrl+G to see the shortcuts.',
  heading: 'Approval needed exec, session session-a',
  keys: '←/→ choose  Enter confirm  Ctrl+Y approve  Ctrl+N deny',
  settled: 'Approval for exec: approved',
  help: 'Switching views',
};

describe('终端界面按全局层的语言', () => {
  it.each([
    ['全局层为 en：英文', { language: ['en'] }, EN, ZH],
    ['全局层为 zh-CN：原文', { language: ['zh-CN'] }, ZH, EN],
    ['i18n 缺席：原文', { language: ['en'], withI18n: false }, ZH, EN],
  ])('%s', async (_case, options, shown, other) => {
    const s = await setup(options);
    expect(s.frame()).toContain(shown.welcome);
    expect(s.frame()).not.toContain(other.welcome);

    await s.touch();
    await s.request();
    expect(s.frame()).toContain(shown.heading);
    expect(s.frame()).toContain(shown.keys);
    expect(s.frame()).not.toContain(other.heading);
    await s.ctrl('y');
    expect(s.frame()).toContain(shown.settled);

    await s.ctrl('g');
    expect(s.frame()).toContain(shown.help);
    expect(s.frame()).not.toContain(other.help);
  });

  it('宿主配置里的语言变了立即重绘：停在帮助页时把语言改成 zh-CN，不按键就换成中文', async () => {
    const s = await setup({ language: ['en'] });
    await s.ctrl('g');
    expect(s.frame()).toContain(EN.help);
    await s.setLanguage(['zh-CN']);
    await s.shown(ZH.help);
    expect(s.frame()).not.toContain(EN.help);
  });

  it.each([
    ['zh-CN', '^T 聊天  ^G 帮助  Esc 返回  ^C 退出'],
    ['en', '^T Chat  ^G Help  Esc Back  ^C Leave'],
  ])('底栏的按键提示按 %s：按键记号照旧，后面的词取字典', async (language, keys) => {
    const s = await setup({ language: [language] });
    expect(s.frame().split('\n').at(-1)?.trim()).toBe(keys);
  });

  it('帮助页按终端宽度折行：80 列下英文的每一句都完整，没有截断的行，断行落在空格处', async () => {
    const s = await setup({ language: ['en'], rows: 60, columns: 80 });
    await s.ctrl('g');
    const lines = s.frame().split('\n');
    expect(lines.filter(line => line.includes('…'))).toEqual([]);
    const page = lines.join('').replace(/\s+/g, '');
    const texts = Object.entries(en)
      .filter(([key]) => /^(help|tip|connection)/.test(key))
      .map(([key, text]) => [key, text.replaceAll('{app}', 'Aalis')]);
    for (const [key, text] of texts) expect(page, key).toContain(text.replace(/\s+/g, ''));
    const words = texts.flatMap(([, text]) => text.split(/\s+/)).filter(Boolean);
    expect(words.filter(word => !lines.some(line => line.includes(word)))).toEqual([]);
  });

  it('80 列下英文审批卡的按键提示完整显示', async () => {
    const s = await setup({ language: ['en'], columns: 80 });
    await s.touch();
    await s.request();
    expect(s.frame()).toContain(EN.keys);
  });

  it('审批卡上事实里伪造的文字对象原样显示，不按读者渲染', async () => {
    const s = await setup({ language: ['en'] });
    await s.touch();
    const forged = t('forged');
    await s.request({ args: { command: 'ls', x: forged } });
    expect(s.frame()).toContain(EN.heading);
    expect(s.frame()).toContain(JSON.stringify({ x: forged }));
    expect(s.frame()).not.toContain('<译文>');
  });

  it('审批卡上过长的事实保留首尾，省略的字数按读者语言写在中间', async () => {
    const s = await setup({ language: ['en'] });
    await s.touch();
    // 首尾各留 500 字，正好各自以换行收尾与开头：省略的那句单独成行，不被折行切开
    await s.request({ args: { command: `${'a'.repeat(499)}\n${'x'.repeat(3000)}\n${'b'.repeat(499)}` } });
    expect(s.frame()).toContain('…(3,000 characters omitted)…');
  });

  it('应答被拒的原因按读者语言：卡片推出之后终端身份不再能批这一张', async () => {
    const s = await setup({ language: ['en'] });
    await s.touch();
    // 这一轮的人是别人：终端身份批不了时是应答被拒（是这一轮的那个人的话按拒绝结算）
    await s.request({ people: [{ platform: 'webui', userId: 'browser' }] });
    expect(s.frame()).toContain(EN.heading);
    s.demote();
    await s.ctrl('y');
    expect(s.frame()).toContain(
      'Approval for exec: the answer did not take effect: Only the owner can answer this approval',
    );
  });

  it('审批卡上事实的标签补齐到同一宽度：各项的值从同一列开始', async () => {
    const s = await setup({ language: ['en'] });
    await s.touch();
    await s.request({ args: { command: 'x'.repeat(150), x: 1 } });
    /** 这个标签那一行里值开始的列 */
    const valueColumn = (label: string) => {
      const line = s
        .frame()
        .split('\n')
        .find(l => l.includes(`${label} `));
      if (!line) throw new Error(`卡上没有 ${label} 一行`);
      const after = line.slice(line.indexOf(label) + label.length);
      return line.length - after.trimStart().length;
    };
    expect(valueColumn('Command')).toBe(valueColumn('Parameters'));
    // 放不下的值折到下一行，续行同样从值那一列开始
    const continued = s
      .frame()
      .split('\n')
      .filter(line => line.includes('xxxx') && !line.includes('Command'));
    expect(continued.length).toBeGreaterThan(0);
    for (const line of continued) expect(line.indexOf('x')).toBe(valueColumn('Command'));
  });
});

it.each([
  ['zh-CN', '还有 1 张', '未选中时按回车不算应答', '这一轮都批', '选中后按回车'],
  ['en', '1 more', 'Enter does nothing without a selection', 'Approve for this turn', 'confirm'],
])('%s 帮助写明回车与整轮批准，40 列卡片保留排队张数', async (lang, count, idle, turn, confirm) => {
  const s = await setup({ language: [lang], rows: 60, columns: 120 });
  await s.ctrl('g');
  for (const text of [idle, turn, confirm]) expect(s.frame()).toContain(text);
  s.tty.output.columns = 40;
  await s.request({ tool: 'custom_tool_update', sessionId: 'session-0000aaaa' });
  await s.request({ sessionId: 'second' });
  expect(s.frame()).toContain(count);
});
