// ════════════════════════════════════════════════════════════
// 工具的设置页：列全部登记（含限场所的与以 alias 露出的），标来源、场所与让位给谁，详情里看原名、alias、分组、位置、命令写在定义里
// 的命令原文与参数表。登记上交了文件夹的能删，交了提升的能提升到全局，都交给登记方，做不成的原因显示给 owner。单个工具的开关
// 不在这里设
// ════════════════════════════════════════════════════════════

import { type BoundWebui, markdownCode, type PageHandle } from '@aalis/api-webui';
import { TextError, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';
import type { Exposure, ToolRegistry } from './tools.js';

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
                ...(groups?.length ? [{ label: t('groups'), value: groups }] : []),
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
