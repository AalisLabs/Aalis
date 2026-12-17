import { isDeepStrictEqual } from 'node:util';
import type { CommandService } from '@aalis/api-commands';
import { describeUnmet, failureText, servicesBySeat, unmetDependencies } from '@aalis/api-doctor';
import type { ToolService } from '@aalis/api-tools';
import type { ErrorResponse, PluginListItem } from '@aalis/api-webui';
import {
  type ApplyPluginConfigResult,
  type HostConfig,
  type HostRestart,
  isConfigSaveRefused,
  type Logger,
  liveSeats,
  type PluginManagerService,
  type PluginSourceService,
  type PluginState,
  type PluginStatusEntry,
  type ServiceSelection,
  type Services,
  saveFailureText,
} from '@aalis/core';
import {
  CORE_CONFIG_SCHEMA,
  CORE_RESTART_KEYS,
  defaultsFrom,
  isSecretRef,
  mapSecretFields,
  parseInstanceId,
  type SchemaIssue,
  validateConfig,
} from '@aalis/schema-config';
import { asText, type TextRef, textClauses, textOf } from '@aalis/schema-i18n';
import type express from 'express';
import { blockedStatus, declaredProvides, runtimeConfigOf } from '../attention.js';
import { isRecord } from '../is-record.js';
import { renderWith, skipSchemaDefaults } from '../localize.js';
import { issueViews, route } from '../route.js';
import { t } from '../texts.js';

/** 没过校验的各项写成一句：逐项写路径与原因，以分号相连 */
const issuesText = (issues: readonly SchemaIssue[]) =>
  textClauses(issues.map(issue => t('issue', { path: issue.path, reason: issue.text })));

const invalidConfig = (issues: SchemaIssue[]) => ({
  error: t('configInvalid', { issues: issuesText(issues) }),
  issues: issueViews(issues),
});

/** 回执的主句后接一句插件没落在预期状态的说明（以分号相连），没有时只是主句 */
const withAside = (text: TextRef, aside: TextRef | undefined) => (aside ? textClauses([text, aside]) : text);

/** 裁掉的未声明字段的两句括注，没有的为空 */
function fieldNotes(ignored: readonly string[], removed: readonly string[] = []) {
  return {
    ignored: ignored.length > 0 ? t('ignoredNote', { fields: ignored.join(', ') }) : '',
    removed: removed.length > 0 ? t('removedNote', { fields: removed.join(', ') }) : '',
  };
}

/**
 * 管理动作改完运行态之后落盘；失败时回 `applied: true` 并返回 false：改动已在运行态生效、只是没写进文件，
 * 调用方别当成「没改成」去重试。宿主拒写（配置文件有尚未生效的外部修改）回 409，之后以文件为准核对；
 * 其它失败（权限、磁盘写满等）回 500，文件没变也不会触发重载，改动留在文档里，下一次成功保存时一并写入。
 * `reconcile` 是落盘被拒后运行态怎样与文件对齐：插件配置、新建的实例与服务偏好随配置文件热重载（reload，文件里没有配置段的
 * 后缀实例会被卸载）；启停只在重启时按文件登记（restart）。被拒的可能是配置文件，也可能是密钥文件，拒写原因里点了名，
 * 这里不指具体哪个文件。
 * `outcome` 是动作之后插件没有落在预期状态的说明（如激活失败转 error、保持禁用）：落盘也失败时放在回执开头，
 * 两件事一并说明。
 */
export async function saveAfterApply(
  doc: Pick<HostConfig, 'save'>,
  res: express.Response<ErrorResponse>,
  reconcile: 'reload' | 'restart',
  outcome?: TextRef,
): Promise<boolean> {
  try {
    await doc.save();
    return true;
  } catch (err) {
    reportSaveFailure(res, err, reconcile, outcome);
    return false;
  }
}

/** 落盘失败的回执，口径见 {@link saveAfterApply}；applyPluginConfig 带回的 saveError 同样用它 */
export function reportSaveFailure(
  res: express.Response<ErrorResponse>,
  err: unknown,
  reconcile: 'reload' | 'restart',
  outcome?: TextRef,
): void {
  const error = saveFailureText(err, reconcile);
  res
    .status(isConfigSaveRefused(err) ? 409 : 500)
    .json({ error: outcome ? textClauses([outcome, error]) : error, applied: true });
}

/**
 * 从配置文档删掉一个实例的段与停用标记（同名插件再登记时不以停用态登记）并落盘，交回写没写进文件。没写进时撤回文档里的改动，
 * 免得下一次任意保存把这次没删成的删除写进文件；restorable 在失败时说不撤回的两样都不撤回，等保存期间段又被写进来的只留着段
 * （见下）。宿主拒写回 409、别的写入失败回 500，原因按 notSaved 写
 */
async function removeSection(
  doc: HostConfig,
  res: express.Response<ErrorResponse>,
  instanceId: string,
  notSaved: (error: string | TextRef) => TextRef,
  restorable: () => boolean = () => true,
): Promise<boolean> {
  const previous = doc.getPluginConfig(instanceId);
  const wasDisabled = doc.isPluginDisabled(instanceId);
  doc.removePluginConfig(instanceId);
  doc.setPluginEnabled(instanceId, true);
  try {
    await doc.save();
    return true;
  } catch (err) {
    if (restorable()) {
      // 段又在了：等保存期间配置文档的别的持有者写进了这个实例（setPluginConfig 不挡等着卸载的实例），那是更新的改动，
      // 不拿删之前的盖掉
      if (!hasSection(doc, instanceId)) doc.setPluginConfig(instanceId, previous);
      // 停用标记不跟段一起判：写段不碰它，段被写回时它仍是这次删除拿掉的那个值，实例也没卸载、还是删之前的启停，
      // 照删之前的放回，下一次保存才不会把它的启停写错
      doc.setPluginEnabled(instanceId, !wasDisabled);
    }
    res.status(isConfigSaveRefused(err) ? 409 : 500).json({ error: notSaved(textOf(err)) });
    return false;
  }
}

/** 文档里每个密钥键被引用的处数：表单据此提示「替换会同时改到另外 N 处」 */
function countSecretRefs(value: unknown, into: Record<string, number> = {}): Record<string, number> {
  if (isSecretRef(value)) into[value.$secret] = (into[value.$secret] ?? 0) + 1;
  else if (Array.isArray(value)) for (const item of value) countSecretRefs(item, into);
  else if (value !== null && typeof value === 'object') for (const v of Object.values(value)) countSecretRefs(v, into);
  return into;
}

/**
 * 配置文档里的段是不是没有装载的插件留下的：它的模块没登记（它自己也就没登记），插件来源也没说这个包装着却加载失败（那样的段等包
 * 修好还用得上）
 */
function leftoverOf(
  status: readonly PluginStatusEntry[],
  source: PluginRoutesCaps['source'],
): (instanceId: string) => boolean {
  const modules = new Set(status.map(entry => entry.name));
  return instanceId => {
    const { moduleName } = parseInstanceId(instanceId);
    return !modules.has(moduleName) && !(source.present && source.use.loadFailure(moduleName) !== undefined);
  };
}

/**
 * required 依赖没满足时的说明：缺什么、在等谁，与插件列表同一份原因（按 api-doctor 的共享判据沿链追到根）；满足了的没有
 */
function unmetCause(
  pm: PluginManagerService,
  { services, source }: Pick<PluginRoutesCaps, 'services' | 'source'>,
  instanceId: string,
): TextRef | undefined {
  const unmet = unmetDependencies(pm.getStatus(), servicesBySeat(services), name => declaredProvides(source, name)).get(
    instanceId,
  );
  return unmet && unmet.lacking.length + unmet.waiting.length > 0
    ? t('notYetActiveBecause', { why: describeUnmet(unmet) })
    : undefined;
}

function pluginStatus(pm: PluginManagerService, instanceId: string) {
  const entry = pm.getPlugin(instanceId);
  return { reason: entry && failureText(entry), state: entry?.state };
}

/**
 * 落定后既没激活也没失败的说明：required 依赖没满足时见 {@link unmetCause}；依赖都在、只是提供者正在关停换代时没有可说的；
 * 其余状态由各路由自己说明
 */
function notYetActive(
  pm: PluginManagerService,
  caps: Pick<PluginRoutesCaps, 'services' | 'source'>,
  instanceId: string,
  state: PluginState | undefined,
): TextRef | undefined {
  return state === 'pending' ? (unmetCause(pm, caps, instanceId) ?? t('notYetActive')) : undefined;
}

type Action = 'config' | 'enable' | 'disable' | 'reload';

function refuseRegistered(res: express.Response<ErrorResponse>, instance: string, action: Action) {
  res.status(409).json({ error: t('refused', { instance, action }) });
}

function pluginMissing(res: express.Response<ErrorResponse>, instance: string) {
  res.status(404).json({ error: t('pluginMissing', { instance }) });
}

/** 管理动作被拒时，停机或卸载中的实例回 409，未登记的回 404，两种情况都不写配置。 */
function refuse(pm: PluginManagerService, res: express.Response<ErrorResponse>, instance: string, action: Action) {
  if (pm.getPlugin(instance)) refuseRegistered(res, instance, action);
  else pluginMissing(res, instance);
}

const hasSection = (doc: HostConfig, instanceId: string) => Object.hasOwn(doc.get('plugins'), instanceId);

/** 后缀实例由配置段定义。段已移除时正等着卸载，与宿主拒绝配置更新的判据一致。 */
function awaitsUnload(doc: HostConfig, instanceId: string): boolean {
  return parseInstanceId(instanceId).suffix !== undefined && !hasSection(doc, instanceId);
}

/** 插件管理 + 全局配置路由用到的能力 */
interface PluginRoutesCaps {
  restart: Pick<ServiceSelection<HostRestart>, 'use'>;
  plugins: Pick<ServiceSelection<PluginManagerService>, 'present' | 'use'>;
  /** 宿主的插件来源；打包宿主不提供，扫描路由随之报不可用，列表与缺服务的追根读不到包清单 */
  source: Pick<ServiceSelection<PluginSourceService>, 'present' | 'use'>;
  /** 配置文档的读写与落盘（宿主提供；缺席时读写文档的路由返回 503） */
  hostConfig: Pick<ServiceSelection<HostConfig>, 'present' | 'use'>;
  tools: Pick<ServiceSelection<ToolService>, 'present' | 'use'>;
  commands: Pick<ServiceSelection<CommandService>, 'present' | 'use'>;
  /** 服务的登记：列表与回执据它判缺与在等，列表另据它数各实例此刻在提供的服务、读各插件的本插件偏好与此刻的选择 */
  services: Pick<Services, 'names' | 'preferred' | 'inspect' | 'get'>;
  /** 提供这个界面的插件实例：经这些路由停用不了它，列表给它标 self */
  self: string;
  /** 数据目录（宿主路径的 data）：宿主配置一并给出；宿主不提供路径时没有 */
  dataDir?: string;
  /** 本地已装包的版本，每取一次列表现查一遍（装卸与更新会改它） */
  versions(): (name: string) => string | undefined;
  /** 保存全局配置后重启失败时记 error；测试可不传 */
  logger?: Logger;
}

/** 注册插件管理 + 全局配置相关 REST 路由 */
export function registerPluginRoutes(expressApp: express.Express, caps: PluginRoutesCaps): void {
  const managerOr500 = (res: express.Response<ErrorResponse>) => {
    const pm = caps.plugins.present ? caps.plugins.use : undefined;
    if (!pm) res.status(500).json({ error: t('noPluginManager') });
    return pm;
  };

  /** 配置文档由宿主提供；没有时读写文档的路由一律 503，与扫描、市场路由的缺席口径一致 */
  const docOr503 = (res: express.Response<ErrorResponse>): HostConfig | undefined => {
    const doc = caps.hostConfig.present ? caps.hostConfig.use : undefined;
    if (!doc) res.status(503).json({ error: t('noHostConfig') });
    return doc;
  };
  const editServices = (res: express.Response<ErrorResponse>) => {
    const pm = managerOr500(res);
    if (!pm) return;
    const doc = docOr503(res);
    return doc && { pm, doc };
  };

  // 配置更新和新建实例都在宿主落盘后按当时的状态回执。失败说明比状态先到，回滚清理时也要优先报失败。
  const appliedMessage = (
    pm: PluginManagerService,
    res: express.Response<ErrorResponse>,
    action: 'config' | 'create',
    name: string,
    notes: ReturnType<typeof fieldNotes>,
    saveError: unknown,
  ) => {
    const { reason, state } = pluginStatus(pm, name);
    const creating = action === 'create';
    let failure: TextRef | undefined;
    let aside: TextRef | undefined;
    if (reason !== undefined)
      failure = creating ? t('instanceFailed', { instance: name, reason }) : t('reactivateFailed', { name, reason });
    else if (state === 'disabled') aside = t(creating ? 'instanceDisabled' : 'disabledNewConfig');
    else if (state === 'activating' || state === 'deactivating') aside = t('notYetActive');
    else aside = notYetActive(pm, caps, name, state);
    if (saveError !== undefined) {
      reportSaveFailure(res, saveError, 'reload', failure ?? aside);
      return;
    }
    // 配置已经写入，激活失败也回 2xx，表单据此收起并刷新。
    if (failure) return textClauses([failure, t('configWritten', notes)]);
    const message = creating
      ? t('instanceCreated', { instance: name, ignored: notes.ignored })
      : t('configUpdated', { name, ...notes });
    return withAside(message, aside);
  };

  // 获取插件列表及状态
  route(expressApp, 'GET /api/plugins', (_req, res) => {
    const pm = caps.plugins.present ? caps.plugins.use : undefined;
    if (!pm) {
      res.json({ plugins: [], leftovers: [], unreferencedSecrets: [], secretRefCounts: {} });
      return;
    }
    // 反向索引：instanceId -> tools / commands。生产登记的 pluginName 就是 contextId（= instanceId）；
    // 按 definition.name 索引会让 name:suffix 误挂主实例的工具
    const [toolsByPlugin, commandsByPlugin] = [caps.tools, caps.commands].map(ref => {
      const groups = new Map<string, string[]>();
      for (const { pluginName, name } of ref.present ? ref.use.getAll() : []) {
        const names = groups.get(pluginName);
        if (names) names.push(name);
        else groups.set(pluginName, [name]);
      }
      return groups;
    });
    const doc = caps.hostConfig.present ? caps.hostConfig.use : undefined;
    const sections = doc?.get('plugins') ?? {};
    const versionOf = caps.versions();
    // 服务登记按登记方聚起来，读一遍：未启动的原因据它判缺，各实例此刻在提供的服务与条数取登记方是它的，
    // 与判缺同样只认 liveSeats 给的登记方：已被拿下、条目还没撤回的不算在提供
    const bySeat = servicesBySeat(caps.services);
    const runtimeConfig = runtimeConfigOf(caps.services);
    const status = blockedStatus({ plugins: pm, bySeat, source: caps.source, doc, runtimeConfig });
    const live = liveSeats(status);
    const plugins = status.map(p => {
      const entry = pm.getPlugin(p.instanceId);
      const schema = entry?.definition?.configSchema;
      // requiredServices / optionalServices：它必需与可选依赖的服务名，从 core 插件状态的 uses 按每项的 kind 分出
      const requiredServices = p.uses.filter(use => use.kind === 'required').map(use => use.service);
      const optionalServices = p.uses.filter(use => use.kind === 'optional').map(use => use.service);
      const servicePreferences: PluginListItem['servicePreferences'] = Object.create(null);
      const serviceSelections: PluginListItem['serviceSelections'] = Object.create(null);
      const scope = { for: p.instanceId };
      for (const name of new Set([...requiredServices, ...optionalServices])) {
        const preferred = caps.services.preferred(name, scope);
        if (preferred !== undefined) servicePreferences[name] = preferred;
        const [selected] = caps.services.inspect(name, scope);
        if (!selected) continue;
        const { contextId } = selected;
        const basis =
          contextId === preferred ? 'plugin' : contextId === caps.services.preferred(name) ? 'global' : 'rank';
        serviceSelections[name] = { contextId, basis };
      }
      return {
        name: p.name,
        instanceId: p.instanceId,
        displayName: asText(entry?.definition.displayName),
        // 展示元数据：子系统按插件声明原样给，归哪组、组名与顺序由界面定；版本取已装的包
        subsystem: entry?.definition?.subsystem,
        version: versionOf(p.name),
        state: p.state,
        // 正在关的插件在等的别的激活的 id，只在 deactivating 时有（core 插件状态的 waitingFor）
        waitingFor: p.waitingFor,
        self: p.instanceId === caps.self || undefined,
        declaredProvides: declaredProvides(caps.source, p.name),
        providing: live.has(p.instanceId) ? Object.fromEntries(bySeat.get(p.instanceId) ?? []) : {},
        requiredServices,
        optionalServices,
        servicePreferences,
        serviceSelections,
        lacking: p.lacking,
        waiting: p.waiting,
        unconfigured: p.unconfigured,
        invalid: p.invalid,
        tools: toolsByPlugin.get(p.instanceId) ?? [],
        commands: commandsByPlugin.get(p.instanceId) ?? [],
        // reusable / extends / config / configSchema / defaultConfig 非内核状态摘要字段
        // （getStatus 只含内核事实）：从配置文档与 entry.definition 补齐给前端。
        // 配置给文档形态：密钥字段上是引用；前端据它建编辑草稿，引用原样发回即保持原值。文档里还是明文的（自组装宿主没有
        // 密钥存储，或插件没经插件来源登记）照给：保存时分组与数组整块替换，去掉它，改同组别的字段就把它清掉了。
        // 宿主不提供配置文档时给运行态，去掉密钥字段（运行态里是原值）
        reusable: entry?.definition?.reusable ?? false,
        extends: entry?.definition?.extends,
        configSection: Object.hasOwn(sections, p.instanceId),
        config: doc
          ? doc.getPluginConfig(p.instanceId)
          : mapSecretFields(schema, runtimeConfig(p.instanceId), () => undefined),
        configSchema: schema,
        defaultConfig: defaultsFrom(schema),
        error: failureText(p),
      };
    });
    const leftover = leftoverOf(status, caps.source);
    const leftovers = Object.keys(sections)
      .filter(leftover)
      .map(instanceId => ({ instanceId, config: sections[instanceId] }));
    // 配置值与 schema 的默认值是原样数据：形如文字对象的值换成译文，表单读回再保存时就把它改写成了字符串
    const items = new Set<object>([...plugins, ...leftovers]);
    const defaults = skipSchemaDefaults(plugins.map(plugin => plugin.configSchema));
    renderWith(res, {
      skip: (key, parent) =>
        (items.has(parent) && (key === 'config' || key === 'defaultConfig')) || defaults(key, parent),
    });
    res.json({
      plugins,
      leftovers,
      unreferencedSecrets: doc?.unreferencedSecrets() ?? [],
      secretRefCounts: countSecretRefs(sections),
    });
  });

  // 宿主配置的保存排着队做：从读取当前文档到保存或回滚都在队列里，后一次修改只以落定的文档为准
  let configQueue = Promise.resolve();

  // 宿主配置：文档里写了的核心键、它们的 schema、要重启才生效的键与数据目录。等在途的保存落定，不交还没存下的值
  route(expressApp, 'GET /api/config', async (_req, res) => {
    await configQueue;
    const doc = docOr503(res);
    if (!doc) return;
    const all = doc.getAll() as Record<string, unknown>;
    const config = Object.fromEntries(
      Object.keys(CORE_CONFIG_SCHEMA)
        .filter(key => all[key] !== undefined)
        .map(key => [key, all[key]]),
    );
    renderWith(res, { skip: skipSchemaDefaults([CORE_CONFIG_SCHEMA]) });
    res.json({ config, schema: CORE_CONFIG_SCHEMA, restartKeys: [...CORE_RESTART_KEYS], dataDir: caps.dataDir });
  });

  // 改宿主配置的核心键：只保存，要重启才生效的键改了时回执写明，由界面出「重启以生效」，重启走 POST /api/restart
  route(expressApp, 'PUT /api/config', (req, res) => {
    const run = configQueue.then(async () => {
      const updates = req.body;
      if (!isRecord(updates)) {
        res.status(400).json({ error: t('bodyNotObject') });
        return;
      }
      const doc = docOr503(res);
      if (!doc) return;

      // 只收 CORE_CONFIG_SCHEMA 的键：别的顶层键（插件配置、禁用名单等）各有自己的路由，写在这里的一律拒收
      const allowed = Object.keys(CORE_CONFIG_SCHEMA);
      const keys = Object.keys(updates);
      const foreign = keys.filter(k => !allowed.includes(k));
      if (foreign.length > 0) {
        res.status(400).json({ error: t('foreignKeys', { allowed, foreign }) });
        return;
      }
      const current = doc.getAll() as Record<string, unknown>;
      // 文档里没写的核心键按 schema 默认值比较：回传的默认值不算改动，不写进文件
      const defaults = defaultsFrom(CORE_CONFIG_SCHEMA);
      // null 删除显式写入的键，即使它的值恰好等于默认值
      const changed = keys.filter(k =>
        updates[k] === null ? Object.hasOwn(current, k) : !isDeepStrictEqual(updates[k], current[k] ?? defaults[k]),
      );
      // 与插件配置路径同一把尺子：类型不符、越界或不在选项里的值（如 logLevel 传 nope）不落盘。
      const picked = Object.fromEntries(changed.map(k => [k, updates[k]]));
      const invalid = validateConfig(CORE_CONFIG_SCHEMA, picked);
      if (invalid.length > 0) {
        res.status(400).json({ error: issuesText(invalid) });
        return;
      }
      const previous = Object.fromEntries(changed.map(k => [k, current[k]]));
      // 提交 null 的键置为 undefined，写文件时省略
      for (const key of changed) doc.set(key, updates[key] === null ? undefined : updates[key]);
      const restartNeeded = changed.some(k => CORE_RESTART_KEYS.includes(k));

      try {
        await doc.save();
      } catch (err) {
        // 拒写与写入失败都撤回文档里的改动，免得下一次任意保存把这次没存下的修改写进文件
        for (const key of changed) doc.set(key, previous[key]);
        res.status(isConfigSaveRefused(err) ? 409 : 500).json({ error: t('configNotSaved', { error: textOf(err) }) });
        return;
      }
      res.json({
        ok: true,
        message: restartNeeded ? t('savedRestart') : t('saved'),
        restartNeeded,
      });
    });
    configQueue = run.catch(() => {});
    return run;
  });

  // 重启应用。发起之后的停机是异步的（何时停机由宿主决定），这条回复来得及发出；
  // 宿主不提供重启（host-restart 缺席）或应用已开始停机时同步抛错，回 500，界面据此不去等待重连
  route(expressApp, 'POST /api/restart', (_req, res) => {
    try {
      caps.restart.use.restart();
    } catch (err) {
      const reason = t('restartFailed', { error: textOf(err) });
      caps.logger?.error(reason.source);
      res.status(500).json({ error: reason });
      return;
    }
    res.json({ ok: true, message: t('restarting') });
  });

  // 更新插件配置
  route(expressApp, 'PUT /api/plugins/:name/config', async (req, res) => {
    const pluginName = req.params.name;
    const submitted = req.body?.config;
    if (!isRecord(submitted)) {
      res.status(400).json({ error: t('configNotObject') });
      return;
    }

    const edit = editServices(res);
    if (!edit) return;
    const { pm, doc } = edit;

    // 合进原配置再交给宿主的 applyPluginConfig：配置是**整体替换**语义（core 的 app.ts 里各实例已生效的配置整份换成
    // 交来的那份）。基线取配置文档里的原配置而非裸默认值：defaultsFrom 只收录声明了
    // default 的键，而 apiKey / accessToken 这类 secret 多数**没有** default，以裸默认值打底时请求里没带 apiKey，
    // 整体替换后用户的密钥就从内存态与 yaml 一起消失。叠上原配置后语义才是真正的部分更新：没提交的字段保持原样，
    // 要清空得显式提交：提交的顶层键整键替换原配置的同名键（分组、数组整块替换），值为 null 的由宿主清空（有默认值的回到
    // 默认值，前端清空数字、llm-ref 选「继承默认」时发 null）。补默认值与裁掉 schema 外字段归宿主的配置政策（applyPluginConfig）。
    // 原配置是文档形态，密钥字段上是引用；前端原样发回引用即保持原值，发明文即替换（由宿主拆进密钥存储）。
    const entry = pm.getPlugin(pluginName);
    const schema = entry?.definition?.configSchema;
    let docConfig: Record<string, unknown>;
    try {
      docConfig = doc.getPluginConfig(pluginName);
    } catch (err) {
      res.status(400).json({ error: textOf(err) });
      return;
    }
    // 没登记的实例不经这里新建（宿主的 applyPluginConfig 会按同模块定义登记它），建实例走 POST instances
    if (!entry) return pluginMissing(res, pluginName);
    const merged = { ...docConfig, ...submitted };

    // 保存前校验，拦新不追旧：只拒绝本次编辑**新引入**的 invalid（配错了）。
    // 存量问题放行——否则带着历史脏值（或 schema 表达不了的多态字段，如字符串与数组两种写法都收的
    // 字段）的插件会在 WebUI 永久存不了任何字段；启动侧 config-sync
    // 对它们已有告警。missing（没配全）也放行：半成品配置是启用插件配到一半的
    // 正常中间态。
    // 存量按「去掉下标的路径 + 原因」计数，新配置里同类问题的条数超出存量才算新增：list / multiselect /
    // 数组删掉前面的元素后，存量坏元素的下标会前移，按原路径比会把它误判成新增。
    // 校验的是宿主规范化之前的两份：补默认只填缺的键、裁剪只删 schema 外的键，validateConfig 只看 schema 里的键，
    // null 与缺失都不算 invalid，规范化不增减这里要拦的 invalid（schema 自己的默认值不合法时除外，那是插件的错）
    const issueKey = (i: { path: string; message: string }) => `${i.path.replace(/\[\d+\]/g, '[]')}|${i.message}`;
    const preExisting = new Map<string, number>();
    for (const i of validateConfig(schema, docConfig)) {
      const key = issueKey(i);
      preExisting.set(key, (preExisting.get(key) ?? 0) + 1);
    }
    const issues = validateConfig(schema, merged).filter(i => {
      if (i.kind !== 'invalid') return false;
      const key = issueKey(i);
      const left = preExisting.get(key) ?? 0;
      preExisting.set(key, left - 1);
      return left <= 0;
    });
    if (issues.length > 0) return res.status(400).json(invalidConfig(issues));

    // 运行态、文档、密钥与落盘由宿主一步完成，重载受理了就落盘、不等它做完：解析出的配置与运行态相同、实例不在 error 态时
    // 不重建插件（reload 会连带重启去掉它之后站不住的插件），照常写回文档并落盘：上一次保存可能写文件失败（500），
    // 原样重试要能补写；自写回不会触发 watch 重载。error 态插件靠原样保存来重试激活
    let result: ApplyPluginConfigResult;
    try {
      result = await doc.applyPluginConfig(pluginName, merged);
    } catch (err) {
      res.status(400).json({ error: textOf(err) });
      return;
    }
    if (result.status === 'refused') {
      refuse(pm, res, pluginName, 'config');
      return;
    }
    // 本次提交的顶层键及其子字段记为忽略，原配置里其余被裁掉的字段记为移除
    const keys = Object.keys(submitted);
    const ignored: string[] = [];
    const removed: string[] = [];
    for (const path of result.trimmed) {
      const fromSubmission = keys.some(key => path === key || path.startsWith(`${key}.`));
      (fromSubmission ? ignored : removed).push(path);
    }
    const notes = fieldNotes(ignored, removed);
    // 运行态与文档都没变：回「无改动」。只有运行态没变（例如文档里补了配置段）照常按已更新回报，插件没有重建
    if (!result.reloaded && !result.changed) {
      if (result.saveError !== undefined) {
        reportSaveFailure(res, result.saveError, 'reload');
        return;
      }
      res.json({ ok: true, message: t('unchanged', { name: pluginName, ...notes }), ignored, removed });
      return;
    }
    const message = appliedMessage(pm, res, 'config', pluginName, notes, result.saveError);
    if (message) res.json({ ok: true, message, ignored, removed });
  });

  // 启用插件
  route(expressApp, 'POST /api/plugins/:name/enable', async (req, res) => {
    const pluginName = req.params.name;
    const edit = editServices(res);
    if (!edit) return;
    const { pm, doc } = edit;
    if (awaitsUnload(doc, pluginName) || pm.enable(pluginName) === false) {
      refuse(pm, res, pluginName, 'enable');
      return;
    }
    // 受理了就记为启用，不等初始化做完：apply 不返回时这次请求照样回执，强制退出后重启它也是启用的。回执照受理这一刻的状态说：
    // 已在运行的是已启用，其余还要初始化，缺 required 依赖的说明缺什么；初始化的结果（含失败）看插件列表
    doc.setPluginEnabled(pluginName, true);
    const state = pm.getPlugin(pluginName)?.state;
    const aside = state === 'pending' ? unmetCause(pm, caps, pluginName) : undefined;
    if (!(await saveAfterApply(doc, res, 'restart', aside))) return;
    res.json({
      ok: true,
      message: withAside(t(state === 'active' ? 'enabled' : 'enabling', { name: pluginName }), aside),
    });
  });

  // 禁用插件
  route(expressApp, 'POST /api/plugins/:name/disable', async (req, res) => {
    const pluginName = req.params.name;
    if (pluginName === caps.self) {
      res.status(409).json({ error: t('selfDisable', { name: pluginName }) });
      return;
    }
    const edit = editServices(res);
    if (!edit) return;
    const { pm, doc } = edit;
    if (awaitsUnload(doc, pluginName) || pm.disable(pluginName) === false) {
      refuse(pm, res, pluginName, 'disable');
      return;
    }
    // 受理了就记为停用，不等清理做完：清理不返回时这次请求照样回执，强制退出后重启它也是停用的。没有激活要关的受理时就停下了，
    // 其余关完之后插件列表照状态推送显示已停用
    doc.setPluginEnabled(pluginName, false);
    const stopped = pm.getPlugin(pluginName)?.state === 'disabled';
    if (!(await saveAfterApply(doc, res, 'restart'))) return;
    res.json({ ok: true, message: t(stopped ? 'disabled' : 'disabling', { name: pluginName }) });
  });

  // 重载：拆掉当前激活再按原配置重新激活，不写配置文件；失败的插件重载即重试
  route(expressApp, 'POST /api/plugins/:name/reload', async (req, res) => {
    const pluginName = req.params.name;
    const pm = managerOr500(res);
    if (!pm) return;
    if (caps.hostConfig.present && awaitsUnload(caps.hostConfig.use, pluginName))
      return refuse(pm, res, pluginName, 'reload');
    const disabled = () => res.status(409).json({ error: t('reloadDisabled', { name: pluginName }) });
    if (pm.getPlugin(pluginName)?.state === 'disabled') return disabled();
    let success: boolean;
    try {
      success = await pm.reload(pluginName);
    } catch (err) {
      res.status(400).json({ error: textOf(err) });
      return;
    }
    // 等待清理期间可能有别的请求停用或卸载实例。
    const { reason, state } = pluginStatus(pm, pluginName);
    if (state === undefined) return pluginMissing(res, pluginName);
    if (!success) return refuseRegistered(res, pluginName, 'reload');
    if (state === 'disabled') return disabled();
    const aside = notYetActive(pm, caps, pluginName, state);
    res.json({
      ok: true,
      message:
        reason !== undefined
          ? t('reloadFailed', { name: pluginName, reason })
          : withAside(t('reloaded', { name: pluginName }), aside),
    });
  });

  // 经宿主 plugin-source 重新扫描并加载新插件
  route(expressApp, 'POST /api/plugins/scan', async (_req, res) => {
    if (!caps.source.present) {
      res.status(503).json({ error: t('noPluginSource') });
      return;
    }
    const source = caps.source.use;
    try {
      const loaded = await source.rescan();
      res.json({ ok: true, loaded, message: t('scanned', { count: loaded.length }) });
    } catch (err) {
      res.status(500).json({ error: textOf(err) });
    }
  });

  // 创建插件多实例
  route(expressApp, 'POST /api/plugins/:name/instances', async (req, res) => {
    const moduleName = req.params.name;
    const suffix = req.body?.suffix;
    const submitted = req.body?.config ?? {};
    if (!suffix || typeof suffix !== 'string') {
      res.status(400).json({ error: t('suffixRequired') });
      return;
    }
    if (!/^[\w-]+$/.test(suffix)) {
      res.status(400).json({ error: t('suffixInvalid') });
      return;
    }
    if (!isRecord(submitted)) {
      res.status(400).json({ error: t('configNotObject') });
      return;
    }
    const edit = editServices(res);
    if (!edit) return;
    const { pm, doc } = edit;
    // 实例创建编排（配置文件编排属管理面,内核只出 register 机制）：
    // 查同名 module → reusable/查重校验 → 校验 → 交宿主的 applyPluginConfig（补默认值与裁剪，先登记，受理了才写文档与落盘）。
    // 模块定义主实例优先、否则取任一在册实例的，与宿主登记新实例时取定义的规则一致：这里校验所用的 schema 就是宿主登记时
    // 补默认值与裁剪所用的那一份
    const sourceModule =
      pm.getPlugin(moduleName)?.definition ??
      pm
        .getStatus()
        .map(p => pm.getPlugin(p.instanceId)?.definition)
        .find(m => m?.name === moduleName);
    if (!sourceModule) {
      res.status(400).json({ error: t('moduleMissing', { module: moduleName }) });
      return;
    }
    if (!sourceModule.reusable) {
      res.status(400).json({ error: t('moduleNotReusable', { module: moduleName }) });
      return;
    }
    const instanceId = `${moduleName}:${suffix}`;
    if (pm.getPlugin(instanceId)) {
      res.status(400).json({ error: t('instanceExists', { instance: instanceId }) });
      return;
    }
    // 提交的就是新实例的配置，补默认值、清空 null、裁剪由宿主做，与改配置同一套。校验不分存量：新实例没有历史配置，
    // 类型不符的值一律拒绝，missing 照样放行（半成品配置是配到一半的正常中间态）
    const schema = sourceModule.configSchema;
    const issues = validateConfig(schema, submitted).filter(i => i.kind === 'invalid');
    if (issues.length > 0) return res.status(400).json(invalidConfig(issues));
    // 宿主登记受理了就落盘，不等它初始化；文档里残留的禁用标记照旧生效，以禁用态登记
    let result: ApplyPluginConfigResult;
    try {
      result = await doc.applyPluginConfig(instanceId, submitted);
    } catch (err) {
      res.status(400).json({ error: textOf(err) });
      return;
    }
    if (result.status === 'refused') {
      // 前面已查过重名与 reusable，走到这里的实际只有停机进行中：配置不落盘，免得下次启动按文件登记
      res.status(409).json({ error: t('instanceRefused', { instance: instanceId }) });
      return;
    }
    // 新实例没有原配置，裁掉的都在提交里
    const ignored = result.trimmed;
    const message = appliedMessage(pm, res, 'create', instanceId, fieldNotes(ignored), result.saveError);
    if (message) res.json({ ok: true, instanceId, message, ignored });
  });

  // 删除插件多实例
  route(expressApp, 'DELETE /api/plugins/:instanceId/instance', async (req, res) => {
    const instanceId = req.params.instanceId;
    const edit = editServices(res);
    if (!edit) return;
    const { pm, doc } = edit;
    // 实例删除编排：主实例保护 → 移除配置条目与禁用标记（同名重建时不再以禁用态登记）并落盘 → unload（去掉它之后站不住的插件随它一批关）。
    // 与其它管理路由「先生效后落盘」相反：后缀实例由配置段定义，热重载也按文件登记。先卸载后落盘时，卸载途中外部改动
    // 触发的热重载会按仍带配置段的文件把实例重新登记，落盘随后删掉配置段，留下文件里没有的在跑实例
    const { suffix } = parseInstanceId(instanceId);
    if (!suffix || !pm.getPlugin(instanceId)) {
      res.status(400).json({ error: t('cannotDelete') });
      return;
    }
    if (!hasSection(doc, instanceId)) {
      refuseRegistered(res, instanceId, 'config');
      return;
    }
    // 没写进文件就不卸载
    if (!(await removeSection(doc, res, instanceId, error => t('deleteNotSaved', { instance: instanceId, error })))) {
      return;
    }
    // 只发起卸载，不等它关完：清理不返回时这次请求照样回执。被拒而条目还在的是停机中拒绝了卸载，配置段已删、实例仍在运行直到
    // 停机为止；受理了而条目还在的是正在关，关完之后从插件列表消失；条目已不在的（含别处先卸掉了的）回已删除
    if (pm.unload(instanceId) === false && pm.getPlugin(instanceId)) {
      res.json({ ok: true, message: t('deletedShuttingDown', { instance: instanceId }) });
      return;
    }
    res.json({ ok: true, message: t(pm.getPlugin(instanceId) ? 'deleting' : 'deleted', { instance: instanceId }) });
  });

  // 删掉没有装载的插件留下的段，连同停用标记（同名插件装回来时不再以停用态登记），再落盘；落盘之后只有它引用、别处没再引用的密钥
  // 由宿主随之删掉。没写进文件时撤回文档里的改动，口径同删实例
  route(expressApp, 'DELETE /api/plugins/:instanceId/leftover', async (req, res) => {
    const instanceId = req.params.instanceId;
    const edit = editServices(res);
    if (!edit) return;
    const { pm, doc } = edit;
    if (!hasSection(doc, instanceId) || !leftoverOf(pm.getStatus(), caps.source)(instanceId)) {
      res.status(400).json({ error: t('notLeftover', { instance: instanceId }) });
      return;
    }
    const { moduleName } = parseInstanceId(instanceId);
    // 等保存期间扫描装上了它的模块就不撤回：装上时是按没有这一段登记的（主实例取缺省配置，后缀实例没有段不登记），文档里没有
    // 这一段正与运行状态一致，也是删段要的结果，磁盘上的旧段由下一次保存去掉；期间对它的启停、改配置也都留着。只看模块登记没有，
    // 不看加载失败：装着却加载失败的包没登记，段照样撤回，等包修好还用得上
    const restorable = () => !pm.getStatus().some(entry => entry.name === moduleName);
    const notSaved = (error: string | TextRef) => t('leftoverNotDeleted', { instance: instanceId, error });
    if (!(await removeSection(doc, res, instanceId, notSaved, restorable))) return;
    res.json({ ok: true, message: t('leftoverDeleted', { instance: instanceId }) });
  });

  // 删掉密钥存储里一个没人引用的键，宿主在落盘之后删
  route(expressApp, 'DELETE /api/secrets/:key', async (req, res) => {
    const doc = docOr503(res);
    if (!doc) return;
    const key = req.params.key;
    try {
      doc.removeSecret(key);
    } catch (err) {
      res.status(400).json({ error: textOf(err) });
      return;
    }
    try {
      await doc.save();
    } catch (err) {
      res
        .status(isConfigSaveRefused(err) ? 409 : 500)
        .json({ error: t('secretNotRemoved', { key, error: textOf(err) }) });
      return;
    }
    // 宿主在主配置写成之后才删键，那一步没写成不让保存报错：键还列着就是没删成，照实说
    if (doc.unreferencedSecrets().includes(key)) {
      res.status(500).json({ error: t('secretStillStored', { key }) });
      return;
    }
    res.json({ ok: true, message: t('secretRemoved', { key }) });
  });
}
