import type { WebuiRestResponse } from '@aalis/api-webui';
import { isSecretRef } from '@aalis/schema-config';
import { type ReactElement, type ReactNode, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { listText } from '../format';
import { tr } from '../language';
import { isRecord, useJson } from '../rest';
import { usePlugins } from './list';

// 装卸前的依赖披露（市场的 depgraph）：装之前列出会一并装上的包、要用的服务由谁提供、它提供什么；卸之前列出依赖它提供的
// 服务的插件（卸载会被拒）与引用了它的已装包（卸掉后它们可能无法启动），并写明卸载删掉什么、留下什么：配置默认留着，
// 配置文件里有它的配置段时可以勾上一并删除。没查到不拦着装卸，写明原因

type DependencyGraph = WebuiRestResponse<'GET /api/marketplace/depgraph'>;
type ChainNode = DependencyGraph['upstream'];

function parseGraph(body: unknown): DependencyGraph {
  if (!isRecord(body) || !isRecord(body.upstream) || !isRecord(body.downstream) || !isRecord(body.services)) {
    throw new Error(tr('depGraphMalformed'));
  }
  return body as unknown as DependencyGraph;
}

/** 树里挑出的包名，去重、按先后 */
function namesIn(node: ChainNode, pick: (node: ChainNode) => boolean): string[] {
  const names = new Set<string>();
  function visit(parent: ChainNode) {
    for (const child of parent.children) {
      if (pick(child)) names.add(child.name);
      visit(child);
    }
  }
  visit(node);
  return [...names];
}

function useGraph(name: string, version?: string) {
  return useJson(
    `/api/marketplace/depgraph?${new URLSearchParams({ name, ...(version ? { version } : {}) })}`,
    parseGraph,
    0,
  );
}

/**
 * 「名目：甲、乙」的一组，空的不列；内容另画的一项给现成的元素，排在它自己的位置上（要不列就给空列表）；children 是排在
 * 前面、自己画内容的几项
 */
export function Lines({ lines, children }: { lines: Array<[string, string[] | ReactElement]>; children?: ReactNode }) {
  const shown = lines.filter(([, items]) => !Array.isArray(items) || items.length > 0);
  if (shown.length === 0 && !children) return null;
  return (
    <dl className="page-info">
      {children}
      {shown.map(([label, items]) => (
        <div key={label} className="page-info-item">
          <dt>{label}</dt>
          <dd>{Array.isArray(items) ? listText(items) : items}</dd>
        </div>
      ))}
    </dl>
  );
}

export function InstallDisclosure({ name, version }: { name: string; version: string }) {
  const { value: graph, error } = useGraph(name, version);
  if (error) return <p>{tr('dependenciesFailed', { error: error.message })}</p>;
  if (!graph) return <p>{tr('dependenciesLoading')}</p>;
  return (
    <Lines
      lines={[
        [tr('installAlso'), namesIn(graph.upstream, node => !node.present)],
        [
          tr('installServices'),
          graph.services.required.map(({ service, providedBy }) =>
            providedBy
              ? tr('serviceProvidedBy', { service, provider: providedBy })
              : tr('serviceNoProvider', { service }),
          ),
        ],
        [tr('providedServices'), graph.services.provides],
        [tr('installDependents'), namesIn(graph.downstream, () => true)],
      ]}
    />
  );
}

/** 这些配置段引用、别处再没有引用的密钥键数：删配置时随之删掉的 */
export function ownedSecrets(
  configs: readonly Record<string, unknown>[],
  counts: Readonly<Record<string, number>>,
): number {
  const refs: Record<string, number> = {};
  const walk = (value: unknown): void => {
    if (isSecretRef(value)) refs[value.$secret] = (refs[value.$secret] ?? 0) + 1;
    else if (Array.isArray(value)) value.forEach(walk);
    else if (isRecord(value)) Object.values(value).forEach(walk);
  };
  configs.forEach(walk);
  return Object.entries(refs).filter(([key, count]) => counts[key] === count).length;
}

interface UninstallDialogProps {
  name: string;
  label?: string;
  size?: 'form';
  busy: boolean;
  onClose(): void;
  onConfirm(removeConfig: boolean): void;
}

export function UninstallDialog({ name, label = name, size, busy, onClose, onConfirm }: UninstallDialogProps) {
  const [removeConfig, setRemoveConfig] = useState(false);
  const { value: graph, error } = useGraph(name);
  const { plugins, secretRefCounts } = usePlugins();
  // 这个包各实例在配置文件里的配置段
  const configs = (plugins ?? []).filter(row => row.name === name && row.configSection).map(row => row.config);
  const secrets = ownedSecrets(configs, secretRefCounts);
  return (
    <Dialog
      open
      title={tr('uninstallConfirm', { name: label })}
      size={size}
      onClose={onClose}
      footer={
        <>
          <Button data-autofocus onClick={onClose}>
            {tr('cancel')}
          </Button>
          <Button variant="primary" danger busy={busy} onClick={() => onConfirm(removeConfig)}>
            {tr('uninstall')}
          </Button>
        </>
      }
    >
      {error ? (
        <p>{tr('dependenciesFailed', { error: error.message })}</p>
      ) : graph ? (
        <Lines
          lines={[
            [tr('uninstallServiceDependents'), graph.serviceDependents],
            [tr('uninstallDependents'), namesIn(graph.downstream, () => true)],
          ]}
        />
      ) : (
        <p>{tr('dependenciesLoading')}</p>
      )}
      <p>{tr('uninstallCodeNote')}</p>
      {configs.length > 0 && (
        <>
          <p>{tr('uninstallConfigNote')}</p>
          <label className="field-check">
            <input type="checkbox" checked={removeConfig} onChange={event => setRemoveConfig(event.target.checked)} />
            {secrets > 0 ? tr('removeConfigWithSecrets', { count: secrets }) : tr('removeConfig')}
          </label>
        </>
      )}
    </Dialog>
  );
}
