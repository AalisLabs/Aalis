// ============================================================
// @aalis/plugin-network — 网络服务的实现
// ============================================================

import { contributions } from '@aalis/api-contributions';
import { network } from '@aalis/api-network';
import { withoutProxyVariables } from '@aalis/api-process';
import type {} from '@aalis/api-webui'; // 贡献点 webui:options 的键类型经 declaration merging 并入，删掉会丢类型
import { config, definePlugin, lifecycle, logger, optional, pluginsService, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, isSecretRef, parseConfig, readFieldValue } from '@aalis/schema-config';
import type { TextRef } from '@aalis/schema-i18n';
import { cidrLists, hostKey, parseCidr } from '@aalis/util-node-net-address';
import { Egresses, type ProxySpec } from './egress.js';
import { Inbound, isHostName } from './inbound.js';
import { PublicProxies } from './public-proxy.js';
import { t } from './texts.js';
import { type PolicyState, Untrusted } from './untrusted.js';

/** 代理地址写对了：http://主机:端口，没有账号、密码、路径、查询与片段 */
function proxyUrl(text: string): URL | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  const plain =
    url.protocol === 'http:' &&
    url.hostname !== '' &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '';
  return plain ? url : undefined;
}

/** 列表字段的校验：第一个不合格的项写进原因 */
const everyEntry = (accepts: (entry: string) => boolean, reason: (entry: string) => TextRef) => (value: unknown) => {
  const bad = (value as string[]).find(entry => !accepts(entry));
  return bad === undefined ? undefined : reason(bad);
};

/** 出口策略三个列表的校验：声明的 schema 用它们让界面当场标出写错的项，apply 用它们认出写错的策略 */
const POLICY_LISTS = {
  denyCidrs: everyEntry(
    entry => parseCidr(entry) !== null,
    entry => t('badCidr', { entry }),
  ),
  allowedPorts: everyEntry(
    entry => /^\d+$/.test(entry) && Number(entry) >= 1 && Number(entry) <= 65535,
    entry => t('badPort', { entry }),
  ),
  trustedHosts: everyEntry(
    entry => hostKey(entry) !== undefined,
    entry => t('badTrustedHost', { entry }),
  ),
};

const configSchema = defineConfig({
  egresses: {
    type: 'array',
    label: t('egressesLabel'),
    description: t('egressesDescription'),
    default: [],
    items: {
      name: {
        type: 'string',
        label: t('egressNameLabel'),
        description: t('egressNameDescription'),
        required: true,
        pattern: '^(?!direct$)[A-Za-z0-9][A-Za-z0-9_-]{0,31}$',
      },
      url: {
        type: 'string',
        label: t('egressUrlLabel'),
        description: t('egressUrlDescription'),
        required: true,
        validate: value => (proxyUrl(value as string) ? undefined : t('badEgressUrl')),
      },
      username: {
        type: 'string',
        label: t('egressUsernameLabel'),
        description: t('egressUsernameDescription'),
        default: '',
        secret: false,
      },
      password: {
        type: 'string',
        label: t('egressPasswordLabel'),
        description: t('egressPasswordDescription'),
        default: '',
        onInvalid: 'error',
        secret: true,
      },
    },
  },
  defaultEgress: {
    type: 'select',
    label: t('defaultEgressLabel'),
    description: t('defaultEgressDescription'),
    default: 'direct',
    dynamicOptions: 'network-egresses',
    allowCustom: true,
  },
  instanceEgress: {
    type: 'array',
    label: t('instanceEgressLabel'),
    description: t('instanceEgressDescription'),
    default: [],
    items: {
      instance: {
        type: 'select',
        label: t('instanceLabel'),
        description: t('instanceDescription'),
        required: true,
        dynamicOptions: 'network-instances',
        allowCustom: true,
      },
      egress: {
        type: 'select',
        label: t('instanceEgressValueLabel'),
        description: t('instanceEgressValueDescription'),
        required: true,
        dynamicOptions: 'network-egresses',
        allowCustom: true,
      },
    },
  },
  policy: {
    label: t('policyLabel'),
    description: t('policyDescription'),
    fields: {
      blockPrivate: {
        type: 'boolean',
        label: t('blockPrivateLabel'),
        description: t('blockPrivateDescription'),
        default: true,
      },
      denyCidrs: {
        type: 'list',
        label: t('denyCidrsLabel'),
        description: t('denyCidrsDescription'),
        default: [],
        validate: POLICY_LISTS.denyCidrs,
      },
      allowedPorts: {
        type: 'list',
        label: t('allowedPortsLabel'),
        description: t('allowedPortsDescription'),
        default: [],
        validate: POLICY_LISTS.allowedPorts,
      },
      trustedHosts: {
        type: 'list',
        label: t('trustedHostsLabel'),
        description: t('trustedHostsDescription'),
        default: [],
        validate: POLICY_LISTS.trustedHosts,
      },
    },
  },
  inbound: {
    label: t('inboundLabel'),
    description: t('inboundDescription'),
    fields: {
      allowedHosts: {
        type: 'multiselect',
        label: t('allowedHostsLabel'),
        description: t('allowedHostsDescription'),
        default: [],
        allowCustom: true,
        validate: everyEntry(isHostName, entry => t('badAllowedHost', { entry })),
      },
      listenBeyondLoopback: {
        type: 'boolean',
        label: t('listenBeyondLoopbackLabel'),
        description: t('listenBeyondLoopbackDescription'),
        default: false,
      },
    },
  },
});

/**
 * apply 读配置用的 schema，两处原样交出写的值、由 apply 判：
 * - 出口策略的三个列表不带 validate。带着时写错的列表会回落成空表，空的网段表与端口表比写的更宽；写错的由 policyOf 按
 *   POLICY_LISTS 认出，整份策略记成有误
 * - 出口的密码标成 schema-config 不认得的类型，它不判也不换；另去掉密钥与拒绝两个标记。标着时，引用的键不在密钥存储里、出口列表写得
 *   不是列表，parseConfig 都拒绝整份配置，网络服务起不来
 */
const readSchema = defineConfig({
  ...configSchema,
  egresses: {
    ...configSchema.egresses,
    items: {
      ...configSchema.egresses.items,
      password: {
        ...configSchema.egresses.items.password,
        type: 'as-written' as 'textarea',
        secret: false,
        onInvalid: undefined,
      },
    },
  },
  policy: {
    ...configSchema.policy,
    fields: {
      ...configSchema.policy.fields,
      denyCidrs: { ...configSchema.policy.fields.denyCidrs, validate: undefined },
      allowedPorts: { ...configSchema.policy.fields.allowedPorts, validate: undefined },
      trustedHosts: { ...configSchema.policy.fields.trustedHosts, validate: undefined },
    },
  },
});

/** 写的出口策略：三个列表里有一项写错就整份记成有误，取不可信目标一律抛那句报错 */
function policyOf(written: ConfigOf<typeof readSchema>['policy']): PolicyState {
  for (const [key, check] of Object.entries(POLICY_LISTS)) {
    const reason = check(written[key as keyof typeof POLICY_LISTS]);
    if (reason) return { invalid: t('policyInvalid', { path: `policy.${key}`, reason }) };
  }
  return {
    blockPrivate: written.blockPrivate,
    denyCidrs: cidrLists(written.denyCidrs.map(entry => parseCidr(entry)!)),
    allowedPorts: written.allowedPorts.length > 0 ? new Set(written.allowedPorts.map(Number)) : null,
    trustedHosts: new Set(written.trustedHosts.map(entry => hostKey(entry)!)),
  };
}

export default definePlugin({
  name: '@aalis/plugin-network',
  displayName: t('displayName'),
  subsystem: 'system',
  configSchema,
  uses: {
    config,
    lifecycle,
    logger,
    provide,
    contributions: optional(contributions),
    plugins: optional(pluginsService),
  },
  apply({ config, lifecycle, logger, provide, contributions, plugins }) {
    const cfg = parseConfig(readSchema, config.use, logger.use);
    // 写错的条目已由 parseConfig 丢掉；重名与重复指定的只用第一条
    const proxies = new Map<string, ProxySpec>();
    for (const { name, url, username, password: written } of cfg.egresses) {
      const password = isSecretRef(written)
        ? { invalid: t('egressPasswordMissing', { key: written.$secret }) }
        : readFieldValue(configSchema.egresses.items.password, written);
      if ('invalid' in password) {
        logger.use.error(t('badEgressPassword', { name, reason: password.invalid }).source);
      } else if (proxies.has(name)) logger.use.error(t('duplicateEgress', { name }).source);
      else proxies.set(name, { address: proxyUrl(url)!, username, password: password.value as string });
    }
    const assigned = new Map<string, string>();
    for (const { instance, egress } of cfg.instanceEgress) {
      if (assigned.has(instance)) logger.use.error(t('duplicateInstance', { instance }).source);
      else assigned.set(instance, egress);
    }
    const egresses = new Egresses(proxies, assigned, cfg.defaultEgress);
    if (!egresses.defines(cfg.defaultEgress)) {
      logger.use.error(t('unknownDefaultEgress', { egress: cfg.defaultEgress }).source);
    }
    for (const [instance, egress] of assigned) {
      if (!egresses.defines(egress)) logger.use.error(t('unknownEgress', { instance, egress }).source);
    }

    const policy = policyOf(cfg.policy);
    if ('invalid' in policy) logger.use.error(policy.invalid.source);
    const untrusted = new Untrusted(policy, egresses);
    const publicProxies = new PublicProxies(egresses, untrusted, logger.use);
    const inbound = new Inbound(cfg.inbound.allowedHosts, cfg.inbound.listenBeyondLoopback);
    lifecycle.use.onDispose(async () => {
      await Promise.all([egresses.close(), untrusted.close(), publicProxies.close()]);
    });

    const kept = withoutProxyVariables(process.env);
    const ignored = Object.keys(process.env).filter(name => !Object.hasOwn(kept, name));
    if (ignored.length > 0) logger.use.info(t('envProxyIgnored', { names: ignored }).source);
    logger.use.info(
      t('egressSummary', {
        default: egresses.describe(cfg.defaultEgress),
        count: assigned.size,
        assignments: [...assigned].map(([instance, egress]) => `${instance} → ${egresses.describe(egress)}`),
      }).source,
    );

    provide.use(
      network,
      {
        fetchFixed: (caller, url, init) => egresses.fetchFixed(caller, url, init),
        fetchUntrusted: (caller, url, init) => untrusted.fetchUntrusted(caller, url, init),
        agentFor: (caller, url) => egresses.agentFor(caller, url),
        routeFor: (caller, host) => egresses.routeFor(caller, host),
        childEnv: (caller, base) => egresses.childEnv(caller, base),
        publicProxy: caller => publicProxies.address(caller),
        serve: (_caller, options, handlers) => inbound.serve(options, handlers),
      },
      { exclusive: true },
    );
    contributions.use.contribute('webui:options', {
      id: 'network-egresses',
      list: () => ['direct', ...proxies.keys()].map(name => ({ value: name, label: name })),
    });
    contributions.use.contribute('webui:options', {
      id: 'network-instances',
      list: () => plugins.use.getStatus().map(({ instanceId }) => ({ value: instanceId, label: instanceId })),
    });
  },
});
