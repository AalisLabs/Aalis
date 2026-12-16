import type { FrameHostCapability } from '@aalis/api-webui';
import type { TextRef } from '@aalis/schema-i18n';
import { Link } from 'react-router';
import { Block } from '../components/Block';
import { EmptyState } from '../components/EmptyState';
import { List } from '../components/List';
import { Panel } from '../components/Panel';
import { tr } from '../language';
import { usePluginNames } from '../plugins/list';
import { paths } from '../routes';
import { Main } from '../shell/Shell';
import { t } from '../texts';
import { PageIcon } from './PageIcon';
import { PinButton } from './PluginPage';
import { LayoutError, PageListError, pageAddress, pageName, refOf, usePages } from './registry';

const CAPABILITIES: Record<FrameHostCapability, TextRef> = {
  'sessions:read': t('capabilitySessionsRead'),
  'turn:abort': t('capabilityTurnAbort'),
};

export function Pages() {
  const { pages, layout } = usePages();
  const { instances } = usePluginNames();
  const sections = [
    ['plugin', tr('placementPlugin')],
    ['settings', tr('placementSettings')],
    ['session', tr('placementSession')],
  ] as const;
  return (
    <Main>
      <Panel title={tr('pages')} back={paths.home}>
        <div className="page-screen">
          <PageListError what={tr('pages')} />
          <LayoutError />
          {pages?.length === 0 && <EmptyState title={tr('pagesEmpty')} />}
          {sections.map(([placement, title]) => {
            const group = pages?.filter(page => page.placement === placement);
            if (!group?.length) return null;
            return (
              <Block key={placement} title={title}>
                {placement === 'session' && <p className="page-block-description">{tr('openInSessionPanel')}</p>}
                <List label={title}>
                  {group.map(page => {
                    const to = pageAddress(page);
                    const name = pageName(page);
                    return (
                      <li className="page-entry" key={to ?? paths.page(refOf(page))}>
                        <PageIcon name={page.icon} />
                        <div className="page-entry-text">
                          {to ? <Link to={to}>{name}</Link> : name}
                          <span>{instances.get(page.instance)?.label ?? page.instance}</span>
                          {page.frame && (
                            <span>
                              {page.frame.host.length
                                ? tr('pageFrame', {
                                    capabilities: page.frame.host.map(capability => CAPABILITIES[capability]),
                                  })
                                : tr('pageFrameNoHost')}
                            </span>
                          )}
                        </div>
                        {placement === 'plugin' && layout && <PinButton page={page} />}
                      </li>
                    );
                  })}
                </List>
              </Block>
            );
          })}
          {layout && layout.pinned.length > 0 && (
            <Link to={`${paths.settingsSection('appearance')}#pinned`}>{tr('reorderPinned')}</Link>
          )}
        </div>
      </Panel>
    </Main>
  );
}
