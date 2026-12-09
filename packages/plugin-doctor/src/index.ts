import { version as nodeVersion, platform } from 'node:process';
import { commands } from '@aalis/api-commands';
import {
  type CheckCategory,
  type CheckLevel,
  type CheckResult,
  type CheckSpec,
  type DoctorReport,
  type DoctorService,
  describeUnmet,
  doctor,
  failureText,
  servicesBySeat,
  unmetDependencies,
} from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { type HostConfig, hostConfig } from '@aalis/api-host-config';
import { type PluginSourceService, pluginSource } from '@aalis/api-plugin-source';
import { type NoticeHandle, webuiServer } from '@aalis/api-webui';
import {
  type BoundOf,
  definePlugin,
  logger,
  optional,
  type PluginManagerService,
  pluginsService,
  provide,
  type ServiceSelection,
  type Services,
  services,
} from '@aalis/core';
import { asText, linesOf, type TextRef, textLines, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

const PLUGIN_NAME = '@aalis/plugin-doctor';

const uses = {
  provide,
  logger,
  events,
  services,
  plugins: optional(pluginsService),
  commands: optional(commands),
  webui: optional(webuiServer),
  hostConfig: optional(hostConfig),
  /** plugins.pending 追根：没在跑的插件会提供什么只有包清单认得出；宿主不提供插件来源时认不出 */
  source: optional(pluginSource),
};
type Caps = BoundOf<typeof uses>;

// ===== Registry =====

class DoctorRegistry implements DoctorService {
  private last: DoctorReport | undefined;
  private readonly specs = new Map<string, CheckSpec>();

  /** reported：每次运行完，诊断页按新报告刷新并发出或撤回提示 */
  constructor(
    private readonly caps: Pick<Caps, 'logger' | 'events'>,
    private readonly reported: (report: DoctorReport) => void,
  ) {}

  getLastReport(): DoctorReport | undefined {
    return this.last;
  }

  registerCheck(spec: CheckSpec): () => void {
    if (this.specs.has(spec.id)) {
      this.caps.logger.use.debug(`doctor: 检查项 ${spec.id} 被覆盖注册`);
    }
    this.specs.set(spec.id, spec);
    return () => {
      const cur = this.specs.get(spec.id);
      if (cur === spec) this.specs.delete(spec.id);
    };
  }

  listChecks(): Array<{ id: string; category: CheckCategory; pluginName?: string }> {
    return [...this.specs.values()].map(s => ({ id: s.id, category: s.category, pluginName: s.pluginName }));
  }

  async runChecks(): Promise<DoctorReport> {
    const checks: CheckResult[] = [];

    for (const spec of this.specs.values()) {
      try {
        const r = await spec.run();
        const list = Array.isArray(r) ? r : [r];
        for (const c of list) checks.push(c);
      } catch (err) {
        checks.push({
          id: spec.id,
          category: spec.category,
          level: 'error',
          message: t('checkThrew', { id: spec.id }),
          detail: textOf(err),
        });
      }
    }

    const summary = checks.reduce(
      (acc, c) => {
        acc[c.level]++;
        return acc;
      },
      { ok: 0, warn: 0, error: 0 } as DoctorReport['summary'],
    );

    this.last = {
      generatedAt: new Date().toISOString(),
      summary,
      checks,
    };

    // 通知订阅者报告换了
    this.caps.events.use.emit('doctor:updated', { generatedAt: this.last.generatedAt, summary }).catch(() => {});
    this.reported(this.last);

    return this.last;
  }
}

// ===== WebUI 页面 =====

const LEVELS: Record<CheckLevel, { text: TextRef; state?: 'attention' | 'error' }> = {
  ok: { text: t('levelOk') },
  warn: { text: t('levelWarn'), state: 'attention' },
  error: { text: t('levelError'), state: 'error' },
};

/** 「类别」一列：值照旧作标识，显示名取字典 */
const CATEGORIES: Record<CheckCategory, TextRef> = {
  env: t('categoryEnv'),
  filesystem: t('categoryFilesystem'),
  plugins: t('categoryPlugins'),
  config: t('categoryConfig'),
  service: t('categoryService'),
  other: t('categoryOther'),
};

// ===== 插件入口 =====

export default definePlugin({
  name: PLUGIN_NAME,
  displayName: t('displayName'),
  subsystem: 'platform',
  uses,
  apply({ provide, logger, events, services, plugins, commands, webui, hostConfig, source }) {
    // 诊断页只读本次激活的 registry：页面属于本插件，不该去查「当前胜出的 doctor」
    const page = webui.use.definePage({
      key: 'doctor',
      title: t('displayName'),
      icon: 'activity',
      actions: {
        runDiagnostics: {
          label: t('runNow'),
          effect: 'read',
          async handler() {
            const { ok, warn, error } = (await registry.runChecks()).summary;
            return t('ran', { ok, warn, error });
          },
        },
      },
      content: [
        { type: 'actions', actions: ['runDiagnostics'] },
        {
          type: 'info',
          id: 'summary',
          label: t('lastRun'),
          data() {
            const last = registry.getLastReport();
            if (!last) return [{ label: t('time'), value: t('notRunYet') }];
            return [
              { label: t('time'), value: last.generatedAt, kind: 'time' },
              { label: t('levelOk'), value: last.summary.ok },
              { label: t('countWarn'), value: last.summary.warn },
              { label: t('countError'), value: last.summary.error },
            ];
          },
        },
        {
          type: 'table',
          id: 'checks',
          label: t('results'),
          rowKey: 'key',
          empty: t('noResults'),
          columns: [
            { key: 'level', label: t('columnLevel'), kind: 'status', primary: true },
            { key: 'category', label: t('columnCategory') },
            { key: 'id', label: t('columnCheck'), kind: 'code' },
            { key: 'message', label: t('columnMessage'), primary: true },
            { key: 'detail', label: t('columnDetail'), kind: 'long-text' },
          ],
          // 检查项的 id 可能重复（一个检查项回多条结果），行按报告里的次序标识
          data: () =>
            (registry.getLastReport()?.checks ?? []).map((check, i) => ({
              key: String(i),
              level: LEVELS[check.level],
              category: CATEGORIES[check.category],
              id: check.id,
              message: check.message,
              detail: check.detail,
            })),
        },
      ],
    });

    let notice: NoticeHandle | undefined;
    const registry = new DoctorRegistry({ logger, events }, report => {
      page.invalidate();
      const { error, warn } = report.summary;
      if (error + warn === 0) {
        notice?.clear();
        notice = undefined;
        return;
      }
      // 「诊断有 2 项错误、1 项警告」：只写不为零的
      notice = webui.use.notify({
        id: 'checks',
        level: error > 0 ? 'error' : 'action',
        title:
          error > 0 && warn > 0
            ? t('noticeErrorsWarnings', { error, warn })
            : error > 0
              ? t('noticeErrors', { error })
              : t('noticeWarnings', { warn }),
        open: { page: 'doctor' },
      });
    });
    // 注册 builtin 检查项（与第三方插件走同一条注册路径，自然出现在 listChecks 里）。先于 provide：
    // provide 那次调用里，先激活的插件经 optional(doctor) 攒下的检查项就补登记进来，内置项要排在它们前面
    registerBuiltinChecks(registry, plugins, services.use, hostConfig, source);
    provide.use(doctor, registry);

    // 注册 /doctor 命令 —— 聊天平台、WebUI 与终端客户端通用的入口。门槛 2 级：报告带存储根的宿主路径、
    // 插件报错原文（其中可能有内网地址与端口），不该让群里人人都能看到
    commands.use
      .command('doctor', t('commandDescription'), { policy: { level: 2, confirm: false } })
      .action(async () => {
        const report = await registry.runChecks();
        return formatReport(report);
      });
  },
});

// ===== Builtin checks（同样走 registerCheck，所有 check 一视同仁）=====
//
// 此处只保留「与领域无关、纯 doctor 自身职能」的检查项。原本的 fs.data 已迁出到
// plugin-storage-local，经 doctor 契约自行注册——避免 doctor 反向硬依赖业务插件。
//
// `plugins.status` 留在这里：它读 PluginManager（核心服务），不属于任何业务插件领域；
// 若未来 PluginManager 自带 self-check，可一并迁走。`services.preferences` 同理，读的是宿主配置与服务容器；
// `config.secrets` 读的是宿主配置。
function registerBuiltinChecks(
  reg: DoctorRegistry,
  plugins: ServiceSelection<PluginManagerService>,
  services: Services,
  host: ServiceSelection<HostConfig>,
  source: ServiceSelection<PluginSourceService>,
): void {
  reg.registerCheck({
    id: 'env.node',
    category: 'env',
    pluginName: PLUGIN_NAME,
    run() {
      const [major, minor] = nodeVersion.slice(1).split('.').map(Number);
      const supported = major > 24 || (major === 24 && minor >= 15);
      return {
        id: 'env.node',
        category: 'env',
        level: supported ? 'ok' : 'error',
        message: `Node ${nodeVersion}`,
        detail: supported ? undefined : t('nodeTooOld'),
      };
    },
  });

  reg.registerCheck({
    id: 'env.platform',
    category: 'env',
    pluginName: PLUGIN_NAME,
    run() {
      return { id: 'env.platform', category: 'env', level: 'ok', message: t('platform', { platform }) };
    },
  });

  reg.registerCheck({
    id: 'plugins.status',
    category: 'plugins',
    pluginName: PLUGIN_NAME,
    run() {
      if (!plugins.present) {
        return {
          id: 'plugins.service',
          category: 'plugins',
          level: 'warn',
          message: t('noPluginManager'),
        };
      }
      const pm = plugins.use;
      const status = pm.getStatus();
      // 失败按失败说明认：初始化失败、回滚还没做完的仍显示 deactivating
      const errored = status.filter(s => s.failure !== undefined);
      const active = status.filter(s => s.state === 'active');
      const closing = status.filter(s => s.state === 'deactivating');
      // 缺与在等：与 WebUI 同一判据（api-doctor），缺的沿链追到根；只在等提供者启动的不算未就绪。
      // 没有缺的时只说「无缺服务」：pending 的插件可能还在等别的插件启动，在 plugins.waiting 里报
      const unmet = [
        ...unmetDependencies(status, servicesBySeat(services), name =>
          source.present ? source.use.declaredProvides(name) : [],
        ),
      ];
      const lacking = unmet.filter(([, u]) => u.lacking.length > 0);
      const waiting = unmet.filter(([, u]) => u.lacking.length === 0 && u.waiting.length > 0);
      const lines = (entries: typeof unmet) =>
        textLines(entries.map(([instance, u]) => t('pluginLine', { instance, reason: describeUnmet(u) })));
      return [
        {
          id: 'plugins.active',
          category: 'plugins',
          level: 'ok',
          message: t('pluginsActive', { active: active.length, total: status.length }),
        },
        {
          id: 'plugins.errored',
          category: 'plugins',
          level: errored.length === 0 ? 'ok' : 'error',
          message: errored.length === 0 ? t('noErrored') : t('errored', { count: errored.length }),
          detail:
            errored.length > 0
              ? textLines(errored.map(p => t('pluginLine', { instance: p.instanceId, reason: failureText(p) ?? '' })))
              : undefined,
        },
        {
          id: 'plugins.pending',
          category: 'plugins',
          level: lacking.length === 0 ? 'ok' : 'warn',
          message: lacking.length === 0 ? t('noLacking') : t('lacking', { count: lacking.length }),
          detail: lacking.length > 0 ? lines(lacking) : undefined,
        },
        ...(waiting.length > 0
          ? [
              {
                id: 'plugins.waiting',
                category: 'plugins' as const,
                level: 'ok' as const,
                message: t('waiting', { count: waiting.length }),
                detail: lines(waiting),
              },
            ]
          : []),
        // 正在关的各自在等谁：core 不计时，关不完的从这里看出卡在谁身上
        ...(closing.length > 0
          ? [
              {
                id: 'plugins.closing',
                category: 'plugins' as const,
                level: 'ok' as const,
                message: t('closing', { count: closing.length }),
                detail: textLines(
                  closing.map(({ instanceId, waitingFor = [] }) =>
                    t('pluginLine', {
                      instance: instanceId,
                      reason: waitingFor.length > 0 ? t('closingFor', { others: waitingFor }) : t('closingSelf'),
                    }),
                  ),
                ),
              },
            ]
          : []),
      ];
    },
  });

  // 配置文档里的服务偏好指向的提供者此刻不在这个服务里：偏好没有生效，服务落到了别的提供者上（模型删了、插件停用了）。
  // 全局偏好与各插件的本插件偏好（pluginServicePreferences）各查一遍，每个这样的偏好一条，写明实际在用哪个：按偏好所在
  // 口径的解析顺序排第一的就是在用的
  reg.registerCheck({
    id: 'services.preferences',
    category: 'service',
    pluginName: PLUGIN_NAME,
    run() {
      const results: CheckResult[] = [];
      const doc = host.present ? host.use : undefined;
      for (const plugin of [undefined, ...Object.keys(doc?.get('pluginServicePreferences') ?? {})]) {
        for (const [name, preferred] of Object.entries(doc?.getServicePreferences({ for: plugin }) ?? {})) {
          const entries = services.inspect(name, { for: plugin });
          if (entries.some(entry => entry.contextId === preferred)) continue;
          const [inUse] = entries;
          // 在用的提供者的标签是 core 的展示值（unknown）：是字符串或文字对象才写出来，否则只写 id
          const label = inUse && asText(inUse.label);
          results.push({
            id: plugin === undefined ? `services.preferences.${name}` : `services.preferences.${plugin}.${name}`,
            category: 'service',
            level: 'warn',
            message:
              plugin === undefined
                ? t('preferenceMissed', { name, preferred })
                : t('pluginPreferenceMissed', { plugin, name, preferred }),
            detail: textLines([
              !inUse
                ? t('noProvider')
                : label
                  ? t('inUse', { label, id: inUse.contextId })
                  : t('inUseId', { id: inUse.contextId }),
              plugin === undefined
                ? t('fixPreference', { name, preferred })
                : t('fixPluginPreference', { plugin, preferred }),
            ]),
          });
        }
      }
      return results.length > 0
        ? results
        : { id: 'services.preferences', category: 'service', level: 'ok', message: t('preferencesInEffect') };
    },
  });

  // 配置里引用的密钥不在宿主的密钥存储里：宿主已各记一条日志，这里也报出来。不经 parseConfig 读配置的插件拿到引用对象
  // 不会激活失败，只看日志的话这种情况没人发现。每个这样的实例一条，点名字段与键
  reg.registerCheck({
    id: 'config.secrets',
    category: 'config',
    pluginName: PLUGIN_NAME,
    run() {
      const results = (host.present ? host.use.danglingSecrets() : []).map(
        ({ instanceId, refs }): CheckResult => ({
          id: `config.secrets.${instanceId}`,
          category: 'config',
          level: 'error',
          message: t('secretsDangling', {
            instance: instanceId,
            items: refs.map(({ path, key }) => t('secretAt', { path, key })),
          }),
        }),
      );
      return results.length > 0
        ? results
        : { id: 'config.secrets', category: 'config', level: 'ok', message: t('secretsResolved') };
    },
  });
}

// ===== helpers =====

/**
 * /doctor 的回复：聊天栏排版，按 level 分组，加换行，避免一坨平铺。整份报告是文字对象，出口按读者的语言渲染；各检查项的
 * message 与 detail 原样作参数，detail 逐行缩进（见 detailLines）
 */
export function formatReport(report: DoctorReport): TextRef {
  const byLevel = { error: [] as CheckResult[], warn: [] as CheckResult[], ok: [] as CheckResult[] };
  for (const c of report.checks) byLevel[c.level].push(c);

  const { ok, warn, error } = report.summary;
  const lines: (string | TextRef)[] = [
    t('reportTitle', { at: Date.parse(report.generatedAt) }),
    t('reportSummary', { ok, warn, error }),
  ];

  const sections: Array<[CheckLevel, TextRef]> = [
    ['error', t('reportErrors')],
    ['warn', t('reportWarnings')],
    ['ok', t('reportPassed')],
  ];

  for (const [level, title] of sections) {
    const items = byLevel[level];
    if (items.length === 0) continue;
    lines.push('', title);
    for (const c of items) {
      lines.push(t('reportCheck', { check: `${c.category}/${c.id}`, message: c.message }));
      for (const detail of detailLines(c.detail)) lines.push(t('reportDetail', { detail }));
    }
  }

  return textLines(lines);
}

/**
 * 详情拆成行，好逐行缩进：textLines 生成的文字对象按段拆，字符串再按换行拆；别的文字对象渲染之前分不出行，算一行
 */
function detailLines(detail: CheckResult['detail']): (string | number | TextRef)[] {
  if (!detail) return [];
  const parts = typeof detail === 'string' ? [detail] : (linesOf(detail) ?? [detail]);
  return parts.flatMap<string | number | TextRef>(part => (typeof part === 'string' ? part.split('\n') : part));
}
