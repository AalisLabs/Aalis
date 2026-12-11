// ============================================================
// attention.ts — 插件未启动的原因与「需要处理」
//
// 插件未启动的原因（缺、在等、待配置）与配置里不合法的值在这里算一份，插件列表与「需要处理」共用：缺与在等按 api-doctor 的
// 共享判据沿依赖链追到根，与诊断同一说法；追根时各插件提供的服务取此刻的登记，并上包清单声明的（没在跑
// 的提供者只有这样认得出）。没停用的按配置 schema 校验它的配置：失败的列出必填却没填的项，不论状态都列出不合法的值。
//
// 「需要处理」：推出未结的审批、插件故障（失败、缺服务与配置里有不合法的值；只在等别的插件启动的不算）与插件的提示汇总成
// 一个列表，每项计 1，经 GET /api/attention 给出。变了就经 /admin 推 attention.changed：审批推出或结算是变化，提示的登记与撤回
// 由页面登记表推（pages.ts）；插件状态每次通知可能变了（plugins.watch）、配置文档改了（host-config 的 watch）之后比一次故障
// （连同链与根），变了才推（通知很频繁，多数与故障无关）。
// ============================================================

import type { Approval } from '@aalis/api-approval';
import { failureText, type ServicesBySeat, unmetDependencies } from '@aalis/api-doctor';
import type { HostConfig } from '@aalis/api-host-config';
import type { PluginSourceService } from '@aalis/api-plugin-source';
import { type SessionManagerService, sessionLabel } from '@aalis/api-session-manager';
import type { AttentionItem, Notice, PluginBlockers, WebuiAdminEvent } from '@aalis/api-webui';
import {
  config,
  type PluginManagerService,
  type PluginStatusEntry,
  type ServiceSelection,
  type Services,
} from '@aalis/core';
import { validateConfig } from '@aalis/schema-config';
import { issueViews } from './route.js';

/** 宿主的插件来源（可选服务：打包宿主不提供） */
type PluginSource = Pick<ServiceSelection<Pick<PluginSourceService, 'declaredProvides'>>, 'present' | 'use'>;

/**
 * 名为 name 的插件包在包清单里声明要提供的服务。读不到包清单时为 undefined：宿主没有插件来源，或插件来源没有登记着这个包的
 * 实例（宿主绕过插件来源直接登记的）
 */
export function declaredProvides(source: PluginSource, name: string): string[] | undefined {
  return source.present ? source.use.declaredProvides(name) : undefined;
}

/** 实例在运行态生效的配置：按实例 id 问 config 服务的提供者；宿主不提供配置文档时拿它当配置读 */
export const runtimeConfigOf =
  (services: Pick<Services, 'get'>) =>
  (instanceId: string): Record<string, unknown> =>
    services.get(config)?.(instanceId) ?? {};

/**
 * 算插件未启动的原因要读的：插件状态与定义、按登记方聚起来的服务登记（api-doctor 的 servicesBySeat）、插件来源（读包清单）、
 * 配置文档（宿主不提供时读各实例在运行态生效的配置）
 */
interface BlockerSources {
  plugins: Pick<PluginManagerService, 'getStatus' | 'getPlugin'>;
  bySeat: ServicesBySeat;
  source: PluginSource;
  doc?: Pick<HostConfig, 'getPluginConfig'>;
  runtimeConfig(instanceId: string): Record<string, unknown>;
}

/** 插件状态快照，每个实例带上未启动的原因与配置里不合法的值 */
export function blockedStatus({
  plugins,
  bySeat,
  source,
  doc,
  runtimeConfig,
}: BlockerSources): Array<PluginStatusEntry & PluginBlockers> {
  const status = plugins.getStatus();
  const unmet = unmetDependencies(status, bySeat, name => declaredProvides(source, name));
  /** 配置按 schema 校验出的问题：`''` 算没填，密钥引用算填了、算合法 */
  const issuesOf = (instanceId: string) => {
    const config = doc ? doc.getPluginConfig(instanceId) : runtimeConfig(instanceId);
    return validateConfig(plugins.getPlugin(instanceId)?.definition.configSchema, config);
  };
  return status.map(entry => {
    const issues = entry.state === 'disabled' ? [] : issuesOf(entry.instanceId);
    return {
      ...entry,
      ...(unmet.get(entry.instanceId) ?? { lacking: [], waiting: [] }),
      unconfigured:
        entry.state === 'error' ? issues.filter(issue => issue.kind === 'missing').map(issue => issue.path) : [],
      invalid: issueViews(issues.filter(issue => issue.kind === 'invalid')),
    };
  });
}

interface AttentionDeps {
  /** 推出未结的审批；审批服务不在时没有 */
  approvals(): readonly Approval[];
  /** 会话管理：审批所在会话的标题（没有标题时是会话的显示名称） */
  sessions: Pick<ServiceSelection<Pick<SessionManagerService, 'getSession'>>, 'present' | 'use'>;
  /** 插件状态与未启动的原因；插件管理服务不在时为空 */
  plugins(): ReadonlyArray<PluginStatusEntry & PluginBlockers>;
  /** 登记着的提示，带所属实例 */
  notices(): ReadonlyArray<Notice & { instance: string }>;
  send(event: WebuiAdminEvent): void;
}

export function createAttention(deps: AttentionDeps) {
  const faults = (): AttentionItem[] =>
    deps.plugins().flatMap(({ instanceId, state, failure, lacking, waiting, unconfigured, invalid }) =>
      state === 'error' || (state === 'pending' && lacking.length > 0) || invalid.length > 0
        ? [
            {
              kind: 'plugin' as const,
              instance: instanceId,
              state,
              ...(failure !== undefined && { error: failureText({ failure }) }),
              lacking,
              waiting,
              unconfigured,
              invalid,
            },
          ]
        : [],
    );

  const titleOf = (sessionId: string) => {
    const info = deps.sessions.present ? deps.sessions.use.getSession(sessionId) : undefined;
    return info && (info.title || sessionLabel(info));
  };

  let reported = JSON.stringify(faults());
  const changed = () => deps.send({ type: 'attention.changed' });

  return {
    /** 审批在前，其后是插件故障与提示，各按先后 */
    items: (): AttentionItem[] => [
      ...deps.approvals().map(({ id, sessionId, tool }) => {
        const session = titleOf(sessionId);
        return { kind: 'approval' as const, id, sessionId, ...(session !== undefined && { session }), tool };
      }),
      ...faults(),
      ...deps.notices().map(notice => ({ kind: 'notice' as const, ...notice })),
    ],
    /** 审批推出或结算了 */
    changed,
    /** 插件状态可能变了（plugins.watch 通知）或配置文档改了：故障（连同链与根）变了才推 */
    pluginsChanged(): void {
      const now = JSON.stringify(faults());
      if (now === reported) return;
      reported = now;
      changed();
    },
  };
}
