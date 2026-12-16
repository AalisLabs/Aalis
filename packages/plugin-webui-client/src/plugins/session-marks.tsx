import type { SessionMethodResult } from '@aalis/api-session-protocol';
import type { Localized } from '@aalis/schema-i18n';
import { CircleAlert } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Badge } from '../components/Badge';
import { Disclosure } from '../components/Disclosure';
import { IconButton } from '../components/IconButton';
import { useFeatures } from '../connection';
import { tr } from '../language';
import type { SessionClient } from '../protocol/session-client';
import { type Field, formatValue } from '../settings/field';
import { type LayerInfo, type LayerOrder, labelIn, layerAddress, layerTitle, useLayers } from '../settings/layers';
import { useSessionQuery } from '../settings/setting-rows';
import { usePanelLink } from '../workbench/panel-tabs';
import './session-marks.css';

// 插件详情里可按会话设置的项：配置表另标明改了不重载；全局之外另有设过的，再标「另有 N 处设置」，点开在这一项下面逐个
// 列出在哪（层、会话，子会话带父会话）与设成了什么，每处可点进设置的那一层或那个会话的「设置」标签。数据取自会话协议的
// session/config/overrides，设置变了（session/config/changed）重取；没取到时名字旁写没取到的原因，点按重取。会话设置服务不在
// （功能位 settings 为假）时都不出现

type Overrides = Localized<SessionMethodResult<'session/config/overrides'>>;
type Override = Overrides['items'][number]['entries'][number];

/** 一个实例的各项在全局之外写过的各处（项 → 各处），与写各处称呼要用的层表与层的列表；没取到时是原因与重取 */
export type SessionPlaces =
  | { overrides: ReadonlyMap<string, Override[]>; order: LayerOrder; layers: readonly LayerInfo[] }
  | { error: Error; retry(): void };

/** 取一个实例写过的各处；会话设置服务不在、这个实例没有带标记的项（wanted 为假）时没有 */
export function useSessionPlaces(plugin: string, wanted: boolean): SessionPlaces | undefined {
  const { settings } = useFeatures();
  const request = useMemo(
    () =>
      settings && wanted
        ? (client: SessionClient) => client.request('session/config/overrides', { plugin })
        : undefined,
    [settings, wanted, plugin],
  );
  const { value, error, retry } = useSessionQuery(request);
  const layers = useLayers(wanted);
  return useMemo(() => {
    if (error) return { error, retry };
    return (
      value && {
        overrides: new Map(value.items.map(item => [item.key, item.entries])),
        order: layers.value?.order ?? [],
        layers: layers.value?.layers ?? [],
      }
    );
  }, [value, error, retry, layers.value]);
}

/** 一处写在哪：层写它的标题（场所取层的列表里的称呼）；会话写标题，子会话另写父会话 */
function whereOf(target: Override['target'], order: LayerOrder, layers: readonly LayerInfo[]): string {
  if ('layer' in target) return layerTitle(order, target.layer, labelIn(layers, target.layer));
  return target.parent
    ? tr('childEntry', { title: target.title, parent: target.parent.title })
    : tr('sessionEntry', { title: target.title });
}

function OverrideLink({ target, children }: { target: Override['target']; children: ReactNode }) {
  const link = usePanelLink();
  const props = 'layer' in target ? { to: layerAddress(target.layer) } : link(target.sessionId, 'settings');
  return <Link {...props}>{children}</Link>;
}

/**
 * 一项（字段名 key）的两个标记与展开的列表：badges 放在名字旁，list 放在这一项下面。不是可按会话设置的项、会话设置服务不在时
 * 两样都没有；写过的各处还没取到（places 没有）时只标可按会话设置，没取到时另写原因、点按重取
 */
export function useSessionMarks(
  field: Field,
  key: string,
  places: SessionPlaces | undefined,
): { badges?: ReactNode; list?: ReactNode } {
  const { settings } = useFeatures();
  const [open, setOpen] = useState(false);
  if (!settings || field.session === undefined) return {};
  const found = places && 'overrides' in places ? places : undefined;
  const entries = found?.overrides.get(key) ?? [];
  const count = entries.length;
  return {
    badges: (
      <>
        <Badge>{tr(field.session.preference === undefined ? 'sessionSettableNoReload' : 'sessionSettable')}</Badge>
        {places && 'error' in places && (
          <IconButton
            icon={CircleAlert}
            label={tr('placesFailed', { error: places.error.message })}
            onClick={places.retry}
          />
        )}
        {count > 0 && (
          <Disclosure expanded={open} onToggle={() => setOpen(!open)}>
            {tr('otherPlaces', { count })}
          </Disclosure>
        )}
      </>
    ),
    list: open && found && count > 0 && (
      <ul className="session-marks" aria-label={tr('otherPlaces', { count })}>
        {entries.map(entry => (
          <li key={JSON.stringify(entry.target)}>
            <OverrideLink target={entry.target}>{whereOf(entry.target, found.order, found.layers)}</OverrideLink>
            <span className="session-marks-value">{formatValue(field, entry.value)}</span>
          </li>
        ))}
      </ul>
    ),
  };
}
