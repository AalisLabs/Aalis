import type { MarketplacePackage } from '@aalis/api-webui';
import { useReducer, useState } from 'react';
import { Button } from '../components/Button';
import { ButtonLink } from '../components/ButtonLink';
import { FetchError } from '../components/FetchError';
import { useAdminRefresh } from '../connection';
import { tr } from '../language';
import { usePluginAction } from '../plugins/action';
import { InstallDialog } from '../plugins/InstallDialog';
import { CHAT, LLM, labelOf, type PluginRow, useFindPlugin, useHost, usePlugins } from '../plugins/list';
import { parseMarket } from '../plugins/Market';
import { fixLink, markerOf, pluginName, statusLine, statusOf } from '../plugins/status';
import { postJson, useJson } from '../rest';
import { parseModelOptions } from '../settings/options';
import { type Row, Rows } from './AttentionList';

// 「开始使用」：模型列表里没有一个能对话的模型时，首页「需要处理」摘要上方出现「选一个对话模型」：已装的对话模型插件与它为什么
// 不能用，再列市场里还没装的。模型列表读取成功且有对话模型时收起，读取失败时显示原因和重试。插件列表或「需要处理」变化、
// 管理连接建立时重取模型列表。市场只在需要选模型时取，安装完成和重连后重取（取一次要向安装源发几十个请求），别处装上的按插件列表排除

export function GetStarted() {
  const host = useHost();
  const [version, reload] = useReducer((n: number) => n + 1, 0);
  useAdminRefresh('plugins.changed', reload);
  useAdminRefresh('attention.changed', reload);
  const { value, error } = useJson(`/api/models/${LLM}`, parseModelOptions, version);
  const models = value?.options;
  const choose = models && !models.some(model => model.capabilities?.includes(CHAT));
  if (!choose && !error) return null;
  return (
    <section className="attention-summary" aria-label={tr('getStarted')}>
      <h2 className="section-heading">{tr('getStarted')}</h2>
      {choose && <ChooseModel />}
      {error && (
        <FetchError
          what={tr('chatModelList')}
          error={error}
          retry={reload}
          stale={models !== undefined}
          inline
          source={host}
        />
      )}
    </section>
  );
}

/**
 * 选一个对话模型：已装的对话模型插件（包清单声明要提供 llm 的，没在跑的只有这样认得出；或此刻在提供 llm 的，读不到包清单时
 * 只有这样认得出）逐个写为什么不能用、怎么处理，市场里还没装的可以直接装
 */
function ChooseModel() {
  const { plugins } = usePlugins();
  const find = useFindPlugin();
  const host = useHost();
  const action = usePluginAction(undefined, true);
  const [marketVersion, reloadMarket] = useReducer((n: number) => n + 1, 0);
  const market = useJson('/api/marketplace?q=', parseMarket, marketVersion);
  const [installing, setInstalling] = useState<MarketplacePackage>();

  const installed = (plugins ?? [])
    .filter(row => row.declaredProvides?.includes(LLM) || Object.hasOwn(row.providing, LLM))
    .map(
      (row): Row => ({
        key: row.instanceId,
        tone: markerOf(statusOf(row)),
        title: pluginName(row.instanceId, find),
        detail: row.state === 'active' ? tr('getStartedNoChatModel') : statusLine(row, find),
        action: providerAction(row),
      }),
    );
  const available = (market.value?.packages ?? [])
    .filter(pkg => !pkg.installed && !plugins?.some(row => row.name === pkg.name) && pkg.provides.includes(LLM))
    .map(
      (pkg): Row => ({
        key: `market:${pkg.name}`,
        title: labelOf(pkg),
        detail: pkg.description || undefined,
        action: (
          <Button disabled={action.busy !== undefined} onClick={() => setInstalling(pkg)}>
            {tr('install')}
          </Button>
        ),
      }),
    );

  /** 停用的一键启用；在启动、正在关的等着；其余按「需要处理」同一条规则去处理 */
  function providerAction(row: PluginRow) {
    const id = row.instanceId;
    if (row.state === 'disabled') {
      const enable = `enable:${id}`;
      return (
        <Button
          busy={action.busy === enable}
          disabled={action.busy !== undefined}
          onClick={() =>
            action.run(
              enable,
              tr('enablePlugin', { name: pluginName(id, find) }),
              () => postJson(`/api/plugins/${encodeURIComponent(id)}/enable`, {}),
              undefined,
              id,
            )
          }
        >
          {tr('enable')}
        </Button>
      );
    }
    if (
      row.state === 'activating' ||
      row.state === 'deactivating' ||
      (row.state === 'pending' && row.lacking.length === 0)
    ) {
      return undefined;
    }
    const fix = fixLink(id, row, find);
    return <ButtonLink to={fix.to}>{fix.label}</ButtonLink>;
  }

  return (
    <>
      <p className="attention-detail">{tr('getStartedIntro')}</p>
      {installed.length + available.length > 0 && <Rows rows={[...installed, ...available]} />}
      {market.value?.warning && <p className="attention-detail">{market.value.warning}</p>}
      {market.error && (
        <FetchError
          what={tr('market')}
          error={market.error}
          retry={reloadMarket}
          stale={market.value !== undefined}
          inline
          source={host}
        />
      )}
      <InstallDialog
        pkg={installing}
        action={action}
        onClose={() => setInstalling(undefined)}
        onSettled={reloadMarket}
      />
    </>
  );
}
