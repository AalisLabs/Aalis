// ════════════════════════════════════════════════════════════
// 工具的两张页。设置里的工具页：列全部登记（含限场所的与以 alias 露出的），标来源、场所与让位给谁，详情里看原名、alias、分组、
// 位置、命令写在定义里的命令原文与参数表。登记上交了文件夹的能删，交了提升的能提升到全局，都交给登记方，做不成的原因显示给
// owner。单个工具的开关不在这里设，在会话右侧的工具页（见下文）
// ════════════════════════════════════════════════════════════

import { layerLabel, type SessionSettingsAdmin, type SessionSettingsLayer } from '@aalis/api-session-settings';
import type { ToolSwitches } from '@aalis/api-tools';
import {
  type BoundWebui,
  markdownCode,
  type PageHandle,
  type SessionPageContext,
  type StatusValue,
  type TableRow,
} from '@aalis/api-webui';
import { saveFailureText } from '@aalis/core';
import { TextError, type TextRef, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';
import { type Exposure, inGroups, switchKey, type ToolRegistry } from './tools.js';

export function defineToolsPage(webui: Pick<BoundWebui, 'definePage'>, registry: ToolRegistry): PageHandle {
  /** 按 alias 找这一条登记；不在了的回 owner 一句 */
  const rowOf = (alias: string): Exposure => {
    const found = registry.listed().find(({ entry }) => entry.alias === alias);
    if (!found) throw new TextError(t('toolMissing', { name: alias }));
    return found;
  };
  return webui.definePage({
    key: 'tools',
    title: t('tools'),
    icon: 'wrench',
    placement: 'settings',
    actions: {
      deleteTool: {
        label: t('delete'),
        effect: 'destructive',
        confirm: t('deleteConfirm'),
        row: true,
        async handler({ rowKey }) {
          const { entry, exposed } = rowOf(rowKey);
          const { folder, pluginName } = entry.tool;
          if (!folder) throw new TextError(t('readOnly', { name: exposed, source: pluginName }));
          try {
            await folder.remove();
          } catch (err) {
            throw new TextError(t('deleteFailed', { path: folder.dir, error: textOf(err) }));
          }
          return t('deleted', { name: exposed });
        },
      },
      promoteTool: {
        label: t('promote'),
        effect: 'write',
        row: true,
        async handler({ rowKey }) {
          const { entry, exposed } = rowOf(rowKey);
          const promote = entry.tool.folder?.promote;
          if (!promote) throw new TextError(t('notPromotable', { name: exposed }));
          try {
            await promote();
          } catch (err) {
            throw new TextError(t('promoteFailed', { name: exposed, error: textOf(err) }));
          }
          return t('promoted', { name: exposed });
        },
      },
    },
    content: [
      {
        type: 'table',
        id: 'tools',
        rowKey: 'alias',
        empty: t('noTools'),
        columns: [
          { key: 'name', label: t('name'), primary: true },
          { key: 'description', label: t('description'), kind: 'long-text', primary: true },
          { key: 'source', label: t('source') },
          { key: 'place', label: t('place'), kind: 'code' },
          { key: 'yieldsTo', label: t('yieldsTo') },
        ],
        rowActions: [
          { action: 'deleteTool', visibleWhen: 'removable' },
          { action: 'promoteTool', visibleWhen: 'promotable' },
        ],
        data: () =>
          registry.listed().map(({ entry: { tool, alias }, exposed, winner }) => ({
            alias,
            name: exposed,
            description: tool.definition.function.description,
            source: tool.pluginName,
            ...(tool.place !== undefined && { place: tool.place }),
            ...(winner && { yieldsTo: winner.tool.pluginName }),
            removable: tool.folder !== undefined,
            promotable: tool.folder?.promote !== undefined,
          })),
        detail: [
          {
            type: 'info',
            id: 'tool',
            data({ rowKey }) {
              const {
                entry: { tool, alias },
                winner,
              } = rowOf(rowKey);
              const { display, folder, groups, place } = tool;
              const command = display?.kind === 'command' && 'command' in display ? display.command : undefined;
              return [
                { label: t('name'), value: tool.definition.function.name },
                { label: t('alias'), value: alias, kind: 'code' as const },
                { label: t('description'), value: tool.definition.function.description },
                { label: t('source'), value: tool.pluginName },
                ...(place === undefined ? [] : [{ label: t('place'), value: place, kind: 'code' as const }]),
                ...(winner ? [{ label: t('yieldsTo'), value: winner.tool.pluginName }] : []),
                ...(groups.length > 0 ? [{ label: t('groups'), value: groups }] : []),
                ...(folder ? [{ label: t('location'), value: folder.dir, kind: 'code' as const }] : []),
                ...(command === undefined ? [] : [{ label: t('command'), value: command, kind: 'code' as const }]),
              ];
            },
          },
          {
            type: 'markdown',
            id: 'parameters',
            label: t('params'),
            data: ({ rowKey }) =>
              markdownCode(JSON.stringify(rowOf(rowKey).entry.tool.definition.function.parameters, null, 2), 'json'),
          },
        ],
      },
    ],
  });
}

// ════════════════════════════════════════════════════════════
// 会话右侧的「工具」页：本会话、场所、全局三个标签，各列这一层看得见的分组与工具，状态按这一层的生效值写，开与关写进这一层。
// 开关以这一层的生效值为底、键一律写 alias（只管那一条，按名字的写法在设置里用文字编辑）；分组以生效分组为底，底里有 * 时展开成
// 全部已知分组（已登记的与工具上写着的）。场所与全局两层连同上面都没写分组时没有底：没写的含义随会话从哪里建的而定，写下任何
// 一份都会改掉其中一类会话，所以分组行不给开关，只有「全部分组」一行由 owner 明着选 * 或空表。子会话只有本会话一层（各项在建立
// 时写在它自己那一层），按 id 留下的空记录与还没有场所记录的会话没有场所层，同会话的设置标签
// ════════════════════════════════════════════════════════════

/** 三个标签 */
const PANEL_SCOPES = ['session', 'place', 'global'] as const;
export type PanelScope = (typeof PANEL_SCOPES)[number];

/** 一个标签写到哪：本会话层，或会话之上的一层 */
export type PanelTarget = { sessionId: string } | { layer: SessionSettingsLayer };

interface SessionToolsDeps {
  settings: Pick<SessionSettingsAdmin, 'rows' | 'update'>;
  /** 本插件的实例 id */
  self: string;
  /** 这个会话在这个标签上写到哪；没有这一层时为 undefined */
  targetOf(scope: PanelScope, sessionId: string): PanelTarget | undefined;
  /** 会话的场所键 */
  placeOf(sessionId: string): string | undefined;
}

export function defineSessionToolsPage(
  webui: Pick<BoundWebui, 'definePage'>,
  registry: ToolRegistry,
  deps: SessionToolsDeps,
): PageHandle {
  const ON: StatusValue = { text: t('stateOn') };
  const OFF: StatusValue = { text: t('stateOff'), state: 'inactive' };

  /** 这一层的生效值：分组没写时本会话取此刻实际在用的，场所与全局没有底（undefined）；开关缺省是空表 */
  function baseOf(target: PanelTarget, ctx: SessionPageContext): { groups?: string[]; switches: ToolSwitches } {
    const rows = deps.settings
      .rows('sessionId' in target ? { ...target, at: { platform: ctx.caller.platform } } : target)
      .filter(row => row.plugin === deps.self);
    const groups = rows.find(row => row.key === 'enabledToolGroups');
    const switches = rows.find(row => row.key === 'toolSwitches')?.effective;
    return {
      groups: (groups?.effective ?? groups?.actual?.value) as string[] | undefined,
      switches: (switches ?? {}) as ToolSwitches,
    };
  }

  /** 这个标签上看得见的登记：全局只有处处可见的，另两个另有会话场所的 */
  function listedAt(scope: PanelScope, sessionId: string): Exposure[] {
    const place = scope === 'global' ? undefined : deps.placeOf(sessionId);
    return registry.listed().filter(({ entry }) => entry.tool.place === undefined || entry.tool.place === place);
  }

  /** 哪一层都没设工具分组时一组开在哪：声明了默认开的处处开，没声明的只在本机建的会话开（见 ToolGroupInfo.byDefault） */
  const unsetAt = (byDefault: boolean) => t('groupUnsetAt', { byDefault: byDefault ? 'yes' : 'no' });

  /** 已知的分组：已登记的与工具上写着的，同设置里「工具分组」的可选项 */
  const knownGroups = () =>
    [...new Set([...registry.getGroups().map(g => g.name), ...registry.getAll().flatMap(e => e.groups)])].sort();

  /** 行键是「标签:分组名或 alias」：取标签的目标，这个会话没有这一层的回错误 */
  function parse(rowKey: string, ctx: SessionPageContext) {
    const at = rowKey.indexOf(':');
    const scope = PANEL_SCOPES.find(each => each === rowKey.slice(0, at));
    const target = scope && deps.targetOf(scope, ctx.sessionId);
    if (!scope || !target) throw new TextError(t('noLayer'));
    return { scope, target, rest: rowKey.slice(at + 1) };
  }

  /** 写一项；写进配置文件的几层落盘失败时回执写明 */
  async function write(target: PanelTarget, key: string, value: unknown) {
    const { saveError } = await deps.settings.update(target, { plugin: deps.self, key, value });
    return saveError === undefined ? undefined : saveFailureText(saveError, 'reload');
  }

  /** 开关里写下这一条：on、off，或去掉 alias 那一项 */
  async function switchTool(rowKey: string, ctx: SessionPageContext, value: 'on' | 'off' | undefined) {
    const { scope, target, rest } = parse(rowKey, ctx);
    if (!listedAt(scope, ctx.sessionId).some(({ entry }) => entry.alias === rest)) {
      throw new TextError(t('toolMissing', { name: rest }));
    }
    const { [rest]: _old, ...others } = baseOf(target, ctx).switches;
    return write(target, 'toolSwitches', value === undefined ? others : { ...others, [rest]: value });
  }

  async function switchGroup(rowKey: string, ctx: SessionPageContext, on: boolean) {
    const { target, rest } = parse(rowKey, ctx);
    if (rest === '*') return write(target, 'enabledToolGroups', on ? ['*'] : []);
    const { groups } = baseOf(target, ctx);
    const known = knownGroups();
    if (groups === undefined || !known.includes(rest)) throw new TextError(t('groupNoBase', { group: rest }));
    const others = (groups.includes('*') ? known : groups).filter(group => group !== rest);
    return write(target, 'enabledToolGroups', on ? [...others, rest] : others);
  }

  /** 这一层的分组与开关都清掉 */
  const inherit = (scope: PanelScope) => ({
    label: t(scope === 'global' ? 'resetDefault' : 'inherit'),
    effect: 'write' as const,
    async handler({ ctx }: { ctx: SessionPageContext }) {
      const target = deps.targetOf(scope, ctx.sessionId);
      if (!target) throw new TextError(t('noLayer'));
      const groups = await write(target, 'enabledToolGroups', null);
      return (await write(target, 'toolSwitches', null)) ?? groups;
    },
  });

  function groupRows(scope: PanelScope, ctx: SessionPageContext): TableRow[] {
    const target = deps.targetOf(scope, ctx.sessionId);
    if (!target) return [];
    const { groups } = baseOf(target, ctx);
    const unset: StatusValue = { text: t('groupsUnset') };
    const all = {
      key: `${scope}:*`,
      name: t('groupsAll'),
      status: !groups ? unset : groups.includes('*') ? ON : groups.length > 0 ? { text: t('stateSome') } : OFF,
      canOn: !groups?.includes('*'),
      canOff: !groups || groups.length > 0,
    };
    const info = new Map(registry.getGroups().map(group => [group.name, group]));
    return [
      all,
      ...knownGroups().map(name => {
        const on = groups && (groups.includes('*') || groups.includes(name));
        return {
          key: `${scope}:${name}`,
          name: info.get(name)?.label ?? name,
          status: on === undefined ? { text: unsetAt(info.get(name)?.byDefault === true) } : on ? ON : OFF,
          summary: info.get(name)?.summary,
          canOn: on === false,
          canOff: on === true,
        };
      }),
    ];
  }

  function toolRows(scope: PanelScope, ctx: SessionPageContext): TableRow[] {
    const target = deps.targetOf(scope, ctx.sessionId);
    if (!target) return [];
    const { groups, switches } = baseOf(target, ctx);
    const defaults = new Set(registry.defaultGroups().map(group => group.name));
    return listedAt(scope, ctx.sessionId).map(({ entry, exposed }) => {
      const { tool, alias } = entry;
      const key = switchKey(entry, switches);
      const follows = tool.groups.length === 0;
      const on =
        key !== undefined ? switches[key] === 'on' : groups || follows ? inGroups(tool, groups ?? []) : undefined;
      const text =
        key !== undefined
          ? t('toolSwitched', { on: on ? 'on' : 'off', byName: key === alias ? 'no' : 'yes' })
          : follows
            ? t('toolFollows')
            : on === undefined
              ? unsetAt(tool.groups.some(group => defaults.has(group)))
              : t('toolGrouped', { on: on ? 'on' : 'off' });
      return {
        key: `${scope}:${alias}`,
        name: exposed,
        status: on === false ? { text, state: 'inactive' } : { text },
        groups: tool.groups,
        source: tool.pluginName,
        description: tool.definition.function.description,
        canOn: on !== true,
        canOff: on !== false,
        canClear: Object.hasOwn(switches, alias),
      };
    });
  }

  const EMPTY: Record<PanelScope, TextRef> = {
    session: t('noTools'),
    place: t('noPlaceLayer'),
    global: t('childOnly'),
  };
  return webui.definePage({
    key: 'session-tools',
    title: t('tools'),
    icon: 'wrench',
    placement: 'session',
    actions: {
      toolOn: {
        label: t('turnOn'),
        effect: 'write',
        row: true,
        handler: ({ rowKey, ctx }) => switchTool(rowKey, ctx, 'on'),
      },
      toolOff: {
        label: t('turnOff'),
        effect: 'write',
        row: true,
        handler: ({ rowKey, ctx }) => switchTool(rowKey, ctx, 'off'),
      },
      toolClear: {
        label: t('clearSwitch'),
        effect: 'write',
        row: true,
        handler: ({ rowKey, ctx }) => switchTool(rowKey, ctx, undefined),
      },
      groupOn: {
        label: t('turnOn'),
        effect: 'write',
        row: true,
        handler: ({ rowKey, ctx }) => switchGroup(rowKey, ctx, true),
      },
      groupOff: {
        label: t('turnOff'),
        effect: 'write',
        row: true,
        handler: ({ rowKey, ctx }) => switchGroup(rowKey, ctx, false),
      },
      inheritSession: inherit('session'),
      inheritPlace: inherit('place'),
      resetGlobal: inherit('global'),
    },
    content: {
      tabs: PANEL_SCOPES.map(scope => ({
        key: scope,
        title: layerLabel(scope),
        content: [
          {
            type: 'table' as const,
            id: `groups-${scope}`,
            label: t('groupsLabel'),
            rowKey: 'key',
            empty: EMPTY[scope],
            columns: [
              { key: 'name', label: t('groups'), primary: true },
              { key: 'status', label: t('status'), kind: 'status' as const, primary: true },
              { key: 'summary', label: t('summary'), kind: 'long-text' as const },
            ],
            rowActions: [
              { action: 'groupOn' as const, visibleWhen: 'canOn' },
              { action: 'groupOff' as const, visibleWhen: 'canOff' },
            ],
            data: ({ ctx }: { ctx: SessionPageContext }) => groupRows(scope, ctx),
          },
          {
            type: 'table' as const,
            id: `tools-${scope}`,
            label: t('tools'),
            rowKey: 'key',
            empty: EMPTY[scope],
            columns: [
              { key: 'name', label: t('name'), primary: true },
              { key: 'status', label: t('status'), kind: 'status' as const, primary: true },
              { key: 'groups', label: t('groups') },
              { key: 'source', label: t('source') },
              { key: 'description', label: t('description'), kind: 'long-text' as const },
            ],
            rowActions: [
              { action: 'toolOn' as const, visibleWhen: 'canOn' },
              { action: 'toolOff' as const, visibleWhen: 'canOff' },
              { action: 'toolClear' as const, visibleWhen: 'canClear' },
            ],
            data: ({ ctx }: { ctx: SessionPageContext }) => toolRows(scope, ctx),
          },
          {
            type: 'actions' as const,
            description: t('inheritDescription'),
            actions: [
              scope === 'session'
                ? ('inheritSession' as const)
                : scope === 'place'
                  ? ('inheritPlace' as const)
                  : ('resetGlobal' as const),
            ],
          },
        ],
      })),
    },
  });
}
