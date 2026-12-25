// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplacePackage } from '../../packages/api-webui/src/index.js';
import { PACKAGE_MANAGER, SESSION_PROTOCOL } from '../../packages/plugin-webui-client/src/plugins/list.js';
import { stubViewport } from '../helpers/browser.js';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  choose,
  type FakeRequest,
  type FakeRest,
  type Harness,
  language,
  lists,
  main,
  pluginRow as plugin,
  renderApp,
  restCalls,
  setupDesktop,
  setupDialogs,
} from './harness.js';
import { BOARD, NOTES, ROSTER, SETTINGS_PAGE } from './pages.js';

// ════════════════════════════════════════════════════════════
// 插件区：左栏是实例树（按子系统分组到插件、再到实例，组名与顺序取子系统目录，顶上是市场与「只看有问题的」）；
// 详情由宿主拼装：头部（包名、版本、状态与原因，启停、重载、卸载）、依赖与贡献（缺的服务写链与根：根停用可以一键启用，
// 根失败去处理它，没有提供者写说明，在等写等待谁启动）、页面（只列页面名）、实例；
// 界面所在的插件无法停止、无法卸载。会话服务不在时写提供会话协议的插件的链与根、去根插件，没装时链到市场；
// 市场装完跳到这个插件详情的配置区。
// 管理动作做完等最新的一次插件列表取回再跳，不闪「没有这个插件」
// ════════════════════════════════════════════════════════════

let app: Harness | undefined;

setupDialogs();

beforeEach(setupDesktop);

afterEach(() => {
  app?.close();
  app = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** 插件列表的一项 */
const PLUGINS = [
  plugin('zz-mongo', {
    displayName: '文档库',
    subsystem: 'memory',
    version: '1.2.3',
    declaredProvides: ['zz-store'],
    providing: { 'zz-store': 1 },
  }),
  plugin('zz-agent', {
    displayName: '对话代理',
    subsystem: 'agent',
    state: 'pending',
    requiredServices: ['events', 'zz-store', 'zz-model'],
    optionalServices: ['zz-vision'],
    // 两个实例都提供 zz-model：各自追到自己的根
    lacking: [
      { service: 'zz-model', chain: ['zz-model'], root: { kind: 'disabled', instance: 'zz-model' } },
      {
        service: 'zz-model',
        chain: ['zz-model:backup'],
        root: { kind: 'error', instance: 'zz-model:backup', error: '连不上上游' },
      },
    ],
    tools: ['zz_read', 'zz_write'],
    commands: ['zz-reset'],
  }),
  plugin('zz-model', { displayName: '模型服务', subsystem: 'llm', state: 'disabled', declaredProvides: ['zz-model'] }),
  plugin('zz-model:backup', {
    displayName: '模型服务',
    subsystem: 'llm',
    state: 'error',
    error: '连不上上游',
    reusable: true,
    declaredProvides: ['zz-model'],
  }),
  plugin('zz-own', { displayName: '自定义', subsystem: 'zz-group' }),
  plugin('zz-plain', { displayName: '没归类' }),
  plugin('zz-ui', { displayName: '界面服务', subsystem: 'platform', self: true }),
  plugin('zz-sessions', {
    displayName: '会话服务',
    subsystem: 'session',
    declaredProvides: [SESSION_PROTOCOL],
    providing: { [SESSION_PROTOCOL]: 1 },
  }),
];

/** 正在关的插件：在等两个别的插件（实例 id） */
const CLOSING = plugin('zz-closing', {
  displayName: '收摊',
  subsystem: 'agent',
  state: 'deactivating',
  waitingFor: ['zz-mongo', 'zz-plain'],
});

/** 提供包管理服务的插件：市场的装卸更新由它做，失败的原因记在它的日志里 */
const PACKAGES_PLUGIN = plugin('zz-packages', {
  displayName: '包管理',
  declaredProvides: [PACKAGE_MANAGER],
  providing: { [PACKAGE_MANAGER]: 1 },
});

/** 插件列表与管理动作：动作按请求记下，改了状态再回列表 */
function pluginRest(rows: Array<Record<string, unknown>> = PLUGINS, extra: FakeRest = {}): FakeRest {
  return { '/api/plugins': () => ({ plugins: rows, secretRefCounts: {} }), ...extra };
}

const tree = () => within(screen.getByRole('navigation', { name: '插件' }));
const groups = () =>
  tree()
    .queryAllByRole('heading', { level: 3 })
    .map(heading => heading.textContent);
const detail = () => within(screen.getByRole('main'));
/** 管理动作做完后还要等回执、重取插件列表、几轮渲染才跳转，全量并行时这一串会超过 waitFor 默认的 1 秒；只等跳转，不计时 */
const AFTER_ACTION = { timeout: 5_000 };
const posts = (path: string) => restCalls().filter(call => call.method === 'POST' && call.path === path);
/** 依赖块里每个依赖一行：各段文字与按钮（链接）；已满足的只有一段文字 */
const needs = (relations: ReturnType<typeof within>) =>
  relations
    .getAllByRole('listitem')
    .map((item: HTMLElement) =>
      item.children.length > 0 ? [...item.children].map(child => child.textContent) : [item.textContent],
    );

describe('实例树', () => {
  it('按子系统分组：目录里的按目录顺序，目录外的原样排在后面，没声明的归「其他」；多实例挂在插件下面', async () => {
    app = await renderApp('/plugins', {}, pluginRest());
    await tree().findByRole('link', { name: '文档库' });
    expect(groups()).toEqual(['平台', 'Agent', 'LLM', '记忆', '会话', 'zz-group', '其他']);
    const llm = within(tree().getByRole('list', { name: 'LLM' }));
    expect(llm.getByRole('link', { name: /模型服务/ }).getAttribute('href')).toBe('/plugins/zz-model');
    expect(
      within(llm.getByRole('list', { name: '模型服务的其余实例' })).getByRole('link', { name: /backup/ }),
    ).toBeTruthy();
    expect(detail().getByText('选一个插件')).toBeTruthy();
  });

  it('左栏是抽屉的宽度下，「选一个插件」旁可以打开插件列表', async () => {
    stubViewport(900);
    app = await renderApp('/plugins', {}, pluginRest());
    const shell = document.querySelector('[data-phone]') as HTMLElement;
    expect(shell.dataset.drawer).toBeUndefined();
    fireEvent.click(await detail().findByRole('button', { name: '打开插件列表' }));
    expect(shell.dataset.drawer).toBe('left');
  });

  it('正常运行的行不写状态；缺服务、失败、已停用写短句，前两种行首有标记；「只看有问题的」只留它们', async () => {
    app = await renderApp('/plugins', {}, pluginRest());
    const row = async (name: RegExp | string) => (await tree().findByRole('link', { name })).textContent;
    expect(await row('文档库')).toBe('文档库');
    expect(await row(/对话代理/)).toBe('需要处理对话代理缺服务');
    expect(await row(/^模型服务/)).toBe('模型服务已停用');
    expect(await row(/backup/)).toBe('出错backup失败');

    fireEvent.click(tree().getByRole('switch', { name: '只看有问题的' }));
    expect(groups()).toEqual(['Agent', 'LLM']);
    expect(
      tree()
        .getAllByRole('link')
        .map(link => link.textContent),
    ).toEqual(['市场', '需要处理对话代理缺服务', '模型服务已停用', '出错backup失败']);
  });

  it('筛选：与全局搜索同一规则（显示名、包名、实例 id，去掉首尾空白、不分大小写），其余实例只留匹配的；与「只看有问题的」叠加，都不匹配时写明', async () => {
    // 另加模型服务一个没有问题的实例与一个名字带大写字母的插件
    const spare = plugin('zz-model:spare', { displayName: '模型服务', subsystem: 'llm', reusable: true });
    const speech = plugin('zz-speech', { displayName: 'TTS 朗读' });
    app = await renderApp('/plugins', {}, pluginRest([...PLUGINS, spare, speech]));
    const filter = await tree().findByRole('searchbox', { name: '筛选插件' });
    const links = () =>
      tree()
        .getAllByRole('link')
        .map(link => link.textContent);
    fireEvent.change(filter, { target: { value: ' 模型 ' } });
    expect(groups()).toEqual(['LLM']);
    expect(links()).toEqual(['市场', '模型服务已停用', '出错backup失败', 'spare']);
    fireEvent.change(filter, { target: { value: 'BACKUP' } });
    expect(links(), '主实例不匹配时照样作为上一级列出').toEqual(['市场', '模型服务已停用', '出错backup失败']);
    fireEvent.change(filter, { target: { value: 'tts' } });
    expect(links(), '名字里的大写也不分').toEqual(['市场', 'TTS 朗读']);
    fireEvent.change(filter, { target: { value: 'zz-mongo' } });
    expect(links()).toEqual(['市场', '文档库']);

    fireEvent.change(filter, { target: { value: 'zz-' } });
    fireEvent.click(tree().getByRole('switch', { name: '只看有问题的' }));
    expect(links(), '没有问题的其余实例不列').toEqual([
      '市场',
      '需要处理对话代理缺服务',
      '模型服务已停用',
      '出错backup失败',
    ]);
    fireEvent.change(filter, { target: { value: '代理' } });
    expect(links()).toEqual(['市场', '需要处理对话代理缺服务']);
    fireEvent.change(filter, { target: { value: '文档' } });
    expect(groups()).toEqual([]);
    expect(tree().getByText('没有匹配的插件')).toBeTruthy();
  });

  it('配置里有不合法的值的：运行中写「运行中」、带需要处理的标记，「只看有问题的」留着它', async () => {
    const lenient = plugin('zz-lenient', {
      displayName: '宽松',
      subsystem: 'agent',
      invalid: [{ path: 'mode', kind: 'invalid', code: 'not-option', message: '不是可选的值' }],
    });
    app = await renderApp('/plugins', {}, pluginRest([...PLUGINS, lenient]));
    expect((await tree().findByRole('link', { name: /宽松/ })).textContent).toBe('需要处理宽松运行中');
    fireEvent.click(tree().getByRole('switch', { name: '只看有问题的' }));
    expect(tree().getByRole('link', { name: /宽松/ })).toBeTruthy();
  });

  it('只在等别的插件启动的：写「等待启动」，不带标记；「只看有问题的」不留它', async () => {
    const patient = plugin('zz-patient', {
      displayName: '耐心',
      subsystem: 'agent',
      state: 'pending',
      waiting: [{ service: 'zz-store', chain: ['zz-mongo'], root: { kind: 'starting', instance: 'zz-mongo' } }],
    });
    app = await renderApp('/plugins', {}, pluginRest([...PLUGINS, patient]));
    expect((await tree().findByRole('link', { name: /耐心/ })).textContent).toBe('耐心等待启动');
    // 详情头部的原因写在等的根插件
    fireEvent.click(tree().getByRole('link', { name: /耐心/ }));
    expect(await detail().findByText('文档库', { selector: '.plugin-summary-reason' })).toBeTruthy();
    fireEvent.click(tree().getByRole('switch', { name: '只看有问题的' }));
    expect(tree().queryByRole('link', { name: /耐心/ })).toBeNull();
  });

  it('正在关的：写「正在关」，不带标记；「只看有问题的」不留它', async () => {
    app = await renderApp('/plugins', {}, pluginRest([...PLUGINS, CLOSING]));
    expect((await tree().findByRole('link', { name: /收摊/ })).textContent).toBe('收摊正在关');
    fireEvent.click(tree().getByRole('switch', { name: '只看有问题的' }));
    expect(tree().queryByRole('link', { name: /收摊/ })).toBeNull();
  });

  it('市场在树的顶上，打开着时是当前项、图标栏仍在「插件」；当前打开的插件是当前项，定义名是 market 的也一样', async () => {
    app = await renderApp('/plugins/market', {}, pluginRest([...PLUGINS, plugin('market', { displayName: '集市' })]));
    expect((await tree().findByRole('link', { name: '集市' })).getAttribute('aria-current')).toBe('page');
    fireEvent.click(tree().getByRole('link', { name: '市场' }));
    expect(app.where()).toBe('/market');
    expect(tree().getByRole('link', { name: '市场' }).getAttribute('aria-current')).toBe('page');
    const rail = within(screen.getByRole('navigation', { name: '图标栏' }));
    expect(rail.getByRole('link', { name: '插件' }).getAttribute('aria-current')).toBe('page');
  });

  it('树的头部可以重新扫描插件目录：扫完重取插件列表，Toast 写服务端的回执；扫不了时写原因', async () => {
    let listed = 0;
    let scan = (): unknown => ({ ok: true, loaded: ['zz-new'], message: '新加载 1 个插件' });
    app = await renderApp(
      '/plugins',
      {},
      pluginRest(PLUGINS, {
        '/api/plugins': () => {
          listed++;
          return { plugins: PLUGINS, secretRefCounts: {} };
        },
        '/api/plugins/scan': () => scan(),
      }),
    );
    await tree().findByRole('link', { name: '文档库' });
    const before = listed;
    fireEvent.click(tree().getByRole('button', { name: '重新扫描插件目录' }));
    expect(await screen.findByText('新加载 1 个插件')).toBeTruthy();
    expect(posts('/api/plugins/scan')).toHaveLength(1);
    expect(listed).toBeGreaterThan(before);

    scan = () => Response.json({ error: '没有插件来源服务，无法扫描' }, { status: 503 });
    fireEvent.click(tree().getByRole('button', { name: '重新扫描插件目录' }));
    const failed = (await screen.findByText('重新扫描插件目录失败：没有插件来源服务，无法扫描')).closest(
      '[role="alert"]',
    ) as HTMLElement;
    expect(
      within(failed).getByRole('link', { name: '查看日志' }).getAttribute('href'),
      '插件区的出错 Toast 链到提供界面的实例',
    ).toBe('/health/logs?plugin=zz-ui');
  });

  it('重新扫描在途时在实例树里点开另一个插件：扫完的回执照样写在 Toast 里', async () => {
    const scan = deferred<unknown>();
    app = await renderApp('/plugins/zz-mongo', {}, pluginRest(PLUGINS, { '/api/plugins/scan': () => scan.promise }));
    await tree().findByRole('link', { name: /对话代理/ });
    fireEvent.click(tree().getByRole('button', { name: '重新扫描插件目录' }));
    fireEvent.click(tree().getByRole('link', { name: /对话代理/ }));
    expect(app.where()).toBe('/plugins/zz-agent');
    await act(async () => scan.resolve({ ok: true, loaded: ['zz-new'], message: '新加载 1 个插件' }));
    expect(await screen.findByText('新加载 1 个插件')).toBeTruthy();
  });

  it('插件列表没取到：左栏写明原因，可以重试', async () => {
    let fail = true;
    app = await renderApp(
      '/plugins',
      {},
      {
        '/api/plugins': () =>
          fail
            ? Response.json({ error: '没有插件管理服务' }, { status: 500 })
            : { plugins: PLUGINS, secretRefCounts: {} },
      },
    );
    const alert = await tree().findByRole('alert');
    expect(alert.textContent).toContain('没有插件管理服务');
    expect(within(alert).queryByRole('link', { name: '查看日志' }), '插件列表没取到就指不出来源').toBeNull();
    fail = false;
    fireEvent.click(tree().getByRole('button', { name: '重试' }));
    expect(await tree().findByRole('link', { name: '文档库' })).toBeTruthy();
    fail = true;
    act(() => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
    const stale = await tree().findByRole('alert');
    expect(stale.textContent).toContain('没刷新成功');
    expect(within(stale).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-ui',
    );
  });
});

describe('没有装载的插件留下的配置与没人引用的密钥', () => {
  const LEFTOVERS = {
    plugins: PLUGINS,
    leftovers: [
      { instanceId: 'zz-gone', config: { apiKey: { $secret: 'zz-gone.apiKey' }, backup: { $secret: 'zz-shared' } } },
      { instanceId: 'zz-gone:2', config: { url: 'ws://127.0.0.1:0' } },
    ],
    unreferencedSecrets: ['zz-orphan'],
    secretRefCounts: { 'zz-gone.apiKey': 1, 'zz-shared': 2 },
  };
  /** 插件树下方一块的各行：标题与说明 */
  const rowsUnder = (heading: string) =>
    [...(tree().getByRole('heading', { name: heading }).closest('section') as HTMLElement).querySelectorAll('li')].map(
      li => li.querySelector('.attention-text')?.textContent,
    );

  it('列在插件树下方：段写实例 id 与只有它引用的密钥数，密钥写键名；不进「需要处理」', async () => {
    app = await renderApp('/plugins', {}, pluginRest(PLUGINS, { '/api/plugins': LEFTOVERS }));
    await tree().findByRole('heading', { name: '没有装载的插件留下的配置' });
    expect(rowsUnder('没有装载的插件留下的配置')).toEqual(['zz-gone含 1 个密钥', 'zz-gone:2']);
    expect(rowsUnder('没人引用的密钥')).toEqual(['zz-orphan']);
    const rail = within(screen.getByRole('navigation', { name: '图标栏' }));
    expect(rail.getByRole('link', { name: '运行状况' })).toBeTruthy();
  });

  it('删段与删密钥都先确认，取消不发请求；确认后发 DELETE，之后重取插件列表', async () => {
    let listed = 0;
    app = await renderApp(
      '/plugins',
      {},
      pluginRest(PLUGINS, {
        '/api/plugins': () => {
          listed++;
          return LEFTOVERS;
        },
        '/api/plugins/zz-gone/leftover': { ok: true, message: '已删除 zz-gone 的配置' },
        '/api/secrets/zz-orphan': { ok: true, message: '已删除密钥 zz-orphan' },
      }),
    );
    const deletes = () =>
      restCalls()
        .filter(call => call.method === 'DELETE')
        .map(call => call.path);
    fireEvent.click(await tree().findByRole('button', { name: '删除 zz-gone 的配置' }));
    const dialog = within(screen.getByRole('dialog', { name: '删除 zz-gone 的配置？' }));
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deletes()).toEqual([]);

    fireEvent.click(tree().getByRole('button', { name: '删除 zz-gone 的配置' }));
    const before = listed;
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '删除 zz-gone 的配置？' })).getByRole('button', { name: '删除' }),
    );
    await vi.waitFor(() => expect(deletes()).toEqual(['/api/plugins/zz-gone/leftover']));
    await vi.waitFor(() => expect(listed).toBeGreaterThan(before));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(tree().getByRole('button', { name: '删除密钥 zz-orphan' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '删除密钥 zz-orphan？' })).getByRole('button', { name: '删除' }),
    );
    await vi.waitFor(() => expect(deletes()).toEqual(['/api/plugins/zz-gone/leftover', '/api/secrets/zz-orphan']));
  });

  it('删除在途时在插件区里换了地址：删成功后确认框照样关上', async () => {
    const deletion = deferred<unknown>();
    app = await renderApp(
      ['/plugins', '/plugins/zz-mongo'],
      {},
      pluginRest(PLUGINS, { '/api/plugins': LEFTOVERS, '/api/plugins/zz-gone/leftover': () => deletion.promise }),
    );
    fireEvent.click(await tree().findByRole('button', { name: '删除 zz-gone 的配置' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '删除 zz-gone 的配置？' })).getByRole('button', { name: '删除' }),
    );
    expect(restCalls().filter(call => call.method === 'DELETE')).toHaveLength(1);
    app.back();
    await act(async () => {});
    expect(app.where()).toBe('/plugins');
    await act(async () => deletion.resolve({ ok: true, message: '已删除 zz-gone 的配置' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('没有留下的段也没有没人引用的密钥时，这一块不出现', async () => {
    app = await renderApp(
      '/plugins',
      {},
      pluginRest(PLUGINS, { '/api/plugins': { ...LEFTOVERS, leftovers: [], unreferencedSecrets: [] } }),
    );
    await tree().findByRole('link', { name: '文档库' });
    expect(tree().queryByRole('heading', { name: '没有装载的插件留下的配置' })).toBeNull();
    expect(tree().queryByRole('heading', { name: '没人引用的密钥' })).toBeNull();
  });
});

describe('详情', () => {
  it('服务端比客户端新时认不出的根：照收，写「原因见日志」，状态与标记照旧；认得的根缺字段时整张列表不认', async () => {
    const withRoot = (root: Record<string, unknown>) =>
      PLUGINS.map(row =>
        row.instanceId === 'zz-agent' ? { ...row, lacking: [{ service: 'zz-model', chain: ['zz-model'], root }] } : row,
      );
    app = await renderApp('/plugins/zz-agent', {}, pluginRest(withRoot({ kind: 'zz-future', instance: 'zz-model' })));
    expect((await tree().findByRole('link', { name: /对话代理/ })).textContent).toBe('需要处理对话代理缺服务');
    expect(await detail().findAllByText('模型服务，原因见日志')).toHaveLength(2);
    app.close();

    app = await renderApp('/plugins/zz-agent', {}, pluginRest(withRoot({ kind: 'cycle' })));
    expect((await tree().findByRole('alert')).textContent).toContain('插件 zz-agent 缺的服务认不出');
  });

  it.each([
    [['zz-mongo', 'zz-plain'], '在等 文档库、没归类'],
    [[], undefined],
  ])('正在关的：头部写「正在关」，原因写它在等的插件，没在等别的插件时不写（在等 %j）', async (waitingFor, reason) => {
    app = await renderApp('/plugins/zz-closing', {}, pluginRest([...PLUGINS, { ...CLOSING, waitingFor }]));
    expect(await detail().findByText('正在关', { selector: '.plugin-summary-status .status-text span' })).toBeTruthy();
    expect(document.querySelector('.plugin-summary-reason')?.textContent).toBe(reason);
  });

  it('头部写包名、版本、状态与原因；停用、重载按实例发，做完重取列表；出错用 Toast 写原因', async () => {
    let state = 'active';
    app = await renderApp(
      '/plugins/zz-mongo',
      {},
      pluginRest(undefined, {
        '/api/plugins': () => ({
          plugins: PLUGINS.map(row => (row.instanceId === 'zz-mongo' ? { ...row, state } : row)),
        }),
        '/api/plugins/zz-mongo/disable': () => {
          state = 'disabled';
          return { ok: true, message: '插件 zz-mongo 已停用' };
        },
        '/api/plugins/zz-mongo/reload': () => Response.json({ error: '插件 zz-mongo 当前不接受重载' }, { status: 409 }),
        '/api/plugins/zz-mongo/enable': () => {
          state = 'active';
          return { ok: true };
        },
      }),
    );
    const summary = within(
      await detail()
        .findByText('zz-mongo，版本 1.2.3')
        .then(node => node.parentElement as HTMLElement),
    );
    expect(summary.getByText('运行中')).toBeTruthy();
    fireEvent.click(summary.getByRole('button', { name: '重载' }));
    const failed = await screen.findByRole('alert');
    expect(failed.textContent).toContain('重载失败：插件 zz-mongo 当前不接受重载');
    expect(
      within(failed).getByRole('link', { name: '查看日志' }).getAttribute('href'),
      '插件详情里的出错 Toast 链到这个插件的日志',
    ).toBe('/health/logs?plugin=zz-mongo');
    fireEvent.click(summary.getByRole('button', { name: '停用' }));
    expect(await summary.findByText('已停用')).toBeTruthy();
    expect(summary.queryByRole('button', { name: '重载' })).toBeNull();
    fireEvent.click(summary.getByRole('button', { name: '启用' }));
    expect(await summary.findByText('运行中')).toBeTruthy();
    expect(posts('/api/plugins/zz-mongo/disable')).toHaveLength(1);
    expect(posts('/api/plugins/zz-mongo/enable')).toHaveLength(1);
  });

  it('英文界面下点 Enable：转圈的是 Enable 那个按钮（正在做的按动作认，不按显示的字）', async () => {
    let release = () => {};
    const pending = () => new Promise(resolve => (release = () => resolve({ ok: true })));
    app = await renderApp(
      '/plugins/zz-model',
      {},
      { ...language(['en']), ...pluginRest(undefined, { '/api/plugins/zz-model/enable': pending }) },
    );
    const enable = await detail().findByRole('button', { name: 'Enable' });
    fireEvent.click(enable);
    await vi.waitFor(() => expect(enable.getAttribute('aria-busy')).toBe('true'));
    expect(detail().queryAllByRole('button', { busy: true })).toEqual([enable]);
    await act(async () => release());
  });

  it('英文界面显示配置表标题、可按会话设置的标记、密钥一行、会重载的提示与未保存的提示', async () => {
    const conf = plugin('zz-conf', {
      displayName: '配置插件',
      configSchema: {
        apiKey: { type: 'string', label: '密钥', secret: true },
        folder: { type: 'string', label: '目录' },
        depth: { type: 'number', label: '深度', default: 1, session: { prominence: 'advanced' } },
      },
      config: { apiKey: { $secret: 'conf.apiKey' } },
    });
    app = await renderApp('/plugins/zz-conf', {}, { ...language(['en']), ...pluginRest([conf]) });
    const heading = await detail().findByRole('heading', { name: 'Configuration' });
    const form = within(heading.closest('.config-form') as HTMLElement);
    expect(form.getByText('Settable per session')).toBeTruthy();
    expect(form.getByText('Set (key conf.apiKey)')).toBeTruthy();
    expect(form.getByRole('button', { name: 'Replace 密钥' })).toBeTruthy();
    fireEvent.change(form.getByLabelText('目录'), { target: { value: 'notes' } });
    expect(form.getByText('Saving reloads the plugin')).toBeTruthy();
    expect(form.getByText('1 unsaved change. Saving reloads the plugin')).toBeTruthy();
    expect(form.getByRole('button', { name: 'Save and reload' })).toBeTruthy();
  });

  it('界面所在的插件：停用、卸载不可点，写明原因；重载照常', async () => {
    app = await renderApp('/plugins/zz-ui', {}, pluginRest());
    expect(await detail().findByText('这个界面由它提供，不能从界面停用或卸载。')).toBeTruthy();
    for (const name of ['停用', '卸载']) {
      expect((detail().getByRole('button', { name }) as HTMLButtonElement).disabled, name).toBe(true);
    }
    expect((detail().getByRole('button', { name: '重载' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('依赖与贡献：宿主自己提供的服务不列；缺的服务写链与根，根停用一键启用、根失败去处理它；另写提供的服务、工具、指令', async () => {
    app = await renderApp(
      '/plugins/zz-agent',
      {},
      pluginRest(undefined, { '/api/plugins/zz-model/enable': { ok: true } }),
    );
    const relations = within(
      (await detail().findByRole('heading', { name: '依赖与贡献' })).closest('section') as HTMLElement,
    );
    expect(relations.getByText('zz-store（文档库）')).toBeTruthy();
    expect(relations.queryByText(/events/)).toBeNull();
    expect(relations.getByText('zz_read、zz_write')).toBeTruthy();
    expect(relations.getByText('/zz-reset')).toBeTruthy();
    // 两个实例都提供它，各自追到自己的根：停用的一键启用，失败的去它的详情处理（启用只是重试，配置错了还会失败）
    expect(needs(relations)).toEqual([
      ['zz-model：缺', '模型服务，已停用', '启用 模型服务'],
      ['zz-model：缺', '模型服务（backup），失败：连不上上游', '去处理 模型服务（backup）'],
      ['zz-store（文档库）'],
    ]);
    expect(relations.getByRole('link', { name: '去处理 模型服务（backup）' }).getAttribute('href')).toBe(
      '/plugins/zz-model%3Abackup',
    );
    fireEvent.click(relations.getByRole('button', { name: '启用 模型服务' }));
    await vi.waitFor(() => expect(posts('/api/plugins/zz-model/enable')).toHaveLength(1));
    expect(detail().getByText('缺服务')).toBeTruthy();
    expect(
      detail().getByText('模型服务，已停用；模型服务（backup），失败：连不上上游', {
        selector: '.plugin-summary-reason',
      }),
    ).toBeTruthy();
  });

  it('依赖块里启用根插件没成：Toast 写启用的是谁，「查看日志」去被启用的插件', async () => {
    app = await renderApp(
      '/plugins/zz-agent',
      {},
      pluginRest(undefined, {
        '/api/plugins/zz-model/enable': () => Response.json({ error: '配置文件写不进去' }, { status: 409 }),
      }),
    );
    const relations = within(
      (await detail().findByRole('heading', { name: '依赖与贡献' })).closest('section') as HTMLElement,
    );
    fireEvent.click(relations.getByRole('button', { name: '启用 模型服务' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('启用 模型服务失败：配置文件写不进去');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-model',
    );
  });

  it.each([
    {
      name: '根待配置：去配置根插件',
      lacking: [
        {
          service: 'zz-x',
          chain: ['zz-keyless'],
          root: { kind: 'error', instance: 'zz-keyless', error: '缺少配置项 apiKey' },
        },
      ],
      need: ['zz-x：缺', '没钥匙，待配置：apiKey', '去配置 没钥匙'],
      href: '/plugins/zz-keyless#config',
    },
    {
      name: '根在运行却没在提供：写它没提供的服务，去根插件的详情',
      lacking: [
        {
          service: 'zz-x',
          chain: ['zz-keyless'],
          root: { kind: 'withdrawn', instance: 'zz-keyless', service: 'zz-x' },
        },
      ],
      need: ['zz-x：缺', '没钥匙，在运行但没有提供 zz-x', '去处理 没钥匙'],
      href: '/plugins/zz-keyless',
    },
    {
      name: '没有提供者：只写说明，不加按钮',
      lacking: [{ service: 'zz-x', chain: [], root: { kind: 'unprovided', service: 'zz-x' } }],
      need: ['zz-x：缺', '没有已装的插件提供 zz-x，可以在插件市场按服务搜 zz-x'],
    },
    {
      name: '成环：点名环上的插件',
      lacking: [
        { service: 'zz-x', chain: ['zz-keyless'], root: { kind: 'cycle', instances: ['zz-probe', 'zz-keyless'] } },
      ],
      need: ['zz-x：缺', '没钥匙，互相等待成环：探针、没钥匙'],
    },
    {
      name: '在等：写等待谁启动',
      waiting: [{ service: 'zz-x', chain: ['zz-keyless'], root: { kind: 'starting', instance: 'zz-keyless' } }],
      need: ['zz-x：等待 没钥匙 启动'],
    },
  ])('依赖块里每种根的写法：$name', async ({ lacking = [], waiting = [], need, href }) => {
    const rows = [
      ...PLUGINS,
      plugin('zz-probe', { displayName: '探针', state: 'pending', requiredServices: ['zz-x'], lacking, waiting }),
      plugin('zz-keyless', {
        displayName: '没钥匙',
        state: 'error',
        error: '缺少配置项 apiKey',
        declaredProvides: ['zz-x'],
        unconfigured: ['apiKey'],
      }),
    ];
    app = await renderApp('/plugins/zz-probe', {}, pluginRest(rows));
    const relations = within(
      (await detail().findByRole('heading', { name: '依赖与贡献' })).closest('section') as HTMLElement,
    );
    expect(needs(relations)).toEqual([need]);
    if (href) expect(relations.getByRole('link').getAttribute('href')).toBe(href);
  });

  it('依赖块里的提供者：要的服务写此刻在提供它的插件；可选的有人在提供时写在提供的，没人提供时写声明要提供它的、注明没在提供', async () => {
    const rows = [
      plugin('zz-user', { displayName: '用户', requiredServices: ['zz-db'], optionalServices: ['zz-eye', 'zz-ear'] }),
      plugin('zz-db-a', { displayName: '库甲', declaredProvides: ['zz-db'], providing: { 'zz-db': 1 } }),
      plugin('zz-db-b', { displayName: '库乙', state: 'disabled', declaredProvides: ['zz-db'] }),
      plugin('zz-eye-off', { displayName: '看图乙', state: 'disabled', declaredProvides: ['zz-eye'] }),
      // 读不到包清单的插件，按此刻的登记认出
      plugin('zz-eye-on', { displayName: '看图甲', providing: { 'zz-eye': 1 } }),
      plugin('zz-ear', { displayName: '听写', state: 'error', error: '连不上', declaredProvides: ['zz-ear'] }),
    ];
    app = await renderApp('/plugins/zz-user', {}, pluginRest(rows));
    const relations = within(
      (await detail().findByRole('heading', { name: '依赖与贡献' })).closest('section') as HTMLElement,
    );
    expect(needs(relations)).toEqual([['zz-db（库甲）']]);
    expect(relations.getByText('zz-eye（看图甲）、zz-ear（听写，没在提供）')).toBeTruthy();
  });

  describe('提供的服务：包清单声明要提供的与此刻在提供的并排写，对不上的标出来', () => {
    /** 打开 zz-host 的详情，取依赖块 */
    async function provided(fields: Record<string, unknown>) {
      app = await renderApp(
        '/plugins/zz-host',
        {},
        pluginRest([plugin('zz-host', { displayName: '宿主插件', ...fields })]),
      );
      return (await detail().findByRole('heading', { name: '依赖与贡献' })).closest('section') as HTMLElement;
    }
    /** 依赖块里名目为 label 的那一项的内容；没有这一项为 undefined */
    const itemOf = (block: HTMLElement, label: string) =>
      [...block.querySelectorAll('dt')].find(dt => dt.textContent === label)?.nextElementSibling ?? undefined;
    /** 一项里逐行的各段文字 */
    const linesOf = (item: Element | undefined) =>
      [...(item?.querySelectorAll('li') ?? [])].map(li =>
        li.children.length > 0 ? [...li.children].map(child => child.textContent) : [li.textContent],
      );
    /** 标成需要处理的文字 */
    const flagged = (block: HTMLElement) =>
      [...block.querySelectorAll('[data-state="attention"]')].map(node => node.textContent);

    it('声明了并且在提供：两项各列服务，在提供的多于一条时写条数，不标问题', async () => {
      const block = await provided({
        declaredProvides: ['zz-llm', 'zz-store'],
        providing: { 'zz-llm': 3, 'zz-store': 1 },
      });
      expect(itemOf(block, '声明提供的服务')?.textContent).toBe('zz-llm、zz-store');
      expect(linesOf(itemOf(block, '正在提供的服务'))).toEqual([['zz-llm（3 条）'], ['zz-store']]);
      expect(flagged(block)).toEqual([]);
    });

    it.each([
      ['停用的', { state: 'disabled' }, '已停用，暂时没有提供 zz-llm、zz-store'],
      ['启动中的', { state: 'activating' }, '启动中，暂时没有提供 zz-llm、zz-store'],
      [
        '等着别的插件的',
        {
          state: 'pending',
          waiting: [{ service: 'zz-db', chain: ['zz-db'], root: { kind: 'starting', instance: 'zz-db' } }],
        },
        '等待启动，暂时没有提供 zz-llm、zz-store',
      ],
      ['失败的', { state: 'error', error: '连不上上游' }, '失败，暂时没有提供 zz-llm、zz-store'],
    ])('声明了却没在提供，插件是%s：照它的状态写，不标问题', async (_name, fields, line) => {
      const block = await provided({ declaredProvides: ['zz-llm', 'zz-store'], ...fields });
      expect(itemOf(block, '声明提供的服务')?.textContent).toBe('zz-llm、zz-store');
      expect(linesOf(itemOf(block, '正在提供的服务'))).toEqual([[line]]);
      expect(flagged(block)).toEqual([]);
    });

    it('声明了却没在提供，插件在运行：标成需要处理', async () => {
      const block = await provided({ declaredProvides: ['zz-llm', 'zz-store'], providing: { 'zz-llm': 2 } });
      expect(linesOf(itemOf(block, '正在提供的服务'))).toEqual([
        ['zz-llm（2 条）'],
        ['zz-store', '声明了，却没有提供'],
      ]);
      expect(flagged(block)).toEqual(['声明了，却没有提供']);
    });

    it('没声明却在提供：标出插件包没有声明的那个', async () => {
      const block = await provided({ declaredProvides: ['zz-llm'], providing: { 'zz-llm': 1, 'zz-extra': 2 } });
      expect(itemOf(block, '声明提供的服务')?.textContent).toBe('zz-llm');
      expect(linesOf(itemOf(block, '正在提供的服务'))).toEqual([['zz-llm'], ['zz-extra（2 条）', '插件包里没有声明']]);
      expect(flagged(block)).toEqual(['插件包里没有声明']);
    });

    it('读不到包清单（宿主没有插件来源）：只列在提供的，没有声明那一项，也不标对不上', async () => {
      const block = await provided({ providing: { 'zz-llm': 2, 'zz-store': 1 } });
      expect(itemOf(block, '声明提供的服务')).toBeUndefined();
      expect(linesOf(itemOf(block, '正在提供的服务'))).toEqual([['zz-llm（2 条）'], ['zz-store']]);
      expect(flagged(block)).toEqual([]);

      app?.close();
      app = await renderApp('/plugins/zz-host', {}, pluginRest([plugin('zz-host', { state: 'disabled' })]));
      expect(await detail().findByText('已停用')).toBeTruthy();
      expect(
        detail().queryByRole('heading', { name: '依赖与贡献' }),
        '既没有声明的也没有在提供的：不出这一块',
      ).toBeNull();
    });
  });

  it('服务偏好取不到服务列表时写明原因，重试成功且没有可选服务时收起', async () => {
    let fail = true;
    app = await renderApp(
      '/plugins/zz-agent',
      {},
      pluginRest([plugin('zz-agent', { requiredServices: ['zz-store'] })], {
        '/api/services': () => (fail ? Response.json({ error: '服务不可用' }, { status: 500 }) : { services: {} }),
      }),
    );
    const alert = await detail().findByRole('alert');
    expect(alert.textContent).toContain('服务列表没取到：服务不可用');
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await vi.waitFor(() => expect(detail().queryByRole('heading', { name: '服务偏好' })).toBeNull());
  });

  it('服务偏好：它声明的、有几个提供者的服务各一行，写本插件偏好或跟随全局与此刻用的那一家及依据；改选与「跟随全局」按实例发，所选的不在时写明；依据认不出的选中项不认', async () => {
    const provider = (contextId: string, displayName: string) => ({
      contextId,
      displayName,
      priority: 0,
      exclusive: false,
    });
    const services = {
      services: {
        'zz-store': { providers: [provider('zz-mongo', '文档库'), provider('zz-lite', '本地库')], preferred: null },
        'zz-vision': { providers: [provider('zz-eye', '看图'), provider('zz-eye2', '看图二')], preferred: 'zz-eye' },
        'zz-model': { providers: [provider('zz-model', '模型服务')], preferred: null },
        'zz-other': { providers: [provider('zz-x', '甲'), provider('zz-y', '乙')], preferred: null },
      },
    };
    const agent = plugin('zz-agent', {
      requiredServices: ['events', 'zz-store', 'zz-model'],
      optionalServices: ['zz-vision'],
      servicePreferences: { 'zz-vision': 'zz-eye2' },
      serviceSelections: {
        'zz-store': { contextId: 'zz-mongo', basis: 'rank' },
        'zz-vision': { contextId: 'zz-eye2', basis: 'plugin' },
      },
    });
    const own = (service: string) => `/api/plugins/zz-agent/services/${service}/prefer`;
    app = await renderApp(
      '/plugins/zz-agent',
      {},
      pluginRest([agent], {
        '/api/services': services,
        [own('zz-store')]: { ok: true },
        [own('zz-vision')]: { ok: true },
      }),
    );
    const block = within(
      (await detail().findByRole('heading', { name: '服务偏好' })).closest('section') as HTMLElement,
    );
    expect(block.getByText(/不需要让这个插件改用别家、也不需要它固定用某一家时，别设/)).toBeTruthy();
    const row = (label: string) => within(block.getByRole('group', { name: label }));
    expect(block.queryByRole('group', { name: 'zz-model' })).toBeNull();
    expect(block.queryByRole('group', { name: 'zz-other' })).toBeNull();
    expect(row('zz-store').getByText('跟随全局偏好')).toBeTruthy();
    expect(row('zz-store').queryByText('本插件偏好')).toBeNull();
    expect(row('zz-vision').getByText('看图二')).toBeTruthy();
    expect(row('zz-vision').getByText('本插件偏好')).toBeTruthy();
    expect(row('zz-store').getByText('现在用：文档库（没有偏好，按优先级）')).toBeTruthy();
    expect(row('zz-vision').getByText('现在用：看图二（本插件偏好）')).toBeTruthy();

    fireEvent.click(row('zz-store').getByRole('button', { name: /zz-store/ }));
    choose(row('zz-store').getByRole('combobox', { name: 'zz-store' }), '本地库');
    await vi.waitFor(() => expect(posts(own('zz-store')).map(call => call.body)).toEqual([{ contextId: 'zz-lite' }]));
    fireEvent.click(row('zz-vision').getByRole('button', { name: '跟随全局' }));
    await vi.waitFor(() =>
      expect(restCalls().filter(call => call.method === 'DELETE' && call.path === own('zz-vision'))).toHaveLength(1),
    );
    app.close();

    const gone = plugin('zz-agent', {
      optionalServices: ['zz-vision'],
      servicePreferences: { 'zz-vision': 'zz-eye3' },
      serviceSelections: { 'zz-vision': { contextId: 'zz-eye', basis: 'global' } },
    });
    app = await renderApp('/plugins/zz-agent', {}, pluginRest([gone], { '/api/services': services }));
    expect(await detail().findByText('这一家现在不在，现在用：看图（全局偏好）')).toBeTruthy();
    app.close();

    const unknown = plugin('zz-agent', {
      optionalServices: ['zz-vision'],
      serviceSelections: { 'zz-vision': { contextId: 'zz-eye', basis: 'zz-later' } },
    });
    app = await renderApp('/plugins/zz-agent', {}, pluginRest([unknown], { '/api/services': services }));
    await detail().findByRole('group', { name: 'zz-vision' });
    expect(detail().queryByText(/现在用/), '依据不是约定的三种之一的那一条不认').toBeNull();
  });

  it('页面：只列页面名，插件页面与设置里的一节可以点开，会话面板只写名字；没有页面时整块不出现', async () => {
    const pages = [
      { ...BOARD, instance: 'zz-mongo' },
      { ...SETTINGS_PAGE, instance: 'zz-mongo' },
      { ...NOTES, instance: 'zz-mongo' },
      { ...ROSTER, instance: 'zz-mongo' },
    ];
    app = await renderApp('/plugins/zz-mongo', {}, pluginRest(undefined, { '/api/pages': { pages } }));
    const block = within((await detail().findByRole('heading', { name: '页面' })).closest('section') as HTMLElement);
    expect(block.getByRole('link', { name: '看板' }).getAttribute('href')).toBe('/p/zz-mongo/board');
    expect(block.getByRole('link', { name: '权限' }).getAttribute('href')).toBe('/settings/p/zz-mongo/auth');
    expect(block.queryByRole('link', { name: '笔记' })).toBeNull();
    expect(block.getAllByRole('listitem').map(item => item.textContent)).toEqual(['看板', '权限', '笔记', '子会话']);
    app.close();

    app = await renderApp('/plugins/zz-own', {}, pluginRest(undefined, { '/api/pages': { pages } }));
    await detail().findByText('运行中');
    expect(detail().queryByRole('heading', { name: '页面' })).toBeNull();
    expect(detail().queryByRole('heading', { name: '依赖与贡献' })).toBeNull();
  });

  it('实例：列出全部实例；新建写错了原因写在框下，新建成功跳到新实例；移除先确认', async () => {
    const created: unknown[] = [];
    app = await renderApp(
      '/plugins/zz-model',
      {},
      pluginRest(
        PLUGINS.map(row => (row.name === 'zz-model' ? { ...row, reusable: true } : row)),
        {
          '/api/plugins/zz-model/instances': ({ body }: FakeRequest) => {
            created.push(body);
            const { suffix } = body as { suffix: string };
            return suffix === 'bad name'
              ? Response.json({ error: 'suffix 只能包含字母、数字、下划线和连字符' }, { status: 400 })
              : { ok: true, instanceId: `zz-model:${suffix}`, message: `已创建实例 zz-model:${suffix}` };
          },
          '/api/plugins/zz-model%3Abackup/instance': { ok: true },
        },
      ),
    );
    const block = within((await detail().findByRole('heading', { name: '实例' })).closest('section') as HTMLElement);
    expect(block.getAllByRole('link').map(link => link.textContent)).toEqual(['主实例已停用', '出错backup失败']);
    fireEvent.change(block.getByLabelText('新实例的名字'), { target: { value: 'bad name' } });
    fireEvent.click(block.getByRole('button', { name: '新建实例' }));
    expect(block.getByLabelText<HTMLInputElement>('新实例的名字').disabled).toBe(true);
    expect(await block.findByText('suffix 只能包含字母、数字、下划线和连字符')).toBeTruthy();
    fireEvent.change(block.getByLabelText('新实例的名字'), { target: { value: 'vision' } });
    fireEvent.click(block.getByRole('button', { name: '新建实例' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/plugins/zz-model%3Avision'), AFTER_ACTION);
    expect(created).toEqual([{ suffix: 'bad name' }, { suffix: 'vision' }]);
  });

  it('在主实例页面移除其余实例、新建实例失败：出错 Toast 的「查看日志」分别链到被移除的实例与提供界面的实例', async () => {
    app = await renderApp(
      '/plugins/zz-model',
      {},
      pluginRest(
        PLUGINS.map(row => (row.name === 'zz-model' ? { ...row, reusable: true } : row)),
        {
          '/api/plugins/zz-model/instances': () => Response.json({ error: '配置文件写不进去' }, { status: 500 }),
          '/api/plugins/zz-model%3Abackup/instance': () => Response.json({ error: '实例停不下来' }, { status: 500 }),
        },
      ),
    );
    const block = within((await detail().findByRole('heading', { name: '实例' })).closest('section') as HTMLElement);
    fireEvent.click(
      within(block.getByRole('link', { name: /backup/ }).closest('li') as HTMLElement).getByRole('button', {
        name: '更多',
      }),
    );
    fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '移除实例「backup」？' })).getByRole('button', { name: '移除' }),
    );
    const removed = await screen.findByRole('alert');
    expect(removed.textContent).toContain('移除实例失败：实例停不下来');
    expect(within(removed).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-model%3Abackup',
    );
    fireEvent.click(within(removed).getByRole('button', { name: '关闭' }));

    fireEvent.change(block.getByLabelText('新实例的名字'), { target: { value: 'vision' } });
    fireEvent.click(block.getByRole('button', { name: '新建实例' }));
    const created = await screen.findByRole('alert');
    expect(created.textContent).toContain('新建实例失败：配置文件写不进去');
    expect(within(created).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-ui',
    );
  });

  it('移除实例先确认，确认后发 DELETE；移除的是正在看的实例时回到主实例', async () => {
    app = await renderApp(
      '/plugins/zz-model%3Abackup',
      {},
      pluginRest(undefined, { '/api/plugins/zz-model%3Abackup/instance': { ok: true } }),
    );
    const block = within((await detail().findByRole('heading', { name: '实例' })).closest('section') as HTMLElement);
    fireEvent.click(
      within(block.getByRole('link', { name: /backup/ }).closest('li') as HTMLElement).getByRole('button', {
        name: '更多',
      }),
    );
    fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
    const dialog = within(screen.getByRole('dialog', { name: '移除实例「backup」？' }));
    fireEvent.click(dialog.getByRole('button', { name: '移除' }));
    await vi.waitFor(() =>
      expect(
        restCalls()
          .filter(call => call.method === 'DELETE')
          .map(call => call.path),
      ).toEqual(['/api/plugins/zz-model%3Abackup/instance']),
    );
    await vi.waitFor(() => expect(app?.where()).toBe('/plugins/zz-model'), AFTER_ACTION);
  });

  it('其余实例的详情头部有「移除实例」（手机上实例行没有「更多」）：先确认，确认后发 DELETE、回到主实例；主实例没有', async () => {
    stubViewport(390);
    app = await renderApp(
      '/plugins/zz-model%3Abackup',
      {},
      pluginRest(undefined, { '/api/plugins/zz-model%3Abackup/instance': { ok: true } }),
    );
    const summary = () => within(document.querySelector('.plugin-summary') as HTMLElement);
    await vi.waitFor(() => expect(summary().getByRole('button', { name: '移除实例' })).toBeTruthy());
    expect(summary().queryByRole('button', { name: '卸载' })).toBeNull();
    fireEvent.click(summary().getByRole('button', { name: '移除实例' }));
    const dialog = within(screen.getByRole('dialog', { name: '移除实例「backup」？' }));
    fireEvent.click(dialog.getByRole('button', { name: '移除' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/plugins/zz-model'), AFTER_ACTION);
    expect(
      restCalls()
        .filter(call => call.method === 'DELETE')
        .map(call => call.path),
    ).toEqual(['/api/plugins/zz-model%3Abackup/instance']);
    expect(summary().queryByRole('button', { name: '移除实例' })).toBeNull();
    expect(summary().getByRole('button', { name: '卸载' })).toBeTruthy();
  });

  it('新建实例的回执先到、插件列表的变化随后推来：等最新的一次取回再跳，不闪「没有这个插件」', async () => {
    const rows = PLUGINS.map(row => (row.name === 'zz-model' ? { ...row, reusable: true } : row));
    const vision = plugin('zz-model:vision', { displayName: '模型服务', subsystem: 'llm', reusable: true });
    let created = false;
    const answers: Array<() => void> = [];
    app = await renderApp(
      '/plugins/zz-model',
      {},
      pluginRest(rows, {
        '/api/plugins': () =>
          created
            ? new Promise(resolve => answers.push(() => resolve({ plugins: [...rows, vision], secretRefCounts: {} })))
            : { plugins: rows, secretRefCounts: {} },
        '/api/plugins/zz-model/instances': () => {
          created = true;
          return { ok: true, instanceId: 'zz-model:vision', message: '已创建实例 zz-model:vision' };
        },
      }),
    );
    const block = within((await detail().findByRole('heading', { name: '实例' })).closest('section') as HTMLElement);
    fireEvent.change(block.getByLabelText('新实例的名字'), { target: { value: 'vision' } });
    fireEvent.click(block.getByRole('button', { name: '新建实例' }));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    act(() => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => {});
    expect(app.where()).toBe('/plugins/zz-model');
    act(() => answers[1]());
    await vi.waitFor(() => expect(app?.where()).toBe('/plugins/zz-model%3Avision'), AFTER_ACTION);
    expect(detail().queryByText('没有这个插件')).toBeNull();
    expect(await detail().findByText('backup', { exact: false })).toBeTruthy();
  });

  it('卸载先确认（列出依赖它的），卸掉后回到插件区；没卸成时 Toast 写服务层给的原因、链到包管理的日志；勾上才同时删除配置', async () => {
    let refuse = true;
    const rows = [
      ...PLUGINS.map(row =>
        row.instanceId === 'zz-mongo'
          ? { ...row, configSection: true, config: { uri: { $secret: 'zz-mongo.uri' } } }
          : row,
      ),
      PACKAGES_PLUGIN,
    ];
    app = await renderApp(
      '/plugins/zz-mongo',
      {},
      pluginRest(undefined, {
        '/api/plugins': () => ({ plugins: rows, secretRefCounts: { 'zz-mongo.uri': 1 } }),
        '/api/marketplace/depgraph?name=zz-mongo': {
          upstream: { name: 'zz-mongo', present: true, children: [] },
          downstream: {
            name: 'zz-mongo',
            present: true,
            children: [{ name: 'zz-agent', present: true, children: [] }],
          },
          services: { required: [], provides: ['zz-store'] },
          serviceDependents: ['zz-agent'],
        },
        '/api/marketplace/uninstall': () =>
          refuse
            ? { ok: false, message: '卸载会破坏依赖：zz-agent 依赖此插件提供的服务' }
            : { ok: true, message: '插件 zz-mongo 已卸载' },
      }),
    );
    fireEvent.click(await detail().findByRole('button', { name: '卸载' }));
    const dialog = within(screen.getByRole('dialog', { name: '卸载「文档库」？' }));
    expect(await dialog.findByText('依赖它提供的服务（卸载会被拒）')).toBeTruthy();
    expect(dialog.getAllByText('zz-agent')).toHaveLength(2);
    expect(document.activeElement?.textContent).toBe('取消');
    fireEvent.click(dialog.getByRole('button', { name: '卸载' }));
    const refused = await screen.findByRole('alert');
    expect(refused.textContent).toContain('卸载失败：卸载会破坏依赖');
    expect(within(refused).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-packages',
    );
    refuse = false;
    fireEvent.click(dialog.getByRole('checkbox', { name: '同时删除配置（含 1 个密钥）' }));
    fireEvent.click(dialog.getByRole('button', { name: '卸载' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/plugins'), AFTER_ACTION);
    expect(posts('/api/marketplace/uninstall').map(call => call.body)).toEqual([
      { name: 'zz-mongo', removeConfig: false },
      { name: 'zz-mongo', removeConfig: true },
    ]);
  });

  it('「同时删除配置」看配置文件里有没有它的段（configSection）：空段也给删；配置文件里没有段的不给，哪怕运行态配置不空', async () => {
    const rows = [
      ...PLUGINS,
      plugin('zz-blank', { displayName: '空段', configSection: true }),
      plugin('zz-bare', { displayName: '无段', config: { timeoutMs: 30 } }),
    ];
    app = await renderApp('/plugins/zz-blank', {}, pluginRest(rows));
    fireEvent.click(await detail().findByRole('button', { name: '卸载' }));
    const blank = within(screen.getByRole('dialog', { name: '卸载「空段」？' }));
    const checkbox = () => screen.getByRole<HTMLInputElement>('checkbox', { name: '同时删除配置' });
    expect(checkbox().checked).toBe(false);
    fireEvent.click(checkbox());
    fireEvent.click(blank.getByRole('button', { name: '取消' }));
    fireEvent.click(detail().getByRole('button', { name: '卸载' }));
    expect(checkbox().checked).toBe(false);
    app.close();

    app = await renderApp('/plugins/zz-bare', {}, pluginRest(rows));
    fireEvent.click(await detail().findByRole('button', { name: '卸载' }));
    const bare = within(screen.getByRole('dialog', { name: '卸载「无段」？' }));
    expect(bare.getByText(/它的代码会删掉/)).toBeTruthy();
    expect(bare.queryByRole('checkbox')).toBeNull();
  });

  it('不在列表里的插件：写明没有这个插件，链到市场', async () => {
    app = await renderApp('/plugins/zz-gone', {}, pluginRest());
    expect(await detail().findByText('没有这个插件')).toBeTruthy();
    expect(detail().getByRole('link', { name: '去市场' }).getAttribute('href')).toBe('/market');
  });
});

describe('没有会话服务', () => {
  it('提供会话协议的插件缺服务：写它的链与根，按钮去根插件', async () => {
    const rows = PLUGINS.map(row =>
      row.instanceId === 'zz-sessions'
        ? {
            ...row,
            state: 'pending',
            providing: {},
            lacking: [
              {
                service: 'zz-store',
                chain: ['zz-mongo'],
                root: { kind: 'error', instance: 'zz-mongo', error: '连不上数据库' },
              },
            ],
          }
        : row.instanceId === 'zz-mongo'
          ? { ...row, state: 'error', error: '连不上数据库' }
          : row,
    );
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, pluginRest(rows));
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    const main = within(screen.getByRole('main'));
    expect(await main.findByText('会话服务 → 文档库，失败：连不上数据库')).toBeTruthy();
    expect(main.getByRole('link', { name: '去处理 文档库' }).getAttribute('href')).toBe('/plugins/zz-mongo');
  });

  it('提供会话协议的插件只是在等：写「等待启动」与在等的插件，「去处理」去它的详情', async () => {
    const rows = PLUGINS.map(row =>
      row.instanceId === 'zz-sessions'
        ? {
            ...row,
            state: 'pending',
            providing: {},
            waiting: [{ service: 'zz-store', chain: ['zz-mongo'], root: { kind: 'starting', instance: 'zz-mongo' } }],
          }
        : row.instanceId === 'zz-mongo'
          ? { ...row, state: 'activating' }
          : row,
    );
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, pluginRest(rows));
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    const main = within(screen.getByRole('main'));
    expect(await main.findByText('等待启动：文档库')).toBeTruthy();
    expect(main.getByRole('link', { name: '去处理' }).getAttribute('href')).toBe('/plugins/zz-sessions');
  });

  it.each([
    [{ error: '缺少配置项 x', unconfigured: ['x'] }, '待配置：x', ['去配置', '/plugins/zz-sessions#config']],
    [{ error: '端口被占用' }, '失败：端口被占用', ['去处理', '/plugins/zz-sessions']],
  ])('提供会话协议的插件自己未启动（%j）：写它的状态与原因，按钮与「需要处理」那一行同一个去处', async (over, text, [
    name,
    href,
  ]) => {
    const rows = PLUGINS.map(row =>
      row.instanceId === 'zz-sessions' ? { ...row, state: 'error', providing: {}, ...over } : row,
    );
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, pluginRest(rows));
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    const main = within(screen.getByRole('main'));
    expect(await main.findByText(text)).toBeTruthy();
    expect(main.getByRole('link', { name }).getAttribute('href')).toBe(href);
  });

  it('提供会话协议的插件启用着或停用着时写启用后自动连上，「去处理」去它的详情；它没装时链到市场', async () => {
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, pluginRest());
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    const main = within(screen.getByRole('main'));
    expect(await main.findByText('提供会话协议的插件启用后，这里会自动连上。')).toBeTruthy();
    expect(main.getByRole('link', { name: '去处理' }).getAttribute('href')).toBe('/plugins/zz-sessions');
    app.close();

    app = await renderApp(
      '/',
      { 'sessions/list': lists(() => []) },
      pluginRest(PLUGINS.filter(row => row.instanceId !== 'zz-sessions')),
    );
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    expect((await within(screen.getByRole('main')).findByRole('link', { name: '去市场' })).getAttribute('href')).toBe(
      '/market',
    );
  });
});

describe('市场', () => {
  const PACKAGES: MarketplacePackage[] = [
    {
      name: '@aalis/plugin-zz-notes',
      description: '记笔记',
      version: '0.3.0',
      installed: false,
      updatable: false,
      official: true,
      category: 'plugin',
      provides: ['zz-memo'],
      downloads: 1234,
      license: 'MIT',
      links: { homepage: 'javascript:alert(1)' },
    },
    {
      name: 'zz-theme-ui',
      description: '换一套前端',
      version: '1.0.0',
      installed: true,
      resolved: '0.9.0',
      origin: 'registry',
      updatable: true,
      official: false,
      category: 'interface',
      provides: [],
      links: { homepage: 'https://example.invalid/ui' },
    },
  ];
  const SYSTEM = [
    { name: '@aalis/core', version: '0.19.0', latest: '0.20.0', kind: 'core', origin: 'registry', updatable: true },
  ];
  const GRAPH = {
    upstream: {
      name: '@aalis/plugin-zz-notes',
      present: false,
      children: [
        { name: '@aalis/api-zz-notes', present: false, children: [] },
        {
          name: 'zz-installed',
          present: true,
          children: [
            { name: '@aalis/api-zz-notes', present: false, children: [] },
            { name: 'zz-format', present: false, children: [] },
          ],
        },
      ],
    },
    downstream: { name: '@aalis/plugin-zz-notes', present: false, children: [] },
    services: { required: [{ service: 'zz-store', providedBy: 'zz-mongo' }], provides: ['zz-notes'] },
    serviceDependents: [],
  };

  function marketRest(extra: FakeRest = {}): FakeRest {
    const source = extra['/api/marketplace?q='] ?? { packages: PACKAGES, warning: '安装源查不到最新版' };
    const routes: FakeRest = {};
    for (const q of ['', '前端', '没有这个', 'ZZ-MEMO', 'embedding', '笔记本']) {
      for (const kind of ['plugin', 'interface', 'all']) {
        for (const status of ['all', 'installed']) {
          for (const fresh of [false, true]) {
            const path = `/api/marketplace?${new URLSearchParams({ q, channel: 'stable', ...(kind !== 'all' && { page: '1' }), kind, status, ...(fresh ? { fresh: '1' } : {}) })}`;
            routes[path] = async () => {
              const response = (typeof source === 'function' ? await source({ method: 'GET' }) : source) as {
                packages: typeof PACKAGES;
                warning?: string;
              };
              const packages = response.packages.filter(
                pkg =>
                  (kind === 'all' || pkg.category === kind) &&
                  (status === 'all' || pkg.installed) &&
                  [pkg.name, pkg.displayName ?? '', pkg.description, ...pkg.provides]
                    .join(' ')
                    .toLowerCase()
                    .includes(q.toLowerCase()),
              );
              return { packages, warning: response.warning, total: packages.length, page: 1, pageSize: 10 };
            };
          }
        }
      }
    }
    const { '/api/marketplace?q=': _legacy, ...other } = extra;
    return pluginRest(undefined, {
      ...routes,
      '/api/system-components?channel=stable': { components: SYSTEM },
      '/api/marketplace/depgraph?name=%40aalis%2Fplugin-zz-notes&version=0.3.0': GRAPH,
      ...other,
    });
  }
  const entries = () =>
    within(screen.getByRole('list', { name: '包' }))
      .getAllByRole('listitem')
      .map(item => item.querySelector('.market-entry-title span, .market-entry-title a')?.textContent);

  it('默认只列插件；市场按类型、状态与搜索词筛选后并入系统组件；不安全的链接不当链接；服务端的说明写在头部下面', async () => {
    app = await renderApp('/market', {}, marketRest());
    await screen.findByRole('list', { name: '包' });
    await vi.waitFor(() => expect(entries()).toEqual(['@aalis/plugin-zz-notes']));
    expect(screen.queryByRole('link', { name: '@aalis/plugin-zz-notes' })).toBeNull();
    expect(screen.getByText('安装源查不到最新版')).toBeTruthy();
    choose(screen.getByRole('combobox', { name: '类型' }), '全部');
    await vi.waitFor(() => expect(entries()).toEqual(['@aalis/plugin-zz-notes', 'zz-theme-ui', '@aalis/core']));
    expect(screen.getByRole('link', { name: 'zz-theme-ui' }).getAttribute('rel')).toBe('noopener noreferrer');
    choose(screen.getByRole('combobox', { name: '状态' }), '已安装');
    await vi.waitFor(() => expect(entries()).toEqual(['zz-theme-ui', '@aalis/core']));
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '前端' } });
    await vi.waitFor(() => expect(entries()).toEqual(['zz-theme-ui']));
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '没有这个' } });
    fireEvent.click(await screen.findByRole('button', { name: '清除筛选' }));
    await vi.waitFor(() => expect(entries()).toEqual(['@aalis/plugin-zz-notes', 'zz-theme-ui', '@aalis/core']));
  });

  it('卡片写提供的服务与每月下载量（缩写），搜索也匹配服务；搜不到时写明按服务搜的前提', async () => {
    app = await renderApp('/market', {}, marketRest());
    await screen.findByRole('list', { name: '包' });
    expect(screen.getByText('提供：zz-memo')).toBeTruthy();
    expect(screen.getByText('1.2k/月，MIT')).toBeTruthy();
    const search = screen.getByLabelText('搜索');
    expect(search.getAttribute('placeholder')).toBe('搜名称、说明、作者或提供的服务');
    choose(screen.getByRole('combobox', { name: '类型' }), '全部');
    fireEvent.change(search, { target: { value: 'ZZ-MEMO' } });
    await vi.waitFor(() => expect(entries()).toEqual(['@aalis/plugin-zz-notes']));
    fireEvent.change(search, { target: { value: 'embedding' } });
    expect(await screen.findByText('没有符合筛选的包')).toBeTruthy();
    expect(screen.getByText('按服务搜只找得到在 package.json 里声明了提供服务的包')).toBeTruthy();
  });

  it('有显示名的包标题写显示名（是链接时链接文字也是它），搜索也匹配显示名；没有的写包名', async () => {
    const packages = [
      { ...PACKAGES[0], displayName: '笔记本' },
      { ...PACKAGES[1], displayName: '另一套界面' },
    ];
    app = await renderApp('/market', {}, marketRest({ '/api/marketplace?q=': { packages } }));
    await screen.findByRole('list', { name: '包' });
    choose(screen.getByRole('combobox', { name: '类型' }), '全部');
    await vi.waitFor(() => expect(entries()).toEqual(['笔记本', '另一套界面', '@aalis/core']));
    expect(screen.getByRole('link', { name: '另一套界面' }).getAttribute('href')).toBe('https://example.invalid/ui');
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '笔记本' } });
    await vi.waitFor(() => expect(entries()).toEqual(['笔记本']));
  });

  it('安装源给的更新时间认不出时照常列出，只是不写「更新于」', async () => {
    const packages = [{ ...PACKAGES[0], updated: 'garbage' }];
    app = await renderApp('/market', {}, marketRest({ '/api/marketplace?q=': { packages } }));
    await screen.findByRole('list', { name: '包' });
    await vi.waitFor(() => expect(entries()).toEqual(['@aalis/plugin-zz-notes']));
    expect(screen.queryByText(/更新于/)).toBeNull();
  });

  it('卸载默认留着配置；有配置的插件可以勾上同时删除，框里写明随之删掉几个只有它用的密钥', async () => {
    // 主实例与另一个实例都引用 zz-mongo.uri（只有它用），shared 另有别的插件引用
    const rows = [
      ...PLUGINS.map(row =>
        row.instanceId === 'zz-mongo'
          ? { ...row, configSection: true, config: { uri: { $secret: 'zz-mongo.uri' }, token: { $secret: 'shared' } } }
          : row,
      ),
      plugin('zz-mongo:replica', {
        reusable: true,
        configSection: true,
        config: { uri: { $secret: 'zz-mongo.uri' } },
      }),
    ];
    const mongo = {
      name: 'zz-mongo',
      description: '文档库',
      version: '1.2.3',
      installed: true,
      resolved: '1.2.3',
      origin: 'registry',
      updatable: false,
      official: false,
      category: 'plugin',
      provides: ['zz-store'],
    };
    const empty = (name: string) => ({
      upstream: { name, present: true, children: [] },
      downstream: { name, present: true, children: [] },
      services: { required: [], provides: [] },
      serviceDependents: [],
    });
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/plugins': () => ({ plugins: rows, secretRefCounts: { 'zz-mongo.uri': 2, shared: 2 } }),
        '/api/marketplace?q=': { packages: [mongo, PACKAGES[1]] },
        '/api/marketplace/depgraph?name=zz-mongo': empty('zz-mongo'),
        '/api/marketplace/depgraph?name=zz-theme-ui': empty('zz-theme-ui'),
        '/api/marketplace/uninstall': { ok: true, message: '插件 zz-mongo 已卸载' },
      }),
    );
    const uninstall = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '卸载' }));
      return within(screen.getByRole('dialog', { name: '卸载「zz-mongo」？' }));
    };
    let dialog = await uninstall();
    expect(dialog.getByText(/配置默认留在配置文件里/)).toBeTruthy();
    const box = () => dialog.getByRole('checkbox', { name: '同时删除配置（含 1 个密钥）' }) as HTMLInputElement;
    expect(box().checked).toBe(false);
    fireEvent.click(box());
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    dialog = await uninstall();
    expect(box().checked, '每次打开都从不勾开始').toBe(false);
    fireEvent.click(dialog.getByRole('button', { name: '卸载' }));
    await vi.waitFor(() => expect(posts('/api/marketplace/uninstall')).toHaveLength(1));
    dialog = await uninstall();
    fireEvent.click(box());
    fireEvent.click(dialog.getByRole('button', { name: '卸载' }));
    await vi.waitFor(() => expect(posts('/api/marketplace/uninstall')).toHaveLength(2));
    expect(posts('/api/marketplace/uninstall').map(call => call.body)).toEqual([
      { name: 'zz-mongo', removeConfig: false },
      { name: 'zz-mongo', removeConfig: true },
    ]);

    // 客户端包没有配置段：不给这一项
    choose(screen.getByRole('combobox', { name: '类型' }), '客户端');
    await vi.waitFor(() => expect(entries()).toEqual(['zz-theme-ui']));
    expect(within(screen.getByRole('list', { name: '包' })).getByText('客户端')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '卸载' }));
    const ui = within(screen.getByRole('dialog', { name: '卸载「zz-theme-ui」？' }));
    expect(ui.queryByRole('checkbox')).toBeNull();
  });

  it('安装先确认（列出一并装上的与要用的服务），装上插件后跳到它详情的配置区', async () => {
    // 记下是谁滚进视野
    const scrolled = vi.fn();
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled(this.id);
    });
    const notes = plugin('@aalis/plugin-zz-notes', {
      displayName: '笔记',
      configSchema: { folder: { type: 'string', label: '目录' } },
    });
    let installed = false;
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/plugins': () => ({ plugins: installed ? [...PLUGINS, notes] : PLUGINS, secretRefCounts: {} }),
        '/api/marketplace/install': () => {
          installed = true;
          return { ok: true, message: '已安装并加载: @aalis/plugin-zz-notes', plugin: '@aalis/plugin-zz-notes' };
        },
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: '安装' }));
    const dialog = within(screen.getByRole('dialog', { name: '安装「@aalis/plugin-zz-notes」？' }));
    expect(await dialog.findByText('@aalis/api-zz-notes、zz-format')).toBeTruthy();
    expect(dialog.getByText('zz-store（由 zz-mongo 提供）')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '安装' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/plugins/%40aalis%2Fplugin-zz-notes#config'), AFTER_ACTION);
    expect(posts('/api/marketplace/install').map(call => call.body)).toEqual([
      { name: '@aalis/plugin-zz-notes', version: '0.3.0', channel: 'stable' },
    ]);
    expect(screen.getByText('已安装并加载: @aalis/plugin-zz-notes')).toBeTruthy();
    await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith('config'));
    expect(document.getElementById('config')?.textContent).toContain('目录');
  });

  it('装卸更新没成：「查看日志」链到提供包管理服务的插件，失败的原因记在它那里；没有它时链到提供界面的实例', async () => {
    const empty = {
      upstream: { name: 'zz-theme-ui', present: true, children: [] },
      downstream: { name: 'zz-theme-ui', present: true, children: [] },
      services: { required: [], provides: [] },
      serviceDependents: [],
    };
    let rows = [...PLUGINS, PACKAGES_PLUGIN];
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/plugins': () => ({ plugins: rows, secretRefCounts: {} }),
        '/api/marketplace/depgraph?name=zz-theme-ui': empty,
        '/api/marketplace/install': { ok: false, message: '连不上 npm 的源' },
        '/api/marketplace/uninstall': { ok: false, message: '目录没有写入权限' },
        '/api/marketplace/update': { ok: false, message: '连不上 npm 的源', conflicts: [] },
      }),
    );
    const logsOf = (scope: HTMLElement) => within(scope).getByRole('link', { name: '查看日志' }).getAttribute('href');
    const toastOf = async (text: string) => {
      const toast = (await screen.findByText(text)).closest('[role="alert"]') as HTMLElement;
      const href = logsOf(toast);
      fireEvent.click(within(toast).getByRole('button', { name: '关闭' }));
      return href;
    };

    fireEvent.click(await screen.findByRole('button', { name: '安装' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '安装「@aalis/plugin-zz-notes」？' })).getByRole('button', {
        name: '安装',
      }),
    );
    expect(await toastOf('安装 @aalis/plugin-zz-notes失败：连不上 npm 的源')).toBe('/health/logs?plugin=zz-packages');

    choose(screen.getByRole('combobox', { name: '类型' }), '客户端');
    fireEvent.click(await screen.findByRole('button', { name: '卸载' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '卸载「zz-theme-ui」？' })).getByRole('button', { name: '卸载' }),
    );
    expect(await toastOf('卸载 zz-theme-ui失败：目录没有写入权限')).toBe('/health/logs?plugin=zz-packages');

    const selectPage = screen.getByRole<HTMLButtonElement>('button', { name: '全选本页' });
    await vi.waitFor(() => expect(selectPage.disabled).toBe(false));
    fireEvent.click(selectPage);
    fireEvent.click(screen.getByRole('button', { name: '更新所选（1）' }));
    expect(posts('/api/marketplace/update').map(call => call.body)).toEqual([
      { channel: 'stable', targets: [{ name: 'zz-theme-ui', version: '1.0.0' }] },
    ]);
    const result = (await screen.findByText('连不上 npm 的源')).closest('.market-updates-result') as HTMLElement;
    expect(logsOf(result)).toBe('/health/logs?plugin=zz-packages');

    rows = PLUGINS;
    act(() => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(logsOf(result)).toBe('/health/logs?plugin=zz-ui'));
  });

  it('更新所选：可更新的勾上一起提交；选了内核写明会整个重启；没过预检时逐条列出冲突', async () => {
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/marketplace/update': {
          ok: false,
          message: '依赖预检没过，什么都没改',
          conflicts: ['zz-theme-ui@1.0.0 需要 @aalis/core@^0.21.0'],
        },
      }),
    );
    choose(screen.getByRole('combobox', { name: '类型' }), '全部');
    expect(await screen.findByText('可更新 2 项，选了 0 项')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '全选本页' }));
    expect(screen.getByText('所选含内核或工具链：更新后整个应用重启，新版本启动失败会自动回滚。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '更新所选（2）' }));
    expect(await screen.findByText('zz-theme-ui@1.0.0 需要 @aalis/core@^0.21.0')).toBeTruthy();
    expect(posts('/api/marketplace/update').map(call => call.body)).toEqual([
      {
        channel: 'stable',
        targets: [
          { name: 'zz-theme-ui', version: '1.0.0' },
          { name: '@aalis/core', version: '0.20.0' },
        ],
      },
    ]);
  });

  it('更新全部忽略当前页筛选，预览当前渠道的完整目标；取消不提交，确认只提交清单里的版本', async () => {
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/marketplace/updates?channel=stable': {
          targets: [
            { name: 'zz-theme-ui', from: '0.9.0', version: '1.0.0', category: 'interface' },
            { name: '@aalis/core', from: '0.19.0', version: '0.20.0', category: 'core' },
          ],
        },
        '/api/marketplace/update': { ok: true, restarting: true, message: '正在重启' },
      }),
    );
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '没有这个' } });
    fireEvent.click(await screen.findByRole('button', { name: '更新全部' }));
    const dialog = within(await screen.findByRole('dialog', { name: '更新全部' }));
    expect(await dialog.findByText(/zz-theme-ui.*0.9.0.*1.0.0/)).toBeTruthy();
    expect(dialog.getByText(/@aalis\/core.*0.19.0.*0.20.0/)).toBeTruthy();
    expect(dialog.getByText(/当前渠道：默认/)).toBeTruthy();
    expect(dialog.getByText(/整个应用重启/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    expect(posts('/api/marketplace/update')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '更新全部' }));
    fireEvent.click(
      await within(await screen.findByRole('dialog', { name: '更新全部' })).findByRole('button', {
        name: '确认更新全部',
      }),
    );
    await vi.waitFor(() =>
      expect(posts('/api/marketplace/update').map(call => call.body)).toEqual([
        {
          channel: 'stable',
          targets: [
            { name: 'zz-theme-ui', version: '1.0.0' },
            { name: '@aalis/core', version: '0.20.0' },
          ],
        },
      ]),
    );
  });

  it.each([
    ['内核包', '@aalis/kernel', 'core', true],
    ['工具链', '@aalis/runtime', 'runtime', true],
    ['客户端', 'zz-theme-ui', 'interface', false],
  ])('只有%s有新版时，更新全部的确认框按类别写会不会整个应用重启', async (_kind, name, category, whole) => {
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/marketplace/updates?channel=stable': { targets: [{ name, from: '0.24.0', version: '0.24.1', category }] },
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: '更新全部' }));
    const dialog = within(await screen.findByRole('dialog', { name: '更新全部' }));
    expect(await dialog.findByText(`${name}: 0.24.0 → 0.24.1`)).toBeTruthy();
    expect(dialog.queryByText(/整个应用重启/) !== null).toBe(whole);
    expect(dialog.queryByText(/原地换上新代码/) !== null).toBe(!whole);
  });

  it('完整清单为空或结构错误时不给全量提交', async () => {
    app = await renderApp('/market', {}, marketRest({ '/api/marketplace/updates?channel=stable': { targets: [] } }));
    fireEvent.click(await screen.findByRole('button', { name: '更新全部' }));
    const dialog = within(await screen.findByRole('dialog', { name: '更新全部' }));
    expect(await dialog.findByText('当前渠道没有可更新项')).toBeTruthy();
    expect(dialog.queryByRole('button', { name: '确认更新全部' })).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    expect(posts('/api/marketplace/update')).toHaveLength(0);
  });

  it.each([
    ['缺版本', { name: 'zz-theme-ui', from: '0.9.0', category: 'interface' }],
    ['类别不认得', { name: 'zz-theme-ui', from: '0.9.0', version: '1.0.0', category: 'theme' }],
    ['类别不是字符串', { name: 'zz-theme-ui', from: '0.9.0', version: '1.0.0', category: ['core'] }],
  ])('全量清单的条目%s时阻止提交并明确报错', async (_problem, target) => {
    app = await renderApp(
      '/market',
      {},
      marketRest({ '/api/marketplace/updates?channel=stable': { targets: [target] } }),
    );
    fireEvent.click(await screen.findByRole('button', { name: '更新全部' }));
    const dialog = within(await screen.findByRole('dialog', { name: '更新全部' }));
    expect((await dialog.findByRole('alert')).textContent).toContain('未能检查完整更新清单');
    expect(dialog.queryByRole('button', { name: '确认更新全部' })).toBeNull();
    expect(posts('/api/marketplace/update')).toHaveLength(0);
  });

  it('更新完不用重启：重取列表，更新过的不再列成可更新，回执留着', async () => {
    let updated = false;
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/system-components?channel=stable': {
          components: SYSTEM.map(component => ({ ...component, updatable: false })),
        },
        '/api/marketplace?q=': () => ({
          packages: updated ? PACKAGES.map(pkg => ({ ...pkg, updatable: false })) : PACKAGES,
        }),
        '/api/marketplace/update': () => {
          updated = true;
          return { ok: true, restarting: false, message: '已更新 zz-theme-ui@1.0.0，已换上新代码，不用重启' };
        },
      }),
    );
    choose(screen.getByRole('combobox', { name: '类型' }), '全部');
    fireEvent.click(await screen.findByRole('button', { name: '全选本页' }));
    fireEvent.click(screen.getByRole('button', { name: '更新所选（1）' }));
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: /更新所选/ })).toBeNull());
    expect(screen.getByText('已更新 zz-theme-ui@1.0.0，已换上新代码，不用重启')).toBeTruthy();
  });

  it('更新完要重启：不重取列表，等重连', async () => {
    app = await renderApp(
      '/market',
      {},
      marketRest({
        '/api/marketplace/update': { ok: true, restarting: true, message: '已更新 zz-theme-ui@1.0.0，正在重启…' },
      }),
    );
    choose(screen.getByRole('combobox', { name: '类型' }), '全部');
    fireEvent.click(await screen.findByRole('button', { name: '全选本页' }));
    const lists = () =>
      restCalls().filter(call => call.method === 'GET' && call.path.startsWith('/api/marketplace?')).length;
    const before = lists();
    fireEvent.click(screen.getByRole('button', { name: '更新所选（2）' }));
    expect(await screen.findByText('已更新 zz-theme-ui@1.0.0，正在重启…')).toBeTruthy();
    expect(lists()).toBe(before);
  });
});

it('插件配置保存期间禁用表单，保存结束后可继续编辑', async () => {
  const put = deferred<unknown>();
  let folder = '原来';
  app = await renderApp(
    '/plugins/zz-test',
    {},
    {
      '/api/plugins': () => ({
        plugins: [
          plugin('zz-test', { config: { folder }, configSchema: { folder: { type: 'string', label: '目录' } } }),
        ],
      }),
      '/api/plugins/zz-test/config': () => put.promise,
    },
  );
  const field = (await detail().findByDisplayValue('原来')) as HTMLInputElement;
  fireEvent.change(field, { target: { value: '第一次' } });
  fireEvent.click(detail().getByRole('button', { name: '保存并重载' }));
  expect(restCalls().find(call => call.method === 'PUT')?.body).toEqual({ config: { folder: '第一次' } });
  expect(field.matches(':disabled')).toBe(true);
  folder = '第一次';
  await act(async () => put.resolve({ ok: true, message: '已保存' }));
  expect(detail().getByDisplayValue(folder).matches(':disabled')).toBe(false);
});

const titleField = () => screen.getByRole<HTMLInputElement>('textbox', { name: '标题' });
const titleConfig = (title: string) => ({
  plugins: [plugin('zz', { config: { title }, configSchema: { title: { type: 'string', label: '标题' } } })],
});
it('配置写入成功但重取失败，不能把旧值当成保存结果', async () => {
  let read = 0;
  app = await renderApp(
    '/plugins/zz',
    {},
    {
      '/api/plugins': () =>
        ++read === 2
          ? Response.json({ error: '重取失败' }, { status: 500 })
          : titleConfig(read === 1 ? '原值' : '服务端确认值'),
      '/api/plugins/zz/config': { ok: true, message: '已写进文件', ignored: [], removed: [] },
    },
  );
  fireEvent.change(titleField(), { target: { value: '新值' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并重载' }));
  await act(async () => {});
  expect(read).toBe(2);
  expect(titleField().value).toBe('新值');
  const warning = screen.getByText(/已保存.*未能读取保存后的配置/);
  expect(titleField().matches(':disabled')).toBe(true);
  expect(screen.queryByText(/项未保存/)).toBeNull();
  fireEvent.click(within(warning).getByRole('button', { name: '重试' }));
  await act(async () => {});
  expect(titleField().value).toBe('服务端确认值');
  expect(titleField().matches(':disabled')).toBe(false);
  expect(screen.getByText('已写进文件')).toBeTruthy();
  expect(restCalls().filter(call => call.method === 'PUT')).toHaveLength(1);
});

it('保存期间别处改了同一项，本次写入失败应继续提示冲突', async () => {
  const save = deferred<unknown>();
  let current = '原值';
  app = await renderApp(
    '/plugins/zz',
    {},
    {
      '/api/plugins': () => titleConfig(current),
      '/api/plugins/zz/config': () => save.promise,
    },
  );
  fireEvent.change(titleField(), { target: { value: '自己的草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并重载' }));
  current = '别处改动';
  await act(async () => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
  expect(document.body.textContent).not.toContain('配置已在别处改动');
  await act(async () => save.resolve(Response.json({ error: '保存未通过' }, { status: 400 })));
  expect(document.body.textContent).toContain('保存未通过');
  expect(document.body.textContent).toContain('配置已在别处改动');
});

it('插件刷新后同一配置表多了一个字段分组，可以继续编辑', async () => {
  let extra = false;
  app = await renderApp(
    '/plugins/zz',
    {},
    {
      '/api/plugins': () => ({
        plugins: [
          plugin('zz', {
            config: { title: '原值' },
            configSchema: {
              title: { type: 'string', label: '标题' },
              fixed: {
                label: '常用',
                fields: {
                  value: { type: 'string', label: '分组草稿' },
                  count: { type: 'string', label: '默认项', default: extra ? '乙' : '甲' },
                },
              },
              ...(extra ? { group: { label: '新增', fields: { note: { type: 'string', label: '备注' } } } } : {}),
            },
          }),
        ],
      }),
    },
  );
  fireEvent.change(titleField(), { target: { value: '草稿' } });
  fireEvent.change(screen.getByRole('textbox', { name: '分组草稿' }), { target: { value: '保留' } });
  extra = true;
  await act(async () => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
  expect(screen.getByRole('textbox', { name: '备注' })).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '分组草稿' }).value).toBe('保留');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '默认项' }).value).toBe('乙');
  expect(screen.getByText(/^2 项未保存/)).toBeTruthy();
  expect(titleField().value).toBe('草稿');
  fireEvent.click(screen.getByRole('button', { name: '撤销分组草稿' }));
  expect(screen.getByText(/^1 项未保存/)).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '分组草稿' }).value).toBe('');
});

it('关掉甲实例的移除框后打开乙的，甲的回执不能关闭乙的确认框', async () => {
  const deletion = deferred<unknown>();
  let deleted = false;
  app = await renderApp(
    '/plugins/zz',
    {},
    {
      '/api/plugins': () => ({
        plugins: (deleted ? ['zz', 'zz:second'] : ['zz', 'zz:first', 'zz:second']).map(name =>
          plugin(name, { reusable: true }),
        ),
      }),
      '/api/plugins/zz%3Afirst/instance': () => deletion.promise,
    },
  );
  const open = (name: string) => {
    const block = within(screen.getByRole('heading', { name: '实例' }).closest('section') as HTMLElement);
    const item = block.getByRole('link', { name: new RegExp(name) }).closest('li') as HTMLElement;
    fireEvent.click(within(item).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
    return screen.getByRole('dialog', { name: `移除实例「${name}」？` });
  };
  const first = within(open('first'));
  fireEvent.click(first.getByRole('button', { name: '移除' }));
  expect(restCalls().some(call => call.method === 'DELETE')).toBe(true);
  fireEvent.click(first.getByRole('button', { name: '取消' }));
  const second = open('second') as HTMLDialogElement;
  deleted = true;
  await act(async () => deletion.resolve({ ok: true }));
  expect(second.open).toBe(true);
});

it('保存后读取插件列表时又有刷新，表单等最后一次取回再载入', async () => {
  const first = deferred<unknown>();
  const latest = deferred<unknown>();
  let reads = 0;
  app = await renderApp(
    '/plugins/zz',
    {},
    {
      '/api/plugins': () => [titleConfig('原值'), first.promise, latest.promise][reads++],
      '/api/plugins/zz/config': { ok: true, message: '已写入' },
    },
  );
  fireEvent.change(titleField(), { target: { value: '提交值' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并重载' }));
  await act(async () => {});
  await act(async () => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
  await act(async () => first.resolve(titleConfig('过期值')));
  expect(titleField().value).toBe('提交值');
  expect(titleField().matches(':disabled')).toBe(true);
  await act(async () => latest.resolve(titleConfig('确认值')));
  expect(titleField().value).toBe('确认值');
  expect(titleField().matches(':disabled')).toBe(false);
  expect(screen.getByText('已写入')).toBeTruthy();
});

it('刷新配置声明后丢弃被撤掉或类型变化的编辑，不能提交到同名的新字段', async () => {
  let changed = false;
  const text = { type: 'string', label: '输入' };
  const toggle = { type: 'boolean', label: '开关' };
  app = await renderApp(
    '/plugins/zz',
    {},
    {
      '/api/plugins': () => ({
        plugins: [
          plugin('zz', {
            config: {},
            configSchema: changed
              ? {
                  single: toggle,
                  nested: { fields: { inside: { ...toggle, label: '组内开关' } } },
                  group: { fields: { newField: { ...text, label: '新增字段' } } },
                }
              : {
                  remove: { ...text, label: '撤掉' },
                  single: text,
                  nested: { fields: { inside: { ...text, label: '组内输入' } } },
                  group: { ...text, label: '将分组' },
                },
          }),
        ],
      }),
    },
  );
  for (const name of ['撤掉', '输入', '组内输入', '将分组']) {
    fireEvent.change(screen.getByRole('textbox', { name }), { target: { value: '未保存' } });
  }
  expect(screen.getByText(/^4 项未保存/)).toBeTruthy();
  changed = true;
  await act(async () => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
  expect(screen.queryByText('撤掉')).toBeNull();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '新增字段' }).value).toBe('');
  for (const name of ['开关', '组内开关'])
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name }).checked).toBe(false);
  expect(screen.queryByText(/项未保存/)).toBeNull();
});

it('新实例创建在途时回到了插件列表：成功的 Toast 照常写，不再跳到新实例', async () => {
  const result = deferred<unknown>();
  app = await renderApp(
    ['/plugins', '/plugins/zz'],
    {},
    {
      '/api/plugins': { plugins: [plugin('zz', { reusable: true })], secretRefCounts: {} },
      '/api/plugins/zz/instances': () => result.promise,
    },
  );
  fireEvent.change(await main().findByLabelText('新实例的名字'), { target: { value: 'vision' } });
  fireEvent.click(main().getByRole('button', { name: '新建实例' }));
  app.back();
  await act(async () => {});
  expect(app.where()).toBe('/plugins');
  await act(async () => result.resolve({ ok: true, instanceId: 'zz:vision', message: '已创建实例 zz:vision' }));
  expect(await screen.findByText('已创建实例 zz:vision')).toBeTruthy();
  expect(app.where()).toBe('/plugins');
});

it('移除正在看的实例在途时换了地址：移除成功后不跳回主实例', async () => {
  const deletion = deferred<unknown>();
  app = await renderApp(
    ['/plugins', '/plugins/zz-model%3Abackup'],
    {},
    pluginRest(undefined, { '/api/plugins/zz-model%3Abackup/instance': () => deletion.promise }),
  );
  const block = within((await detail().findByRole('heading', { name: '实例' })).closest('section') as HTMLElement);
  fireEvent.click(
    within(block.getByRole('link', { name: /backup/ }).closest('li') as HTMLElement).getByRole('button', {
      name: '更多',
    }),
  );
  fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '移除实例「backup」？' })).getByRole('button', { name: '移除' }),
  );
  expect(restCalls().filter(call => call.method === 'DELETE')).toHaveLength(1);
  app.back();
  await act(async () => {});
  expect(app.where()).toBe('/plugins');
  const listed = () => restCalls().filter(call => call.path === '/api/plugins').length;
  const before = listed();
  await act(async () => deletion.resolve({ ok: true }));
  await vi.waitFor(() => expect(listed()).toBeGreaterThan(before));
  await act(async () => {});
  expect(app.where()).toBe('/plugins');
});

it('新实例创建在返回列表后被拒绝，错误仍须可见', async () => {
  const result = deferred<Response>();
  app = await renderApp(
    ['/plugins', '/plugins/zz'],
    {},
    {
      '/api/plugins': { plugins: [plugin('zz', { reusable: true })], secretRefCounts: {} },
      '/api/plugins/zz/instances': () => result.promise,
    },
  );
  fireEvent.change(await main().findByLabelText('新实例的名字'), { target: { value: 'bad name' } });
  fireEvent.click(main().getByRole('button', { name: '新建实例' }));
  expect(restCalls().some(r => r.path === '/api/plugins/zz/instances')).toBe(true);
  app.back();
  await act(async () => {});
  expect(app.where()).toBe('/plugins');
  await act(async () => result.resolve(Response.json({ error: '实例名不能含空格' }, { status: 400 })));
  expect(screen.getByRole('region', { name: '通知' }).textContent).toContain('实例名不能含空格');
});
