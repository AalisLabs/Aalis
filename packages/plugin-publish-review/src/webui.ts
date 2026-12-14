import { destinationLabel, listDestinations, type PublishedWork, WORK_NAME, type WorksSite } from '@aalis/api-publish';
import type { BoundWebui, TableRow } from '@aalis/api-webui';
import type { ProviderEntry } from '@aalis/core';
import { t } from './texts.js';

export type Entries = () => readonly ProviderEntry<WorksSite>[];
export type Preferred = () => readonly (string | undefined)[];
type WorkKey = { destination: string; identity: string; name: string; version: string };

function workKey(destination: string, identity: string, work: PublishedWork): string {
  return JSON.stringify({ destination, identity, name: work.name, version: work.version } satisfies WorkKey);
}

/** 解析请求带来的行键；作品名不合 WORK_NAME 的同样认不出：交给作品站的名字由这里保证合写法 */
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
    !WORK_NAME.test(key.name) ||
    typeof key.version !== 'string'
  ) {
    throw new Error('作品选择已失效，请刷新页面');
  }
  return key as WorkKey;
}

export function managedSite(entries: Entries, id: string) {
  const matches = entries().filter(entry => entry.id === id);
  const site = matches.length === 1 ? matches[0].use : undefined;
  return site && { site, management: site.management };
}

export function checkedSite(entries: Entries, id: string, identity: string, message: string) {
  const target = managedSite(entries, id);
  if (!target || target.management.identity !== identity) throw new Error(message);
  return target;
}

function destinationOf(entries: Entries, key: WorkKey) {
  return checkedSite(entries, key.destination, key.identity, '目的地已改变，请刷新页面后重新选择').management;
}

/** 作品管理入口。传入实时的服务提供者列表，不缓存目的地或其业务句柄。 */
export function registerWorksPage(webui: BoundWebui, entries: Entries, preferred: Preferred): void {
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
          const current = await destinationOf(entries, key).get(key.name);
          if (!current || current.version !== key.version) throw new Error('作品版本已变化，请刷新页面后重新选择');
          await destinationOf(entries, key).unpublish(key.name, key.version);
          page.invalidate('works');
          return t('unpublished', { name: key.name, url: current.url });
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
          listDestinations(entries(), preferred()).map(item => ({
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
          const managed = providers.map(entry => ({ entry, management: entry.use.management }));
          const lists = await Promise.allSettled(managed.map(({ management }) => management.list()));
          return lists.flatMap<TableRow>((result, index) => {
            const { entry, management } = managed[index];
            if (result.status === 'rejected')
              return [
                {
                  id: `error:${entry.id}`,
                  name: t('readFailed', {
                    reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
                  }),
                  destination: destinationLabel(entry),
                  version: '',
                  updatedAt: '',
                  url: '',
                  canUnpublish: false,
                },
              ];
            return result.value.map(work => ({
              id: workKey(entry.id, management.identity, work),
              name: work.name,
              destination: destinationLabel(entry),
              version: work.version,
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
