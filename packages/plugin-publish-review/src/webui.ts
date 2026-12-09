import { listDestinations, type PublishedWork, type WorksSite } from '@aalis/api-publish';
import type { BoundWebui, TableRow } from '@aalis/api-webui';
import type { ProviderEntry } from '@aalis/core';
import { t } from './texts.js';

type Entries = () => readonly ProviderEntry<WorksSite>[];
type WorkKey = { destination: string; identity: string; name: string; version: string };

function workKey(destination: string, identity: string, work: PublishedWork): string {
  return JSON.stringify({ destination, identity, name: work.name, version: work.version } satisfies WorkKey);
}

function parseKey(value: string): WorkKey {
  let key: Partial<WorkKey>;
  try {
    key = JSON.parse(value);
  } catch {
    throw new Error('作品选择已失效，请刷新页面');
  }
  if (
    !key ||
    typeof key.destination !== 'string' ||
    typeof key.identity !== 'string' ||
    typeof key.name !== 'string' ||
    typeof key.version !== 'string'
  ) {
    throw new Error('作品选择已失效，请刷新页面');
  }
  return key as WorkKey;
}

function destinationOf(entries: Entries, key: WorkKey) {
  const matches = entries().filter(entry => entry.id === key.destination);
  if (matches.length !== 1 || !matches[0].use.management || matches[0].use.management.identity !== key.identity) {
    throw new Error('目的地已改变，请刷新页面后重新选择');
  }
  return matches[0].use.management;
}

const stateOf = (work: PublishedWork) => t(work.state === 'cleanup-pending' ? 'cleanupPending' : 'online');

/** 作品管理入口。传入实时的服务提供者列表，不缓存目的地或其业务句柄。 */
export function registerWorksPage(webui: BoundWebui, entries: Entries): void {
  const page = webui.definePage({
    key: 'works',
    title: t('worksTitle'),
    icon: 'globe',
    placement: 'plugin',
    actions: {
      unpublish: {
        label: t('unpublishLabel'),
        effect: 'destructive',
        confirm: t('unpublishConfirm'),
        row: true,
        async handler({ rowKey }) {
          const key = parseKey(rowKey);
          const management = destinationOf(entries, key);
          const current = await management.get(key.name);
          if (!current || current.version !== key.version) throw new Error('作品版本已变化，请刷新页面后重新选择');
          const result = await management.unpublish(key.name, key.version);
          page.invalidate('works');
          const entry = t(
            result.entry === 'removed'
              ? 'entryRemoved'
              : result.entry === 'replaced'
                ? 'entryReplaced'
                : 'entryStillOnline',
          );
          return result.remainingUrls.length
            ? t('unpublishedWithUrls', { name: key.name, entry, urls: result.remainingUrls })
            : t('unpublished', { name: key.name, entry });
        },
      },
    },
    content: [
      {
        type: 'markdown',
        id: 'publish-help',
        label: t('publishHelpLabel'),
        data: () => t('publishHelp'),
      },
      {
        type: 'table',
        id: 'destinations',
        rowKey: 'id',
        label: t('destinationsLabel'),
        empty: t('destinationsEmpty'),
        columns: [
          { key: 'label', label: t('destination'), primary: true },
          { key: 'id', label: 'ID', kind: 'code' },
          { key: 'managed', label: t('managedColumn') },
          { key: 'selected', label: t('selectedColumn') },
        ],
        data: () =>
          listDestinations(entries()).map(item => ({
            id: item.id,
            label: item.label,
            managed: t(item.managed ? 'manageable' : 'publishOnly'),
            selected: item.selected ? t('selected') : '',
          })),
      },
      {
        type: 'table',
        id: 'works',
        rowKey: 'id',
        label: t('worksLabel'),
        empty: t('worksEmpty'),
        columns: [
          { key: 'name', label: t('work'), primary: true },
          { key: 'destination', label: t('destination'), primary: true },
          { key: 'version', label: t('version'), kind: 'code' },
          { key: 'state', label: t('state') },
          { key: 'updatedAt', label: t('updatedAt'), kind: 'time' },
          { key: 'url', label: t('url'), kind: 'link' },
        ],
        rowActions: [{ action: 'unpublish', visibleWhen: 'canUnpublish' }],
        detail: [
          {
            type: 'info',
            id: 'work-detail',
            async data({ rowKey }) {
              const key = parseKey(rowKey);
              const management = destinationOf(entries, key);
              const work = await management.get(key.name);
              if (!work) throw new Error('作品已不存在，请刷新页面');
              return [
                { label: t('work'), value: work.name },
                { label: t('destinationId'), value: key.destination, kind: 'code' },
                { label: t('destinationIdentity'), value: key.identity, kind: 'code' },
                { label: t('currentVersion'), value: work.version, kind: 'code' },
                { label: t('state'), value: stateOf(work) },
                {
                  label: t('updatedAt'),
                  value: work.updatedAt ?? t('unknown'),
                  kind: work.updatedAt ? 'time' : 'text',
                },
                { label: t('url'), value: work.url, kind: 'link' },
              ];
            },
          },
        ],
        async data() {
          const providers = entries();
          const managed = providers.flatMap(entry =>
            entry.use.management ? [{ entry, management: entry.use.management }] : [],
          );
          const lists = await Promise.allSettled(managed.map(({ management }) => management.list()));
          return lists.flatMap<TableRow>((result, index) => {
            const { entry, management } = managed[index];
            if (result.status === 'rejected')
              return [
                {
                  id: `error:${entry.id}`,
                  name: t('readFailedRetry'),
                  destination: entry.id,
                  version: '',
                  state: t('readFailed'),
                  updatedAt: '',
                  url: '',
                  canUnpublish: false,
                },
              ];
            return result.value.map(work => ({
              id: workKey(entry.id, management.identity, work),
              name: work.name,
              destination: entry.id,
              version: work.version,
              state: stateOf(work),
              updatedAt: work.updatedAt ?? '',
              url: work.url,
              canUnpublish: true,
            }));
          });
        },
      },
    ],
  });
}
