import { approvals } from '@aalis/api-approval';
import type { ExecutionGuardContext, OperationPolicy, Threshold, UserIdentity, Verdict } from '@aalis/api-authority';
import { authority as authorityService, DEFAULT_AUTHORITY, withinScope } from '@aalis/api-authority';
import { commands as commandsService } from '@aalis/api-commands';
import { contributions as contributionsService } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks as hooksService } from '@aalis/api-hooks';
import { messageArchive } from '@aalis/api-message-archive';
import { reach } from '@aalis/api-reach';
import { layerLabel, SETTINGS_ABSENT, sessionFieldLevel, sessionSettings } from '@aalis/api-session-settings';
import { storage as storageService } from '@aalis/api-storage';
import { APPROVAL_PARAM, tools as toolsService } from '@aalis/api-tools';
import { archiveSwallowed } from '@aalis/api-trigger';
import { type NoticeHandle, webuiServer } from '@aalis/api-webui';
import {
  type BoundOf,
  definePlugin,
  type HostConfig,
  hostConfig,
  lifecycle,
  logger,
  optional,
  provide,
} from '@aalis/core';
import { isUnsafeConfigKey, readFieldValue, type WireSchemaField } from '@aalis/schema-config';
import { isTextError, TextError, type TextRef, textClauses, textLines, textOf, toSource } from '@aalis/schema-i18n';
import { arrivalTag, onePerson, sameIdentity } from '@aalis/schema-message';
import { AuthorityManager } from './authority-manager.js';
import { identityOfKey, isGrantEntry, isGroupName, originKind } from './authority-model.js';
import { t } from './texts.js';

// ===== 插件入口 =====

// 裁决要读整份宿主配置（owners / deniedCapabilities / authorityOverrides…），缺了它权限系统无从裁决，
// 故 apply 里直接用它的业务句柄、缺席即抛；但它由宿主在根上提供、没有任何插件 provide 它，声明成 required
// 只会让依赖图上挂一条永远解析不到提供者的告警。等级表（users.json）经 storage 读写，
// storage 必需的缘由见下面读等级表与落盘两处。
// 被守卫、被管理的那几项（commands / tools / webui）缺席时只是少一条接线，不该拦住权限服务本身上线。
// approvals 缺席时要人批的工具调用一律拒绝；触及缺席时没有免确认、要人批时按问。权限页的两个可选项来源经贡献点交付，缺席时页上的多选没有选项。
// 「操作门槛」里的设置项来自会话设置的列举，范围随设置项变的写它在各层的值；会话设置缺席时设置项这一类为空，范围那一列写明读不出。
const uses = {
  provide,
  hostConfig: optional(hostConfig),
  events,
  logger,
  lifecycle,
  webui: optional(webuiServer),
  commands: optional(commandsService),
  tools: optional(toolsService),
  storage: storageService,
  approvals: optional(approvals),
  reach: optional(reach),
  sessionSettings: optional(sessionSettings),
  contributions: optional(contributionsService),
  /** 不理被封禁的人的话；缺席时没有入站可挡 */
  hooks: optional(hooksService),
  /** 不理的话照样存下 */
  messageArchive: optional(messageArchive),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-authority',
  displayName: t('displayName'),
  subsystem: 'authority',
  // owner、全局禁用、权限声明覆盖与权限组写在配置文档顶层
  hostConfigKeys: {
    owners: { label: t('configOwnersLabel'), description: t('configOwnersDescription') },
    deniedCapabilities: {
      label: t('configDeniedCapabilitiesLabel'),
      description: t('configDeniedCapabilitiesDescription'),
    },
    authorityOverrides: {
      label: t('configAuthorityOverridesLabel'),
      description: t('configAuthorityOverridesDescription'),
    },
    authorityGroups: { label: t('configAuthorityGroupsLabel'), description: t('configAuthorityGroupsDescription') },
  },
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { commands, contributions, events, lifecycle, logger, storage, tools, webui } = caps;
  const config = caps.hostConfig.use;

  // 只有工具与指令有登记：按能力串的类型向那一家只取这个名字名下的 alias，别的类型（如 setting:）没有登记
  const manager = new AuthorityManager(config, logger.use, storage.use, capability => {
    const at = capability.indexOf(':');
    const type = capability.slice(0, at);
    const registry = type === 'tool' ? tools : type === 'command' ? commands : undefined;
    return registry?.present ? registry.use.aliasesOf(capability.slice(at + 1)).map(alias => `${type}:${alias}`) : [];
  });
  const saveUser = defineAuthorityPage({
    webui,
    commands,
    tools,
    sessionSettings: caps.sessionSettings,
    contributions,
    config,
    manager,
  });

  // 配置文件里的 owners、deniedCapabilities、authorityOverrides 有写坏的：记一条告警，发提示让 owner 在「需要处理」看到，改对之后撤回。
  // 三项读到的值变了才报（configProblems）：激活时看一次，配置文档改了（写方法、热重载）之后再看，裁决时不报
  let configNotice: NoticeHandle | undefined;
  const reportConfig = (): void => {
    const problems = manager.configProblems();
    if (problems === undefined) return;
    if (problems.length === 0) {
      configNotice?.clear();
      configNotice = undefined;
      return;
    }
    const detail = textClauses(problems);
    logger.use.warn(`配置文件里的权限设置有写坏的，写坏的部分不算：${toSource(detail)}`);
    configNotice = webui.use.notify({
      id: 'config-invalid',
      level: 'action',
      title: t('configInvalidTitle', { count: problems.length }),
      detail: t('configInvalidDetail', { problems: detail }),
    });
  };
  reportConfig();
  caps.hostConfig.follow(document => document.watch(reportConfig));

  // users.json 读不出来时拒写，文件里的封禁与等级也没载入：发提示让 owner 在「需要处理」看到，重读成功后撤回
  let loadNotice: NoticeHandle | undefined;
  const reportLoad = (): void => {
    loadNotice?.clear();
    const reason = manager.lastLoadError;
    loadNotice =
      reason === undefined
        ? undefined
        : webui.use.notify({
            id: 'users-load',
            level: 'error',
            title: t('loadFailedTitle'),
            detail: t('loadFailedDetail', { reason }),
          });
  };
  // 用户等级存于 data:/users.json，经 storage 读写。follow 首挂时读一次；storage 换人后重挂，按新那一家的文件再读一次
  // （前一次还没读完的不再算数）。读一次即完，storage 换人时没有要拆的东西，故不返回清理
  let loading: Promise<void> | undefined;
  storage.follow(() => {
    loading = manager
      .init()
      .then(
        () => logger.use.debug('授权用户等级已加载'),
        // err 作参数交给 logger 渲染：模板字符串遇到转不成字符串的值会抛，被下面的兜底吞掉、一条告警都不留
        err => logger.use.warn('授权用户等级加载失败:', err),
      )
      .then(reportLoad)
      // 上报器自身失败（宿主经 AppOptions 注入的 logger 或它的时钟抛错）不外抛，成败两条回调都算：
      // 发布之前的读取下面的 await 在等，抛出去会让激活失败；发布之后换人的重读没人等，未处理的拒绝会被宿主当致命错误退出进程
      .catch(() => {});
  });
  // storage 必需，apply 开始时已有提供者，follow 同步首挂：等级表载入之后才发布。这期间 storage 换成另一家的接着等新那一家的
  // 读取：每等完一次当场再看有没有更新的一次，没有就不让出、直接发布，换的时刻落不进读完与发布之间。
  // 服务一发布别的插件就能用，等级表还空着的话封禁用户按默认 0 级通过
  let loaded: Promise<void> | undefined;
  do {
    loaded = loading;
    await loaded;
  } while (loaded !== loading);
  caps.provide.use(authorityService, manager);

  // 被封禁的人说的话到此为止：不跑指令、不当成审批的应答（钩子按插件名排，本插件在它们前面），不开轮、不计进触发、碰不到禁言关键词，
  // 话照样存下。带来源的注入不是谁说的话，照常往下走
  caps.hooks.use.middleware(INBOUND_PHASE.COMMAND, async ({ message }, next) => {
    const { source, platform, userId } = message;
    if (source || !userId || manager.meetsLevel([{ platform, userId }], 0)) return next();
    logger.use.debug(`[authority] 说话的人被封禁，不理${arrivalTag(message)} | session=${message.sessionId}`);
    await archiveSwallowed(message, caps.messageArchive, logger.use, '[authority]');
  });

  // ===== 执行守卫：判定里有拒的 → 硬禁与封禁 → 门槛 → 要不要确认 → 直接做，或要人批 =====
  // 判这一轮的人（守卫上下文的 people）：名单里每个人此刻的等级与组都现查，人人都过才算。声明了 touches 的工具经 approveFor 交来
  // 判定（取别的会话的东西、碰本机），按在不在范围内取门槛与确认，判定要问的要 owner 批
  /** 会话此刻的档位与审批设置；触及不在时没有，按没开免确认、要人批时问 */
  const boundaryOf = ({ sessionId, platform }: ExecutionGuardContext) =>
    caps.reach.present ? caps.reach.use.boundaryOf(sessionId, platform) : undefined;
  const guard = async (g: ExecutionGuardContext): Promise<Verdict> => {
    // 判不出来历的拒，不出卡
    const judgments = g.judgments ?? [];
    for (const judgment of judgments) if (!judgment.ok) return judgment;
    const asks = judgments.flatMap(judgment =>
      judgment.ok && judgment.ask !== undefined ? [toSource(judgment.ask)] : [],
    );
    const out = judgments.some(judgment => judgment.ok && !withinScope(g.people, judgment));
    // 两种写法：不带 hash 的管所有叫这个名字的，带 hash 的只管这一条
    const capability = `${g.type}:${g.name}`;
    const alias = `${g.type}:${g.alias}`;
    // 按此刻的生效声明取门槛，再按名单裁决：首判与在等时的重判是同一个判法。生效声明是插件的声明叠上 owner 的覆盖（带 hash 的压过
    // 不带的），门槛与确认都取它；系统源也评估，防绕过提权，不看物理发言者。交了判定、全部在范围内的按范围内门槛（没写的按普通门槛），
    // 有在范围外的按普通门槛
    const judge = () => {
      const policy = manager.policyOf(capability, g.policy, alias);
      const threshold = g.judgments !== undefined && !out ? (policy.inScope ?? policy.level) : policy.level;
      return { policy, threshold, access: manager.access(g.people, capability, threshold, g.toolGroups, alias) };
    };
    const { policy, threshold: level, access } = judge();
    const boundary = boundaryOf(g);
    const noConfirm = boundary?.noConfirm === true && boundary.onBoundary !== 'deny';
    if (access && 'refused' in access) return { ok: false, reason: access.refused };
    // 会话开了免确认（要人批时不是直接拒绝）的不出卡。判定要问的只有这一轮的人全是 owner 时直接做：与卡上「只有 owner 能批」
    // 同一个判据，权限组与门槛覆盖都不放宽它；其余够门槛的直接做，不够的直接拒
    if (noConfirm) {
      if (asks.length > 0 && !manager.meetsLevel(g.people, 'owner')) {
        return { ok: false, reason: t('ownerOnlyCapability', { capability }) };
      }
      return access ? { ok: false, reason: access.below } : { ok: true };
    }
    // 要确认：判定要问的（越界或碰受保护的路径）与有在范围外的一律要；全部在范围内的按声明（owner 也受它约束，防注入借权），没人
    // 可问的受信来源（skipConfirm）只在这一轮的人都是 owner 的账号时免
    const confirm =
      asks.length > 0 || out || (policy.confirm && !(g.skipConfirm && manager.meetsLevel(g.people, 'owner')));
    if (!access && !confirm) return { ok: true };

    // 指令由人亲手输入，不出卡：门槛不够拒；确认的是发出者本人的意图，由指令服务当面问，问不到（注入的指令）就拒。在等确认时
    // 与在等的卡同一个机制：按此刻的声明、名单与门槛重判，不再只差确认（有人被拒、门槛不够）就作废这一问，回重判的拒绝语；这次
    // 激活关闭（停用、重载）时同样作废、按没确认拒：关闭时守卫已摘掉，确认之后不能再按这次激活的判定放行。调用方的 signal 断开
    //（这条指令撤回登记）时同样作废、按没确认拒，与卡随它撤回一样
    if (g.type === 'command') {
      if (access) return { ok: false, reason: access.below };
      // 问之前就取：等的期间指令服务可能停下
      const command = typedCommand(caps, g.name);
      if (!g.confirmIntent) return { ok: false, reason: t('intentUnreachable', { command }) };
      let refusal: TextRef | undefined;
      const stale = staleWatch(() => {
        const { access: verdict } = judge();
        refusal = verdict && ('refused' in verdict ? verdict.refused : verdict.below);
        return refusal === undefined;
      }, g.signal);
      try {
        return (await g.confirmIntent(stale.signal))
          ? { ok: true }
          : { ok: false, reason: refusal ?? t('intentDeclined', { command }) };
      } finally {
        stale.off();
      }
    }

    // 工具由模型调用：要人批，几个人的一轮也一样。判定要问的（越界、碰受保护的路径）只有 owner 能批；别的由够这次门槛的人批
    //（批的那一刻按等级算，名单里的人也算）
    const approverOf = (threshold: Threshold): Threshold => (asks.length > 0 ? 'owner' : threshold);
    const approver = approverOf(level);
    const need = access && !confirm ? access.below : t('needsConfirm', { capability });
    const refuse = (key: 'noCardAutonomous' | 'noCardBoundary' | 'approvalsAbsent'): Verdict => ({
      ok: false,
      reason: t(key, { need }),
    });
    if (originKind(g) !== 'hand') return refuse('noCardAutonomous');
    if (boundary?.onBoundary === 'deny') return refuse('noCardBoundary');
    if (!caps.approvals.present) return refuse('approvalsAbsent');
    if (!g.reason) {
      const example = JSON.stringify({
        ...g.given,
        [APPROVAL_PARAM]: { ...(g.given?.[APPROVAL_PARAM] as object | undefined), reason: '…' },
      });
      return { ok: false, reason: t('noCardReason', { need, example }) };
    }
    // 卡在等时出这张卡的依据变了就撤：会话的档位与审批设置与出卡时的不同，或按此刻的名单与门槛重判，有人被拒（封禁、硬禁）或要
    // 什么人批变了（owner 调了门槛），或这次激活关闭（停用、重载）。批下来的卡一定还是此刻该出的那张
    const stale = staleWatch(() => {
      const now = boundaryOf(g);
      if (
        now?.tier !== boundary?.tier ||
        now?.onBoundary !== boundary?.onBoundary ||
        now?.noConfirm !== boundary?.noConfirm
      )
        return false;
      const { threshold, access: verdict } = judge();
      return !(verdict && 'refused' in verdict) && approverOf(threshold) === approver;
    });
    try {
      const outcome = await caps.approvals.use.request(
        {
          sessionId: g.sessionId,
          turnId: g.turnId,
          callId: g.callId,
          people: g.people,
          tool: g.name,
          alias: g.alias,
          args: g.args ?? {},
          rule:
            asks.length > 0
              ? `判定要问：${asks.join('；')}`
              : !confirm
                ? `${capability} 的门槛是 ${level}`
                : out
                  ? `${capability} 这次在范围外，范围外一律要确认`
                  : g.policy.confirm
                    ? `${capability} 声明要确认`
                    : `authorityOverrides 把 ${capability} 设为要确认`,
          approver,
          ...(asks.length > 0 && { asks }),
          reason: g.reason,
          canAnswer: who => manager.meetsLevel([who], approver),
          stale: stale.signal,
        },
        g.signal,
      );
      return outcome.approved ? { ok: true } : { ok: false, reason: outcome.message };
    } finally {
      stale.off();
    }
  };

  /**
   * 卡没结或指令在等确认时盯着放行的依据：会话与场所层的设置（session-settings:changed）、宿主文档（host-config 的 watch：门槛覆盖、
   * 权限组、owner 与禁用都在里面）或等级表（watchUsers）变了之后重判，holds 不再成立就断开 signal，审批服务按撤销结算这张卡、
   * 指令服务按没确认结算这一问。这次激活关闭时 signal 同样断开：关闭时守卫已摘掉，这几项订阅与 canAnswer 用的等级表都是这次
   * 激活的，留着的话批下来、确认之后仍按这次激活的判定放行。给了 caller（调用方的中止信号）的，它断开时 signal 同样断开
   */
  const staleWatch = (holds: () => boolean, caller?: AbortSignal) => {
    const controller = new AbortController();
    const recheck = () => {
      if (!holds()) controller.abort();
    };
    const offs = [
      events.use.on('session-settings:changed', recheck),
      caps.hostConfig.follow(config => config.watch(recheck)),
      manager.watchUsers(recheck),
    ];
    return {
      signal: AbortSignal.any([controller.signal, lifecycle.use.signal, ...(caller ? [caller] : [])]),
      off: () => {
        for (const off of offs) off();
      },
    };
  };

  // 注入到 commands / tools（follow 在 provider 上线/重启时各调一次）。本插件停用时摘掉：守卫闭包里是这次激活的等级表与
  // 审批服务，留着的话停用之后执行仍按旧的裁决，帮助却已按没有权限服务列。摘掉后两处退回 fail-closed
  //（需要更高等级或确认的一律拒绝）
  commands.follow(svc => {
    svc.setExecutionGuard(guard);
    logger.use.debug('权限守卫已注入: commands');
    return () => svc.setExecutionGuard(undefined);
  });
  tools.follow(svc => {
    svc.setExecutionGuard(guard);
    logger.use.debug('权限守卫已注入: tools');
    return () => svc.setExecutionGuard(undefined);
  });

  // 落盘走拆卸：停机之外，reload / unload / disable / 依赖降级级联这些拆卸路径也要落盘，否则热重载即丢等级数据。
  // 清理执行时本插件发布的权限服务、登记的指令与权限页动作都已撤回，required 本插件的插件都已关完，不再有新的改动进来，
  // 落盘一次即可。storage 必需：它的提供者被停用、卸载、重启或随停机关闭、又没有别的 storage 可用时，要等本插件
  // 整个关完才开始关（它经 optional 依赖也用到本插件时也一样：关闭的先后只看 required），写盘时它在。
  //
  // 必须 async 并 await flushed()：save() 只是把写排上写链就同步返回，
  // 而拆卸只在回调返回 thenable 时才等待——回调返回 void 时整条拆卸链一个环节都不等
  // 这次写，停机退出与重载都会静默丢掉封禁/等级。
  // flushed() 无条件 await：dirty 已为 false 时 save() 会早退，要等的是先前挂上去的那次写。
  lifecycle.use.onDispose(async () => {
    manager.save();
    await manager.flushed();
  });

  // ===== 权限指令 =====

  // /authority [target] — 查看自己或指定用户的权限等级。会披露他人的权限等级：1 级，不确认
  commands.use
    .command('authority [target:string]', t('authorityDescription'), { policy: { level: 1, confirm: false } })
    .action(async (argv, target) => {
      const describe = (platform: string, userId: string | undefined, self: boolean): TextRef => {
        const who = `${platform}:${userId}`;
        if (manager.isOwner(platform, userId)) return self ? t('ownerSelf') : t('ownerOther', { who });
        const entry = userId
          ? manager.listUsers().find(u => u.platform === platform && u.userId === userId)
          : undefined;
        const level = entry?.level ?? DEFAULT_AUTHORITY;
        const line = self ? t('levelSelf', { level }) : t('levelOther', { who, level });
        if (!entry?.groups.length) return line;
        return textLines([line, t('memberOf', { groups: memberGroups(manager, entry.groups) })]);
      };
      if (target) {
        const identity = identityOfKey(String(target));
        if (!identity) return t('targetFormat');
        return describe(identity.platform, identity.userId, false);
      }
      // 几个人与没有人的一轮不算其中任何一个人：查不到自己，按 0 级显示
      const me = onePerson(argv.session.people);
      return describe(me?.platform ?? argv.session.platform, me?.userId, true);
    });

  // /level、/perm：权限管理只有 owner（防自授）。指令的门槛能被权限组（如 command:*）与门槛覆盖放开，两条指令的处理函数因此
  // 自己核这一轮的人全是 owner，不是就拒，什么都不改

  // /level <target> <整数> — owner 给外部身份设等级（越大越高，0=默认，负数=封禁）
  commands.use
    .command('level <target:string> <level:number>', t('levelDescription'), {
      policy: { level: 'owner', confirm: false },
    })
    .example('/level onebot:12345 5')
    .action(async (argv, target, level) => {
      if (!manager.meetsLevel(argv.session.people, 'owner'))
        return t('ownerOnlyCapability', { capability: 'command:level' });
      const spec = String(target);
      const identity = identityOfKey(spec);
      if (!identity) return t('targetFormat');
      const lv = Number(level);
      if (!Number.isInteger(lv)) return t('levelNotInteger');
      return saveUser(() => manager.setUserLevel(identity, lv), t('levelSet', { target: spec, level: lv }));
    });

  // /perm <target> [组名…] — owner 覆盖式设外部身份所属的权限组，不给组名即清空。组的定义只在权限页与配置里改
  commands.use
    .command('perm <target:string> [groups:text]', t('permDescription'), { policy: { level: 'owner', confirm: false } })
    .example('/perm onebot:12345 helpers')
    .action(async (argv, target, groups) => {
      if (!manager.meetsLevel(argv.session.people, 'owner'))
        return t('ownerOnlyCapability', { capability: 'command:perm' });
      const spec = String(target);
      const identity = identityOfKey(spec);
      if (!identity) return t('targetFormat');
      const names = [...new Set(String(groups ?? '').match(/\S+/g))];
      try {
        return await saveUser(() => manager.setUserGroups(identity, names), groupsReceipt(spec, names));
      } catch (err) {
        // 这次新加的组没定义：setUserGroups 拒收并列出已有的组，原样回给 owner
        if (isTextError(err)) return err.text;
        throw err;
      }
    });
}

/** 成员记录里的组名，没定义的标出来（删组不级联，成员记录里的组名保留） */
function memberGroups(manager: AuthorityManager, names: readonly string[]): Array<string | TextRef> {
  const defined = manager.definedGroups();
  return names.map(name => (defined.has(name) ? name : t('undefinedGroup', { name })));
}

/** 设权限组的回执：给了组名就列出来，没给即清空 */
function groupsReceipt(target: string, names: readonly string[]): TextRef {
  return names.length > 0 ? t('groupsSet', { target, groups: names }) : t('groupsCleared', { target });
}

// ===== 权限的设置页（用户等级、权限组、owner、操作门槛、禁用）=====

/** 页面用到的能力：几个服务引用 + 这次激活自己的 manager 与宿主配置 */
type PageDeps = Pick<Caps, 'webui' | 'commands' | 'tools' | 'sessionSettings' | 'contributions'> & {
  config: HostConfig;
  manager: AuthorityManager;
};

/** 表单里填的身份：两项都去掉首尾的空白（从聊天软件复制的账号常带着），带着空白的对不上任何人 */
const identityInput = ({ platform, userId }: UserIdentity): UserIdentity => ({
  platform: platform.trim(),
  userId: userId.trim(),
});

/** 表格里的身份写成「平台:用户 ID」，按第一个冒号拆回 */
function identityOf(key: string): UserIdentity {
  const identity = identityOfKey(key);
  if (!identity) throw new TextError(t('badIdentity', { key }));
  return identity;
}

/** 指令敲得出的写法：当前的前缀加指令名，各级用空格隔开 */
const typedCommand = ({ commands }: Pick<Caps, 'commands'>, name: string) =>
  `${commands.present ? commands.use.prefix : '/'}${name.split('.').join(' ')}`;

/**
 * 指令与工具此刻的登记，每条登记（指令的每一层，alias 相同的几层只有靠上的那层）一项：name 是只指它的带 hash 的写法，byName
 * 是同时管着它的不带 hash 的写法。
 * 权限页按它列操作。没有处理函数的指令节点（只有子指令的分组）不列：敲它只回帮助、不过守卫，守卫判的是各子指令自己的门槛。
 * 指令的 policy 是按露出的写法执行时的声明，aliasPolicy 是按 alias 执行时的：栈顶那一层的一行管原名与 alias 两条路，两份可能
 * 不同（原名还取压在下面的层，见 api-commands 的「同名」）；被压住的层只管 alias，两份相同。typed 是两条路的敲法
 */
function registrations({ commands, tools }: Pick<Caps, 'commands' | 'tools'>) {
  const typed = (name: string) => typedCommand({ commands }, name);
  return [
    ...(commands.present ? commands.use.getAll() : [])
      .filter(n => n.handler !== undefined)
      .map(n => ({
        type: 'command' as const,
        name: n.alias,
        byName: `command:${n.name}`,
        display: t('commandOperation', { command: typed(n.name), plugin: n.pluginName }),
        pluginName: n.pluginName,
        policy: n.policy,
        aliasPolicy: n.aliasPolicy,
        typed: [typed(n.name), typed(n.alias)] as const,
      })),
    ...(tools.present ? tools.use.getAll() : []).map(tool => ({
      type: 'tool' as const,
      name: tool.alias,
      byName: `tool:${tool.name}`,
      display: t('toolOperation', { name: tool.name, plugin: tool.pluginName, place: tool.place ?? 'none' }),
      pluginName: tool.pluginName,
      policy: tool.policy,
      touches: tool.touches,
    })),
  ];
}

/** 门槛的显示：只有 owner 的不写 Infinity */
const thresholdText = (level: Threshold) => (level === 'owner' ? t('ownerOnlyLevel') : level);

/**
 * 一份权限声明的显示：门槛与要不要确认。rows 为真（碰范围的工具）时分范围内、范围外两行写：范围内按范围内门槛（没写的按普通门槛）
 * 与声明的确认，范围外按普通门槛、一律要确认
 */
const policyText = (policy: OperationPolicy, rows: boolean) =>
  rows
    ? t('policyRows', {
        inScope: thresholdText(policy.inScope ?? policy.level),
        confirm: policy.confirm ? 'yes' : 'no',
        level: thresholdText(policy.level),
      })
    : t('policySummary', { level: thresholdText(policy.level), confirm: policy.confirm ? 'yes' : 'no' });

/** 表单里填的门槛：留空即这一项按插件的声明，否则是 owner 或整数（字段的 pattern 已校验） */
const thresholdInput = (text: string | undefined): Threshold | undefined =>
  !text ? undefined : text === 'owner' ? 'owner' : Number(text);

/**
 * 权限页放在设置里。改宿主配置的动作先改运行态（即刻生效）再等落盘：save 拒绝时从处理函数抛出，写明改动已在本次运行
 * 生效、没写进配置文件及原因。等级改动走 saveUser，回执注明没落盘的情形。每次改动后页面重取，落盘失败也一样。交回 saveUser：
 * /level、/perm 也走它
 */
function defineAuthorityPage({ webui, commands, tools, sessionSettings, contributions, config, manager }: PageDeps) {
  /**
   * 指令、工具与设置项统一成「操作」：能力键、所属插件（设置项是实例）、声明（指令与工具按各自的权限声明，设置项按字段声明的
   * 门槛，没写的只有 owner、不确认；不含 owner 的覆盖）。指令与工具见 registrations，能力键是 name 那一种写法
   */
  const operations = () =>
    [
      ...registrations({ commands, tools }),
      ...(sessionSettings.present ? sessionSettings.use.getAll() : []).map(entry => ({
        type: 'setting' as const,
        name: `${entry.plugin}/${entry.key}`,
        byName: undefined,
        display: entry.label,
        pluginName: entry.plugin,
        policy: { level: sessionFieldLevel(entry), confirm: false },
      })),
    ].map(op => ({ ...op, capability: `${op.type}:${op.name}` }));
  type Operation = ReturnType<typeof operations>[number];
  /**
   * 一项操作在页上的种类：碰范围的工具单成一种，显示分范围内、范围外两行，表单多一项范围内门槛；不碰范围的工具从不交判定，守卫只用
   * 普通门槛与确认，与别的操作一样按类型
   */
  const formOf = (op: Operation) => (op.type === 'tool' && op.touches !== undefined ? 'scopedTool' : op.type);
  /**
   * 一行的声明怎么写：shown 由插件的声明算出要写的那一份。指令按原名与 alias 两条路的声明各算一份（见 registrations），两份不同时
   * 分开写、各带敲法，其余写一份
   */
  const policyCell = (op: Operation, shown: (declared: OperationPolicy) => OperationPolicy) => {
    const byName = shown(op.policy);
    if (op.type !== 'command') return policyText(byName, formOf(op) === 'scopedTool');
    const byAlias = shown(op.aliasPolicy);
    if (byName.level === byAlias.level && byName.confirm === byAlias.confirm) return policyText(byName, false);
    const path = (command: string, policy: OperationPolicy) =>
      t('pathPolicy', { command, level: thresholdText(policy.level), confirm: policy.confirm ? 'yes' : 'no' });
    return textClauses([path(op.typed[0], byName), path(op.typed[1], byAlias)]);
  };
  /**
   * 设置项的可选项：静态选项，加动态来源（贡献点 webui:options 里同名的、全局键最前的那家，与界面取的同一份）交的；带分组的
   * 写「组名（项名）」
   */
  const choicesOf = async (field: WireSchemaField) => {
    const source =
      field.dynamicOptions === undefined || !contributions.present
        ? undefined
        : contributions.use.collect('webui:options').find(({ spec }) => spec.id === field.dynamicOptions);
    const listed = source ? await source.spec.list() : [];
    return [
      ...(field.options ?? []).map(({ value, label }) => ({ value: value as unknown, label, all: false })),
      ...listed.map(({ value, label, group, all }) => ({
        value: value as unknown,
        label: group ? t('optionInGroup', { group: group.label, option: label }) : label,
        all: all === true,
      })),
    ];
  };
  /**
   * 设置项现在怎么设：全局的生效值、各平台档与平台类型档另设的值（平台类型有显示名的写显示名），场所与会话另设过的只写处数。
   * 值按可选项的称呼写（多选逐项写，勾着代表全部的那一项时只写它，一项不勾的写明），可选项里没有的原样写，没设又没有缺省值的
   * 写字段声明的含义；严格字段（onInvalid: 'error'）认不出的值原样写，写明按最严的算
   */
  const currentOf = async (instance: string, key: string): Promise<string | TextRef> => {
    if (!sessionSettings.present) return SETTINGS_ABSENT;
    const settings = sessionSettings.use;
    const row = settings.rows({ layer: { scope: 'global' } }).find(r => r.plugin === instance && r.key === key);
    if (!row) return '';
    const choices = await choicesOf(row.field);
    const nameOf = (item: unknown) => choices.find(choice => choice.value === item)?.label ?? String(item);
    const show = (value: unknown) => {
      if (value === undefined) return row.field.session.unset ?? '';
      if (row.field.onInvalid === 'error' && 'invalid' in readFieldValue(row.field, value)) {
        return t('strictInvalid', { value: JSON.stringify(value) });
      }
      if (!Array.isArray(value)) return nameOf(value);
      const whole = choices.find(choice => choice.all && value.includes(choice.value));
      if (whole) return whole.label;
      return value.length === 0 ? t('noneTicked') : t('list', { items: value.map(nameOf) });
    };
    const types = settings.layers();
    const parts: Array<string | TextRef> = [
      t('scopeValue', { layer: layerLabel('global'), value: show(row.effective) }),
    ];
    let places = 0;
    let sessions = 0;
    for (const { key: placed, value, at } of settings.placements(instance)) {
      if (placed !== key) continue;
      if ('sessionId' in at) sessions++;
      else if (at.layer.scope === 'place') places++;
      else if (at.layer.scope === 'platform') {
        const layer = t('platformLayer', { layer: layerLabel('platform'), platform: at.layer.platform });
        parts.push(t('scopeValue', { layer, value: show(value) }));
      } else if (at.layer.scope === 'platformType') {
        const { platform, type } = at.layer;
        const named = types.find(
          ({ layer }) => layer.scope === 'platformType' && layer.platform === platform && layer.type === type,
        );
        const layer = t('platformTypeLayer', {
          layer: layerLabel('platformType'),
          platform,
          type: named?.label ?? type,
        });
        parts.push(t('scopeValue', { layer, value: show(value) }));
      }
    }
    if (places > 0) parts.push(t('scopePlaces', { count: places }));
    if (sessions > 0) parts.push(t('scopeSessions', { count: sessions }));
    return textClauses(parts);
  };
  /** 判范围的插件交来的说明，每种一行；交它的实例是全局键去掉局部 id 的那一段 */
  const scopes = () =>
    Promise.all(
      (contributions.present ? contributions.use.collect('authority:scope') : []).map(async ({ key, spec }) => ({
        key,
        label: spec.label,
        rule: spec.rule,
        current: spec.field === undefined ? '' : await currentOf(key.slice(0, -(spec.id.length + 1)), spec.field),
        where: spec.where ?? '',
      })),
    );
  const KIND_TEXT = { command: t('commandKind'), tool: t('toolKind'), setting: t('settingKind') };
  // 三项读校验过的：写回时基于它，配置里写坏的部分不会被拆开写回
  const overrides = () => manager.checked('authorityOverrides');
  const denied = () => manager.checked('deniedCapabilities');
  const owners = () => manager.checked('owners');

  // 两个可选项来源（贡献点 webui:options）：放行条目可选全部指令与工具的能力键与已登记的工具分组，设权限组可选已定义的组，
  // 另列成员记录里指向的、已删掉的组并标出来：设权限组按这一行预填，原有的组照样能保存
  contributions.use.contribute('webui:options', {
    id: 'authority-operations',
    list: () => [
      ...operations()
        .filter(op => op.type !== 'setting')
        .map(op => ({ value: op.capability, label: op.capability, description: op.display })),
      ...(tools.present ? tools.use.getGroups() : []).map(group => {
        const value = `tool-group:${group.name}`;
        return { value, label: value };
      }),
    ],
  });
  contributions.use.contribute('webui:options', {
    id: 'authority-groups',
    list: () => {
      const names = [...new Set([...manager.definedGroups().keys(), ...manager.listUsers().flatMap(u => u.groups)])];
      const labels = memberGroups(manager, names);
      return names.map((value, i) => ({ value, label: labels[i] }));
    },
  });

  /** 写宿主配置并落盘，页面重取 */
  async function saveConfig(write: () => void, message: TextRef): Promise<TextRef> {
    write();
    try {
      await config.save();
    } catch (err) {
      throw new TextError(t('configSaveFailed', { error: textOf(err) }), { cause: err });
    } finally {
      page.invalidate();
    }
    return message;
  }
  /**
   * 等级与组成员的管理入口（/level、/perm、权限页的设等级、设权限组、加用户与删除记录）的共同流程。
   * 先等进行中的等级表读取落定再改：权限页在首次读取之前就已登记，读完之前内存里查不到文件里的记录。
   * 等落盘结束再生成回执，改动没写进 users.json 时如实注明，别让 owner 以为封禁或提权已经落盘：
   * 加载失败而拒写时只在本次运行生效、重启即失；写盘失败时改动留在内存，下次保存时重写。改动之后页面重取
   */
  async function saveUser(change: () => void, message: TextRef): Promise<TextRef> {
    await manager.whenLoaded();
    change();
    manager.save();
    await manager.flushed();
    page.invalidate();
    if (manager.persistBlocked) return textClauses([message, t('persistBlocked')]);
    if (manager.lastSaveFailed) return textClauses([message, t('saveFailedRetry')]);
    return message;
  }
  async function addDenied(pattern: string): Promise<TextRef> {
    const rule = pattern.trim();
    if (!rule) throw new TextError(t('emptyCapability'));
    const current = denied();
    if (current.includes(rule)) throw new TextError(t('ruleExists', { rule }));
    return saveConfig(() => config.set('deniedCapabilities', [...current, rule]), t('ruleAdded', { rule }));
  }
  /** 改这几个能力的覆盖：values 里写了值的项代替声明，值为 undefined 的项删掉（按插件的声明）；一条覆盖删空了整条删掉 */
  async function setOverrides(capabilities: string[], values: Partial<OperationPolicy>, message: TextRef) {
    const next = overrides();
    for (const capability of capabilities) {
      const entry: Partial<OperationPolicy> = { ...next[capability] };
      for (const [key, value] of Object.entries(values) as [keyof OperationPolicy, Threshold | boolean | undefined][]) {
        if (value === undefined) delete entry[key];
        else Object.assign(entry, { [key]: value });
      }
      if (Object.keys(entry).length === 0) delete next[capability];
      else next[capability] = entry;
    }
    return saveConfig(() => config.set('authorityOverrides', next), message);
  }
  /** 写一个组的放行条目：写法不对的当场报错；别的组按校验之后的写回（definedGroups），写坏的不写回 */
  async function setGroup(name: string, entries: readonly string[], message: TextRef): Promise<TextRef> {
    const next = [...new Set(entries.map(entry => entry.trim()))];
    const bad = next.filter(entry => !isGrantEntry(entry));
    if (bad.length > 0) throw new TextError(t('badEntries', { entries: bad }));
    const groups = manager.definedGroups().set(name, next);
    return saveConfig(() => config.set('authorityGroups', Object.fromEntries(groups)), message);
  }

  const RULE_INPUT = {
    pattern: { type: 'string', label: t('capability'), required: true, description: t('patternHint') },
  } as const;
  const LEVEL_DESCRIPTION = t('levelHint');
  const THRESHOLD_FIELD = { type: 'string', pattern: '^(owner|-?[0-9]+)?$', description: t('thresholdHint') } as const;
  const THRESHOLD = { level: { ...THRESHOLD_FIELD, label: t('normalLevel') } } as const;
  const CONFIRM_FIELD = {
    type: 'select',
    label: t('confirm'),
    options: [
      { label: t('confirmYes'), value: 'yes' },
      { label: t('confirmNo'), value: 'no' },
    ],
    description: t('confirmHint'),
  } as const;
  const LEVEL_AND_CONFIRM = { ...THRESHOLD, confirm: CONFIRM_FIELD } as const;
  /** 各种操作改得了的项：碰范围的工具三项，不碰范围的工具与指令没有范围内门槛，设置项只有门槛（写入不经确认） */
  const POLICY_INPUTS = {
    scopedTool: {
      ...THRESHOLD,
      inScope: { ...THRESHOLD_FIELD, label: t('inScopeLevel'), description: t('inScopeHint') },
      confirm: CONFIRM_FIELD,
    },
    tool: LEVEL_AND_CONFIRM,
    command: LEVEL_AND_CONFIRM,
    setting: THRESHOLD,
  } as const;
  /**
   * 插件的声明 declared 叠上覆盖之后生效的：owner 的覆盖只取这一种操作改得了的项，手写在别处的不生效，也不按它显示；两种写法都有
   * 覆盖时带 hash 的压过不带的。policyOf 是 manager.policies() 交回的查找函数，取一次数只读一次覆盖
   */
  const effectiveOf = (
    op: Operation,
    declared: OperationPolicy,
    policyOf: ReturnType<AuthorityManager['policies']>,
  ): OperationPolicy => {
    const merged =
      op.byName === undefined ? policyOf(op.capability, declared) : policyOf(op.byName, declared, op.capability);
    const keys = Object.keys(POLICY_INPUTS[formOf(op)]) as Array<keyof OperationPolicy>;
    return { ...declared, ...Object.fromEntries(keys.map(key => [key, merged[key]])) };
  };
  /** 改一项操作的声明：只认这一种操作的行；留空的项（含这一种没有的项）按插件的声明，全留空即删掉这一条 */
  const setPolicy =
    (form: ReturnType<typeof formOf>) =>
    ({ rowKey, input }: { rowKey: string; input: { level?: string; inScope?: string; confirm?: string } }) => {
      const op = operations().find(entry => entry.capability === rowKey && formOf(entry) === form);
      if (!op) throw new TextError(t('noOperation', { capability: rowKey }));
      const values = {
        level: thresholdInput(input.level),
        inScope: thresholdInput(input.inScope),
        confirm: input.confirm ? input.confirm === 'yes' : undefined,
      };
      // 回执写守卫实际用的生效声明（写法同这一行，见 policyCell）：这一行留空的项按管着它的不带 hash 的覆盖，没有这条覆盖的按插件
      // 的声明
      const { byName } = op;
      const shared = byName !== undefined && Object.hasOwn(overrides(), byName);
      const reset = !shared && Object.values(values).every(value => value === undefined);
      const after = (declared: OperationPolicy): OperationPolicy => {
        const base = shared ? manager.policyOf(byName, declared) : declared;
        return {
          level: values.level ?? base.level,
          inScope: values.inScope ?? base.inScope,
          confirm: values.confirm ?? base.confirm,
        };
      };
      return setOverrides(
        [rowKey],
        values,
        reset
          ? t('operationReset', { capability: rowKey })
          : t('operationPolicySet', { capability: rowKey, policy: policyCell(op, after) }),
      );
    };
  const IDENTITY_INPUT = {
    // 表格里的身份写成「平台:用户 ID」、按第一个冒号拆回，平台带冒号就拆不回原样。两项存的是去掉首尾空白之后的值
    //（identityInput），只有空白的不收：平台为空的拆不回，那一行删不掉、改不了；用户 ID 为空的对不上任何人
    platform: {
      type: 'string',
      label: t('platform'),
      required: true,
      pattern: '^\\s*[^:\\s][^:]*$',
      description: t('platformHint'),
    },
    userId: { type: 'string', label: t('userId'), required: true, pattern: '\\S' },
  } as const;
  const GRANTS = {
    entries: {
      type: 'multiselect',
      label: t('groupGrants'),
      required: true,
      dynamicOptions: 'authority-operations',
      allowCustom: true,
      description: t('grantsHint'),
    },
  } as const;

  const page = webui.use.definePage({
    key: 'authority',
    title: t('pageTitle'),
    icon: 'shield',
    placement: 'settings',
    actions: {
      setUserLevel: {
        label: t('setLevel'),
        effect: 'write',
        row: true,
        input: {
          level: { type: 'number', label: t('level'), integer: true, required: true, description: LEVEL_DESCRIPTION },
        },
        handler: ({ rowKey, input }) =>
          saveUser(
            () => manager.setUserLevel(identityOf(rowKey), input.level),
            t('levelSet', { target: rowKey, level: input.level }),
          ),
      },
      addUser: {
        label: t('addUser'),
        effect: 'write',
        input: {
          ...IDENTITY_INPUT,
          level: { type: 'number', label: t('level'), integer: true, required: true, description: LEVEL_DESCRIPTION },
        },
        handler({ input }) {
          const user = identityInput(input);
          return saveUser(
            () => manager.setUserLevel(user, input.level),
            t('levelSet', { target: `${user.platform}:${user.userId}`, level: input.level }),
          );
        },
      },
      setUserGroups: {
        label: t('setUserGroups'),
        effect: 'write',
        row: true,
        input: {
          groups: {
            type: 'multiselect',
            label: t('userGroups'),
            dynamicOptions: 'authority-groups',
            description: t('userGroupsHint'),
          },
        },
        handler({ rowKey, input }) {
          const target = identityOf(rowKey);
          const groups = input.groups ?? [];
          return saveUser(() => manager.setUserGroups(target, groups), groupsReceipt(rowKey, groups));
        },
      },
      deleteUser: {
        label: t('deleteUser'),
        effect: 'destructive',
        confirm: t('deleteUserConfirm'),
        row: true,
        handler({ rowKey }) {
          const { platform, userId } = identityOf(rowKey);
          return saveUser(() => manager.removeUser(platform, userId), t('userDeleted', { who: rowKey }));
        },
      },
      createGroup: {
        label: t('createGroup'),
        effect: 'write',
        input: {
          name: { type: 'string', label: t('groupName'), required: true, description: t('groupNameHint') },
          ...GRANTS,
        },
        handler({ input }) {
          const name = input.name.trim();
          if (!isGroupName(name)) {
            throw new TextError(t(isUnsafeConfigKey(name) ? 'reservedGroupName' : 'badGroupName', { name }));
          }
          if (manager.definedGroups().has(name)) throw new TextError(t('groupExists', { name }));
          return setGroup(name, input.entries, t('groupCreated', { name }));
        },
      },
      editGroup: {
        label: t('editGroup'),
        effect: 'write',
        row: true,
        input: GRANTS,
        handler({ rowKey, input }) {
          if (!manager.definedGroups().has(rowKey)) throw new TextError(t('noSuchGroup', { name: rowKey }));
          return setGroup(rowKey, input.entries, t('groupEdited', { name: rowKey }));
        },
      },
      deleteGroup: {
        label: t('deleteGroup'),
        effect: 'destructive',
        confirm: t('deleteGroupConfirm'),
        row: true,
        handler({ rowKey }) {
          const groups = manager.definedGroups();
          if (!groups.delete(rowKey)) throw new TextError(t('noSuchGroup', { name: rowKey }));
          // 不级联：成员记录里的组名保留，没定义的组不放行；之后建同名组即恢复。别的组同 setGroup 按校验之后的写回
          return saveConfig(
            () => config.set('authorityGroups', Object.fromEntries(groups)),
            t('groupDeleted', { name: rowKey }),
          );
        },
      },
      addOwner: {
        label: t('addOwner'),
        effect: 'write',
        input: IDENTITY_INPUT,
        handler({ input }) {
          const owner = identityInput(input);
          const who = `${owner.platform}:${owner.userId}`;
          if (owners().some(o => sameIdentity(o, owner))) throw new TextError(t('alreadyOwner', { who }));
          return saveConfig(() => config.set('owners', [...owners(), owner]), t('ownerAdded', { who }));
        },
      },
      removeOwner: {
        label: t('remove'),
        effect: 'destructive',
        confirm: t('removeOwnerConfirm'),
        row: true,
        handler({ rowKey }) {
          const owner = identityOf(rowKey);
          if (!owners().some(o => sameIdentity(o, owner))) throw new TextError(t('notOwner', { who: rowKey }));
          return saveConfig(
            () =>
              config.set(
                'owners',
                owners().filter(o => !sameIdentity(o, owner)),
              ),
            t('ownerRemoved', { who: rowKey }),
          );
        },
      },
      setGroupLevel: {
        label: t('setGroupLevel'),
        effect: 'write',
        row: true,
        input: THRESHOLD,
        handler({ rowKey, input }) {
          const group = operations().filter(op => op.pluginName === rowKey);
          if (group.length === 0) throw new TextError(t('noOperations', { plugin: rowKey }));
          const counts = { plugin: rowKey, count: group.length };
          const level = thresholdInput(input.level);
          // 门槛另有不带 hash 的覆盖管着的几项：留空之后按那条覆盖，不是插件的声明
          const set = overrides();
          const held = group.filter(({ byName }) => byName !== undefined && set[byName]?.level !== undefined).length;
          return setOverrides(
            group.map(op => op.capability),
            { level },
            level !== undefined
              ? t('groupLevelSet', { ...counts, level: thresholdText(level) })
              : held > 0
                ? t('groupLevelHeld', { ...counts, held })
                : t('groupLevelReset', counts),
          );
        },
      },
      setToolPolicy: {
        label: t('setOperationPolicy'),
        effect: 'write',
        row: true,
        input: POLICY_INPUTS.tool,
        handler: setPolicy('tool'),
      },
      setScopedToolPolicy: {
        label: t('setOperationPolicy'),
        effect: 'write',
        row: true,
        input: POLICY_INPUTS.scopedTool,
        handler: setPolicy('scopedTool'),
      },
      setCommandPolicy: {
        label: t('setOperationPolicy'),
        effect: 'write',
        row: true,
        input: POLICY_INPUTS.command,
        handler: setPolicy('command'),
      },
      setSettingLevel: {
        label: t('setSettingLevel'),
        effect: 'write',
        row: true,
        input: POLICY_INPUTS.setting,
        handler: setPolicy('setting'),
      },
      denyCapability: {
        label: t('deny'),
        effect: 'write',
        input: RULE_INPUT,
        handler: ({ input }) => addDenied(input.pattern),
      },
      removeRule: {
        label: t('remove'),
        effect: 'write',
        row: true,
        handler({ rowKey }) {
          const current = denied();
          if (!current.includes(rowKey)) throw new TextError(t('noRule', { key: rowKey }));
          return saveConfig(
            () =>
              config.set(
                'deniedCapabilities',
                current.filter(rule => rule !== rowKey),
              ),
            t('ruleRemoved', { rule: rowKey }),
          );
        },
      },
    },
    content: {
      tabs: [
        {
          key: 'users',
          title: t('usersTab'),
          content: [
            {
              type: 'table',
              id: 'users',
              rowKey: 'identity',
              description: t('usersDescription', { level: DEFAULT_AUTHORITY }),
              empty: t('usersEmpty', { level: DEFAULT_AUTHORITY }),
              columns: [
                { key: 'identity', label: t('identity'), primary: true },
                { key: 'level', label: t('level'), primary: true },
                { key: 'memberOf', label: t('userGroups') },
                { key: 'note', label: t('note') },
              ],
              rowActions: [{ action: 'setUserLevel' }, { action: 'setUserGroups' }, { action: 'deleteUser' }],
              data: () =>
                manager
                  .listUsers()
                  .filter(u => !u.isOwner)
                  .map(u => ({
                    identity: `${u.platform}:${u.userId}`,
                    level: u.level,
                    memberOf: u.groups.length > 0 ? t('list', { items: memberGroups(manager, u.groups) }) : '',
                    // 不显示，与「设权限组」的输入项同名，表单按它预填
                    groups: u.groups,
                    note: u.note ?? '',
                  })),
            },
            { type: 'actions', actions: ['addUser'] },
          ],
        },
        {
          key: 'permissionGroups',
          title: t('groupsTab'),
          content: [
            {
              type: 'table',
              id: 'permissionGroups',
              rowKey: 'name',
              description: t('groupsTable'),
              empty: t('groupsEmpty'),
              columns: [
                { key: 'name', label: t('groupName'), primary: true },
                { key: 'entries', label: t('groupGrants'), kind: 'code', primary: true },
                { key: 'members', label: t('groupMembers') },
              ],
              rowActions: [{ action: 'editGroup' }, { action: 'deleteGroup' }],
              data() {
                const users = manager.listUsers();
                return [...manager.definedGroups()].map(([name, entries]) => ({
                  name,
                  // 与「改条目」的输入项同名，表单按它预填
                  entries,
                  members: users.filter(u => u.groups.includes(name)).length,
                }));
              },
            },
            { type: 'actions', actions: ['createGroup'] },
          ],
        },
        {
          key: 'owners',
          title: 'Owner',
          content: [
            {
              type: 'table',
              id: 'owners',
              rowKey: 'identity',
              description: t('ownersDescription'),
              empty: t('ownersEmpty'),
              columns: [{ key: 'identity', label: t('identity'), primary: true }],
              rowActions: [{ action: 'removeOwner' }],
              data: () => owners().map(o => ({ identity: `${o.platform}:${o.userId}` })),
            },
            { type: 'actions', actions: ['addOwner'] },
          ],
        },
        {
          key: 'operations',
          title: t('operationsTab'),
          content: [
            {
              type: 'table',
              id: 'scopes',
              rowKey: 'key',
              label: t('scopesLabel'),
              description: t('scopesDescription'),
              empty: t('scopesEmpty'),
              columns: [
                { key: 'label', label: t('scope'), primary: true },
                { key: 'rule', label: t('scopeRule'), kind: 'long-text', primary: true },
                { key: 'current', label: t('scopeCurrent') },
                { key: 'where', label: t('scopeWhere') },
              ],
              data: () => scopes(),
            },
            {
              type: 'table',
              id: 'groups',
              rowKey: 'plugin',
              description: t('operationsDescription'),
              empty: t('operationsEmpty'),
              columns: [
                { key: 'plugin', label: t('plugin'), primary: true },
                { key: 'count', label: t('operationCount'), primary: true },
                { key: 'overridden', label: t('overridden') },
              ],
              rowActions: [{ action: 'setGroupLevel' }],
              data() {
                const set = overrides();
                const groups = new Map<string, { count: number; overridden: number }>();
                for (const op of operations()) {
                  const group = groups.get(op.pluginName) ?? { count: 0, overridden: 0 };
                  group.count++;
                  if (Object.hasOwn(set, op.capability)) group.overridden++;
                  groups.set(op.pluginName, group);
                }
                return [...groups]
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([plugin, group]) => ({ plugin, ...group }));
              },
              detail: [
                {
                  type: 'table',
                  id: 'operations',
                  rowKey: 'capability',
                  columns: [
                    { key: 'display', label: t('operation'), primary: true },
                    { key: 'kind', label: t('kind') },
                    { key: 'touches', label: t('touches') },
                    { key: 'declared', label: t('declared') },
                    { key: 'effective', label: t('effective'), primary: true },
                  ],
                  rowActions: [
                    { action: 'setToolPolicy', visibleWhen: 'tool' },
                    { action: 'setScopedToolPolicy', visibleWhen: 'scopedTool' },
                    { action: 'setCommandPolicy', visibleWhen: 'command' },
                    { action: 'setSettingLevel', visibleWhen: 'setting' },
                  ],
                  data({ rowKey }) {
                    const set = overrides();
                    const policyOf = manager.policies();
                    // 工具碰的范围按登记的称呼写，没登记的写原样
                    const labels = new Map(
                      (contributions.present ? contributions.use.collect('authority:scope') : []).map(({ spec }) => [
                        spec.id,
                        spec.label,
                      ]),
                    );
                    return operations()
                      .filter(op => op.pluginName === rowKey)
                      .map(op => {
                        const entry = set[op.capability];
                        const form = formOf(op);
                        const effective = policyCell(op, declared => effectiveOf(op, declared, policyOf));
                        return {
                          capability: op.capability,
                          display: op.display,
                          kind: KIND_TEXT[op.type],
                          touches:
                            op.type === 'tool' && op.touches
                              ? t('list', { items: op.touches.map(id => labels.get(id) ?? id) })
                              : '',
                          declared: policyCell(op, declared => declared),
                          // 不带 hash 的覆盖也管着这一条时写明：改这一行改不动它
                          effective:
                            op.byName !== undefined && Object.hasOwn(set, op.byName)
                              ? textClauses([effective, t('sharedOverride', { capability: op.byName })])
                              : effective,
                          tool: form === 'tool',
                          scopedTool: form === 'scopedTool',
                          command: form === 'command',
                          setting: form === 'setting',
                          // 表单按它们预填：只有改过的项才有
                          level: entry?.level === undefined ? undefined : String(entry.level),
                          inScope: entry?.inScope === undefined ? undefined : String(entry.inScope),
                          confirm: entry?.confirm === undefined ? undefined : entry.confirm ? 'yes' : 'no',
                        };
                      });
                  },
                },
              ],
            },
          ],
        },
        {
          key: 'rules',
          title: t('rulesTab'),
          content: [
            {
              type: 'table',
              id: 'rules',
              rowKey: 'rule',
              description: t('rulesDescription'),
              empty: t('rulesEmpty'),
              columns: [{ key: 'rule', label: t('capability'), kind: 'code', primary: true }],
              rowActions: [{ action: 'removeRule' }],
              data: () => denied().map(rule => ({ rule })),
            },
            { type: 'actions', actions: ['denyCapability'] },
          ],
        },
      ],
    },
  });
  return saveUser;
}
