import { destinationLabel, listDestinations, type PublishedWork, WORK_NAME, type WorksSite } from '@aalis/api-publish';
import type { BoundWebui, TableRow } from '@aalis/api-webui';
import type { ProviderEntry } from '@aalis/core';
import { TextError, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

export type Entries = () => readonly ProviderEntry<WorksSite>[];
export type Preferred = () => readonly (string | undefined)[];
type WorkKey = { destination: string; identity: string; name: string; version: string };

function workKey(destination: string, identity: string, work: PublishedWork): string {
  return JSON.stringify({ destination, identity, name: work.name, version: work.version } satisfies WorkKey);
}

/** 解析请求带来的行键；作品名不合 WORK_NAME 的同样认不出：交给作品站的名字由这里保证合写法 */
function parseKey(value: string): WorkKey {
  let key: Partial<WorkKey> | undefined;
  try {
    key = JSON.parse(value);
  } catch {}
  if (
    !key ||
    typeof key.destination !== 'string' ||
    typeof key.identity !== 'string' ||
    typeof key.name !== 'string' ||
    !WORK_NAME.test(key.name) ||
    typeof key.version !== 'string'
  ) {
    throw new TextError(t('selectionStale'));
  }
  return key as WorkKey;
}

export function managedSite(entries: Entries, id: string) {
  const matches = entries().filter(entry => entry.id === id);
  const site = matches.length === 1 ? matches[0].use : undefined;
  return site && { site, management: site.management };
}

/** 目的地还在、身份没变才交回；否则抛 `failure` 给的错：作品页上的带文字对象，工具里的只给模型看 */
export function checkedSite(entries: Entries, id: string, identity: string, failure: () => Error) {
  const target = managedSite(entries, id);
  if (!target || target.management.identity !== identity) throw failure();
  return target;
}

function destinationOf(entries: Entries, key: WorkKey) {
  return checkedSite(entries, key.destination, key.identity, () => new TextError(t('destinationStale'))).management;
}

/** 作品管理入口。传入实时的服务提供者列表，不缓存目的地或其业务句柄。takeDown 把下线排进这件作品的改动里，随后删掉主人记录 */
export function registerWorksPage(
  webui: BoundWebui,
  entries: Entries,
  preferred: Preferred,
  takeDown: (identity: string, name: string, unpublish: () => Promise<void>) => Promise<void>,
): void {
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
          if (!current || current.version !== key.version) throw new TextError(t('versionStale'));
          await takeDown(key.identity, key.name, () => destinationOf(entries, key).unpublish(key.name, key.version));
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
          { key: 'selected', label: t('selectedColumn') },
        ],
        data: () =>
          listDestinations(entries(), preferred()).map(item => ({
            id: item.id,
            label: item.label,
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
              if (!work) throw new TextError(t('workGone'));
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
          const managed = entries().map(entry => ({ entry, management: entry.use.management }));
          const lists = await Promise.allSettled(managed.map(({ management }) => management.list()));
          return lists.flatMap<TableRow>((r, index) => {
            if (r.status === 'fulfilled' && r.value.length === 0) return [];
            const { entry, management } = managed[index];
            const destination = destinationLabel(entry);
            if (r.status === 'rejected')
              return [
                {
                  id: `error:${entry.id}`,
                  name: t('readFailed', { reason: textOf(r.reason) }),
                  destination,
                  version: '',
                  updatedAt: '',
                  url: '',
                  canUnpublish: false,
                },
              ];
            return r.value.map(work => ({
              id: workKey(entry.id, management.identity, work),
              name: work.name,
              destination,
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
