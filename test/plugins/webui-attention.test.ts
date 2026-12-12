import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Approval, type ApprovalService, approvals } from '../../packages/api-approval/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ConfigDocument, hostConfig } from '../../packages/api-host-config/src/index.js';
import { pluginSource } from '../../packages/api-plugin-source/src/index.js';
import { type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import {
  type AttentionItem,
  type AttentionResponse,
  type PluginListItem,
  type WebuiAdminEvent,
  webuiServer,
} from '../../packages/api-webui/src/index.js';
import {
  App,
  config,
  definePlugin,
  defineService,
  type Logger,
  type PluginDefinition,
  provide,
  services,
} from '../../packages/core/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import type { ConfigSchema } from '../../packages/schema-config/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { deferred } from '../helpers/deferred.js';
import { freePort, waitListening, webuiCookie } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 「需要处理」：webui-server 把推出未结的审批、插件故障与插件的提示汇总成一个列表，经 GET /api/attention 给出，
// 变化时经 /admin 推 attention.changed。插件故障是失败、缺服务与配置里有不合法的值：缺的服务沿依赖链追到根（api-doctor 的
// 共享判据），只在等别的插件启动的不算；失败的另列必填却没填的配置项。启动真的 webui-server，审批服务、会话管理与插件来源用
// 契约层面的替身：审批推出与结算由用例发 approval:created、approval:settled，列表照 list() 给出；插件来源按插件名给包清单
// 声明的服务。要配置文档的用例用带 host-config 的 App，插件按文档登记
// ════════════════════════════════════════════════════════════

/** Node 自带的 WebSocket（undici）接受 headers，DOM 类型里没有这个重载 */
type NodeWebSocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

const TOKEN = 'attention-test-token-000000000000';
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

const apps: App[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  for (const app of apps.splice(0)) await app.stop();
});

/** 推出未结的审批：用例往里放、从里拿，再发对应的事件 */
const shown: Approval[] = [];
afterEach(() => void shown.splice(0));

const approvalsDouble = definePlugin({
  name: 'zz-attention-approvals',
  uses: { provide },
  apply({ provide }) {
    const service: ApprovalService = {
      request: () => Promise.reject(new Error('替身不发起审批')),
      list: () => [...shown],
      attachSurface: () => ({
        attend: () => ({
          presence() {},
          respond: () => ({ ok: false, refusal: 'unavailable', message: '替身不应答' }),
          leave() {},
        }),
        respond: () => ({ ok: false, refusal: 'unavailable', message: '替身不应答' }),
        detach() {},
      }),
    };
    provide.use(approvals, service);
  },
});

/** 会话管理的替身：只答 getSession。s-1 有标题，s-unnamed 没取名也没有标题 */
const SESSIONS: Record<string, Partial<SessionInfo>> = {
  's-1': { name: 's-1', title: '整理周报' },
  's-unnamed': { createdAt: 0 },
};
const sessionsDouble = definePlugin({
  name: 'zz-attention-sessions',
  uses: { provide },
  apply({ provide }) {
    provide.use(sessionManager, {
      getSession: (id: string) => (SESSIONS[id] ? ({ id, ...SESSIONS[id] } as SessionInfo) : undefined),
    } as never);
  },
});

/** 配置里 ok 不为 true 就无法启动 */
const failing = definePlugin({
  name: 'zz-attention-failing',
  uses: { config },
  apply({ config: value }) {
    if (value.use.ok !== true) throw new Error('缺少服务地址');
  },
});

/** 要一个没人提供的服务：缺服务 */
const absent = defineService<object>('zz-attention-absent');
const needy = definePlugin({ name: 'zz-attention-needy', uses: { absent }, apply() {} });

/** 链：top 要 middle 提供的服务，middle 要 failing 提供的服务 */
const rootService = defineService<object>('zz-attention-root-svc');
const middleService = defineService<object>('zz-attention-middle-svc');
const failingRoot = definePlugin({
  name: 'zz-attention-root',
  uses: { config, provide },
  apply({ config: value, provide }) {
    if (value.use.ok !== true) throw new Error('打不开数据库');
    provide.use(rootService, {});
  },
});
const middle = definePlugin({
  name: 'zz-attention-middle',
  uses: { provide, root: rootService },
  apply({ provide }) {
    provide.use(middleService, {});
  },
});
const top = definePlugin({ name: 'zz-attention-top', uses: { middle: middleService }, apply() {} });

/** 必填的 apiKey 没填就无法启动：待配置 */
const unconfigured = definePlugin({
  name: 'zz-attention-unconfigured',
  configSchema: { apiKey: { type: 'string', label: 'API Key', required: true } },
  uses: { config },
  apply({ config: value }) {
    if (!value.use.apiKey) throw new Error('缺少配置项 apiKey，填入后生效');
  },
});

/** 激活停在用例放行的闸上、放行之后才提供服务的提供者：依赖它的只是在等 */
const slowService = defineService<object>('zz-attention-slow-svc');
function slowProvider(entered: () => void, gate: Promise<void>) {
  return definePlugin({
    name: 'zz-attention-slow',
    uses: { provide },
    async apply({ provide }) {
      entered();
      await gate;
      provide.use(slowService, {});
    },
  });
}
const patient = definePlugin({ name: 'zz-attention-patient', uses: { slow: slowService }, apply() {} });

/** 各提供者的包清单声明要提供的服务：没在提供的（失败、在启动、停用）只有这样认得出，链经它往下追 */
const DECLARED: Record<string, string[]> = {
  [failingRoot.name]: [rootService.name],
  [middle.name]: [middleService.name],
  'zz-attention-slow': [slowService.name],
};

/** 没有原因的插件项：失败、缺服务的各项照下面补 */
const clear = { lacking: [], waiting: [], unconfigured: [], invalid: [] };

const bystander = definePlugin({ name: 'zz-attention-bystander', apply() {} });

const approval = (id: string, sessionId: string): Approval => ({
  id,
  sessionId,
  origin: { actor: { platform: 'webui', userId: 'console' } },
  approver: 'owner',
  reason: '<原因>',
  target: 'tool',
  tool: 'exec',
  facts: { command: 'ls', params: {} },
  options: ['approve', 'deny'],
  contentHash: `hash-${id}`,
  expiresAt: 300_000,
  state: 'pending',
});

/** 给了 doc 时 App 带配置文档（host-config），extra 按文档登记；没给时没有配置文档，extra 以空配置登记 */
async function start(extra: PluginDefinition[] = [], doc?: Partial<ConfigDocument>) {
  const hosted = doc && hostedApp(doc);
  const app = hosted ? hosted.app : new App({ logger: silent });
  provideEvents(app);
  provideMemoryStorage(app);
  app.bind({ provide }).provide.use(pluginSource, {
    rescan: async () => [],
    loaded: name => Object.hasOwn(DECLARED, name),
    declaredProvides: name => DECLARED[name],
    loadFailure: () => undefined,
  });
  apps.push(app);
  const port = await freePort();
  for (const definition of extra) {
    await (hosted ? registerFromDoc(app, hosted.store, definition) : app.plugins.register(definition, {}));
  }
  await registerNetwork(app);
  await app.plugins.register(webuiServerPlugin, {
    host: '127.0.0.1',
    port,
    autoOpen: false,
    tokenMode: 'fixed',
    fixedToken: TOKEN,
  });
  await pluginsSettled(app);
  await waitListening(port);

  const ws = new (WebSocket as unknown as NodeWebSocketCtor)(`ws://127.0.0.1:${port}/admin`, {
    headers: { cookie: webuiCookie(port, TOKEN) },
  });
  sockets.push(ws);
  const received: WebuiAdminEvent[] = [];
  ws.onmessage = event => void received.push(JSON.parse(String(event.data)) as WebuiAdminEvent);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('连不上 /admin'));
  });
  const pushes = () => received.filter(e => e.type === 'attention.changed').length;
  const attention = async (): Promise<AttentionItem[]> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/attention`, {
      headers: { cookie: webuiCookie(port, TOKEN) },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as AttentionResponse).items;
  };
  /** 插件列表的一行：与「需要处理」共用同一份原因 */
  const row = async (instance: string): Promise<PluginListItem | undefined> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/plugins`, { headers: { cookie: webuiCookie(port, TOKEN) } });
    return ((await res.json()) as { plugins: PluginListItem[] }).plugins.find(p => p.instanceId === instance);
  };
  /** 等到再推一次 attention.changed，返回推送之后重取的列表 */
  const next = async (before: number) => {
    await vi.waitFor(() => expect(pushes()).toBe(before + 1));
    return attention();
  };
  return { app, received, pushes, attention, row, next, emit: app.bind({ events }).events.use.emit };
}

describe('「需要处理」的读口与 attention.changed', () => {
  it('审批推出与结算各推一次；读口与推送后重取的结果一致，带会话标题，会话管理不认识的会话没有标题', async () => {
    const { pushes, attention, next, emit } = await start([approvalsDouble, sessionsDouble]);
    expect(await attention()).toEqual([]);

    const first = approval('ap-1', 's-1');
    shown.push(first);
    void emit('approval:created', first);
    expect(await next(0)).toEqual([
      { kind: 'approval', id: 'ap-1', sessionId: 's-1', session: '整理周报', tool: 'exec' },
    ]);

    const second = approval('ap-2', 's-unknown');
    shown.push(second);
    void emit('approval:created', second);
    expect(await next(1)).toEqual([
      { kind: 'approval', id: 'ap-1', sessionId: 's-1', session: '整理周报', tool: 'exec' },
      { kind: 'approval', id: 'ap-2', sessionId: 's-unknown', tool: 'exec' },
    ]);

    shown.shift();
    void emit('approval:settled', { ...first, state: 'approved' });
    expect(await next(2)).toEqual([{ kind: 'approval', id: 'ap-2', sessionId: 's-unknown', tool: 'exec' }]);
    expect(pushes()).toBe(3);
  });

  it('审批所在的会话没取名也没有标题：带会话的默认名', async () => {
    const { next, emit } = await start([approvalsDouble, sessionsDouble]);
    const pending = approval('ap-1', 's-unnamed');
    shown.push(pending);
    void emit('approval:created', pending);
    expect(await next(0)).toEqual([
      {
        kind: 'approval',
        id: 'ap-1',
        sessionId: 's-unnamed',
        session: expect.stringMatching(/^会话 \d/),
        tool: 'exec',
      },
    ]);
  });

  it('插件失败与恢复、缺服务与补上都推；故障没变时（别的插件启停）只推 plugins.changed，不推 attention.changed', async () => {
    const { app, received, pushes, attention, next } = await start([failing, needy, bystander]);
    const needyItem = {
      kind: 'plugin',
      instance: needy.name,
      state: 'pending',
      ...clear,
      lacking: [{ service: absent.name, chain: [], root: { kind: 'unprovided', service: absent.name } }],
    };
    expect(await attention()).toEqual([
      { kind: 'plugin', instance: failing.name, state: 'error', error: '缺少服务地址', ...clear },
      needyItem,
    ]);

    const changes = () => received.filter(e => e.type === 'plugins.changed').length;
    const before = changes();
    await app.plugins.disable(bystander.name);
    await app.plugins.enable(bystander.name);
    await vi.waitFor(() => expect(changes()).toBeGreaterThan(before));
    // plugins.changed 合并后才推，attention.changed 当场推：前者到了，后者要推的话早已到了。推送与读口的回应走两条连接：
    // 读口回来时，同一拍里要推的 attention.changed 也早已到了
    await attention();
    expect(pushes()).toBe(0);

    await app.plugins.reload(failing.name, { config: { ok: true } });
    expect(await next(0)).toEqual([needyItem]);

    app.bind({ provide }).provide.use(absent, {});
    expect(await next(1)).toEqual([]);

    await app.plugins.reload(failing.name, { config: {} });
    expect(await next(2)).toEqual([
      { kind: 'plugin', instance: failing.name, state: 'error', error: '缺少服务地址', ...clear },
    ]);
  });

  it('链：缺的服务沿依赖链追到根，链上每个无法启动的插件各计 1；插件列表给同一份原因', async () => {
    const { attention, row } = await start([failingRoot, middle, top]);
    const root = { kind: 'error', instance: failingRoot.name, error: '打不开数据库' };
    const items = await attention();
    expect(items).toEqual([
      { kind: 'plugin', instance: failingRoot.name, state: 'error', error: '打不开数据库', ...clear },
      {
        kind: 'plugin',
        instance: middle.name,
        state: 'pending',
        ...clear,
        lacking: [{ service: rootService.name, chain: [failingRoot.name], root }],
      },
      {
        kind: 'plugin',
        instance: top.name,
        state: 'pending',
        ...clear,
        lacking: [{ service: middleService.name, chain: [middle.name, failingRoot.name], root }],
      },
    ]);
    expect(await row(top.name)).toMatchObject({
      state: 'pending',
      ...clear,
      lacking: items[2].kind === 'plugin' && items[2].lacking,
    });
  });

  it('根的状态变了（失败转停用）推 attention.changed：链上的插件改写根已停用，根自己不再是故障', async () => {
    const { app, next } = await start([failingRoot, middle, top]);
    await app.plugins.disable(failingRoot.name);
    const root = { kind: 'disabled', instance: failingRoot.name };
    expect(await next(0)).toEqual([
      {
        kind: 'plugin',
        instance: middle.name,
        state: 'pending',
        ...clear,
        lacking: [{ service: rootService.name, chain: [failingRoot.name], root }],
      },
      {
        kind: 'plugin',
        instance: top.name,
        state: 'pending',
        ...clear,
        lacking: [{ service: middleService.name, chain: [middle.name, failingRoot.name], root }],
      },
    ]);
  });

  it('故障的插件没变、链变了（提供者卸掉了）也推：比较连同链与根', async () => {
    const { app, attention, next } = await start([middle, failingRoot]);
    await app.plugins.disable(failingRoot.name);
    await next(0);
    await app.plugins.unload(failingRoot.name);
    expect(await next(1)).toEqual([
      {
        kind: 'plugin',
        instance: middle.name,
        state: 'pending',
        ...clear,
        lacking: [{ service: rootService.name, chain: [], root: { kind: 'unprovided', service: rootService.name } }],
      },
    ]);
    expect((await attention()).map(item => item.kind === 'plugin' && item.instance)).toEqual([middle.name]);
  });

  it('只在等别的插件启动的不算故障：不在列表里、不计数；插件列表照样给出在等谁', async () => {
    const entered = deferred();
    const gate = deferred();
    const { app, attention, row } = await start([patient, needy]);
    const registering = app.plugins.register(slowProvider(entered.resolve, gate.promise), {});
    try {
      await entered.promise;
      expect((await attention()).map(item => item.kind === 'plugin' && item.instance)).toEqual([needy.name]);
      expect(await row(patient.name)).toMatchObject({
        state: 'pending',
        lacking: [],
        waiting: [
          {
            service: slowService.name,
            chain: ['zz-attention-slow'],
            root: { kind: 'starting', instance: 'zz-attention-slow' },
          },
        ],
      });
    } finally {
      gate.resolve();
      await registering;
    }
  });

  it('失败而必填项没填：列出没填的配置项', async () => {
    const { attention } = await start([unconfigured]);
    expect(await attention()).toEqual([
      {
        kind: 'plugin',
        instance: unconfigured.name,
        state: 'error',
        error: '缺少配置项 apiKey，填入后生效',
        ...clear,
        unconfigured: ['apiKey'],
      },
    ]);
  });

  it('提示登记、替换与撤回各推一次，带所属实例；审批在前，其后是插件故障与提示', async () => {
    const { app, pushes, next, emit } = await start([approvalsDouble, failing]);
    const service = app.bind({ services }).services.use.get(webuiServer)!;

    const off = service.addNotice(
      { id: 'pending', level: 'action', title: '1 张工单待处理', open: 'config' },
      'zz-owner',
    );
    expect(await next(0)).toEqual([
      { kind: 'plugin', instance: failing.name, state: 'error', error: '缺少服务地址', ...clear },
      { kind: 'notice', instance: 'zz-owner', id: 'pending', level: 'action', title: '1 张工单待处理', open: 'config' },
    ]);

    const replace = service.addNotice({ id: 'pending', level: 'action', title: '2 张工单待处理' }, 'zz-owner');
    expect((await next(1)).at(-1)).toMatchObject({ kind: 'notice', title: '2 张工单待处理' });
    const pending = approval('ap-1', 's-1');
    shown.push(pending);
    void emit('approval:created', pending);
    expect((await next(2)).map(item => item.kind)).toEqual(['approval', 'plugin', 'notice']);

    // 撤回已被替换的那次登记不算变化：之后只有 replace() 的一次
    off();
    replace();
    expect((await next(3)).map(item => item.kind)).toEqual(['approval', 'plugin']);
    expect(pushes()).toBe(4);
  });
});

describe('配置里已有的不合法值', () => {
  /** 选项外的 mode 回落到默认值、照常启动；apiKey 是密钥字段 */
  const SCHEMA: ConfigSchema = {
    mode: {
      type: 'select',
      label: '模式',
      default: 'a',
      options: [
        { label: 'A', value: 'a' },
        { label: 'B', value: 'b' },
      ],
    },
    apiKey: { type: 'string', label: 'API Key', secret: true },
  };
  const lenient = definePlugin({ name: 'zz-attention-lenient', configSchema: SCHEMA, apply() {} });
  /** 同一份 schema，配置里 ok 不为 true 就无法启动 */
  const broken = definePlugin({
    name: 'zz-attention-broken',
    configSchema: { ...SCHEMA, ok: { type: 'boolean', label: 'OK' } },
    uses: { config },
    apply({ config: value }) {
      if (value.use.ok !== true) throw new Error('缺少服务地址');
    },
  });
  const notOption = { path: 'mode', kind: 'invalid', code: 'not-option', message: '不是可选值（"a"、"b"）之一' };
  const lenientItem = { kind: 'plugin', instance: lenient.name, state: 'active', ...clear, invalid: [notOption] };

  it('启用的插件配置里有不合法的值：照常运行也有它一项，写明路径与原因，插件列表给同一份；密钥引用不算不合法', async () => {
    const { attention, row } = await start([lenient], {
      plugins: { [lenient.name]: { mode: 'zzz', apiKey: { $secret: 'zz-attention.apiKey' } } },
    });
    expect(await attention()).toEqual([lenientItem]);
    expect(await row(lenient.name)).toMatchObject({ state: 'active', ...clear, invalid: [notOption] });
  });

  it('宿主不提供配置文档：不合法的值按实例在运行态生效的配置校验，插件列表给同一份', async () => {
    const { app, attention, row } = await start();
    await app.plugins.register(lenient, { mode: 'zzz' });
    expect(await attention()).toEqual([lenientItem]);
    expect(await row(lenient.name)).toMatchObject({ state: 'active', ...clear, invalid: [notOption] });
  });

  it('停用之后这一项消失、启用回来，把值改对之后消失：每次都推 attention.changed', async () => {
    const { app, pushes, attention } = await start([lenient], { plugins: { [lenient.name]: { mode: 'zzz' } } });
    /** 推送数在动作之前记下：推送可能在动作返回之前就到了 */
    const settlesTo = async (action: () => false | Promise<unknown>, expected: unknown[]) => {
      const before = pushes();
      await action();
      await vi.waitFor(async () => expect(await attention()).toEqual(expected));
      await vi.waitFor(() => expect(pushes()).toBeGreaterThan(before));
    };
    await settlesTo(() => app.plugins.disable(lenient.name), []);
    await settlesTo(() => app.plugins.enable(lenient.name), [lenientItem]);
    await settlesTo(() => app.bind({ hostConfig }).hostConfig.use.applyPluginConfig(lenient.name, { mode: 'b' }), []);
  });

  it('插件既失败又有不合法的值：只算一项，带失败说明与不合法的值', async () => {
    const { attention } = await start([broken], { plugins: { [broken.name]: { mode: 'zzz' } } });
    expect(await attention()).toEqual([
      { kind: 'plugin', instance: broken.name, state: 'error', error: '缺少服务地址', ...clear, invalid: [notOption] },
    ]);
  });

  it('只改了配置文档、插件没有重载（如会话设置写全局层）：按改后的文档重算，变了就推 attention.changed', async () => {
    const { app, attention, next } = await start([lenient], { plugins: { [lenient.name]: {} } });
    expect(await attention()).toEqual([]);
    app.bind({ hostConfig }).hostConfig.use.setPluginConfig(lenient.name, { mode: 'zzz' });
    expect(await next(0)).toEqual([lenientItem]);
  });
});

describe('契约', () => {
  it('删掉了 missing：插件列表与「需要处理」的插件项改由 lacking 与 waiting 给出', () => {
    const listed = {} as PluginListItem;
    const item = {} as Extract<AttentionItem, { kind: 'plugin' }>;
    // @ts-expect-error 插件列表不再有 missing
    expect(listed.missing).toBeUndefined();
    // @ts-expect-error 「需要处理」的插件项不再有 missing
    expect(item.missing).toBeUndefined();
  });
});
