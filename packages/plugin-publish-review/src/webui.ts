import {
  contentTypeOf,
  destinationLabel,
  listDestinations,
  type PublishedWork,
  WORK_NAME,
  type WorksSite,
} from '@aalis/api-publish';
import type { BoundWebui, PageHandle, TableRow } from '@aalis/api-webui';
import type { ProviderEntry } from '@aalis/core';
import { TextError, type TextRef, textOf } from '@aalis/schema-i18n';
import { identityKey } from '@aalis/schema-message';
import { DRAFT_KEEP_DAYS, DRAFT_KEEP_MS, type Draft, type DraftStore, MAX_DRAFTS } from './drafts.js';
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

/** 登记 ID 是 id 的那一个目的地；没有、或同一个 ID 有几个时为 undefined */
export function siteEntry(entries: Entries, id: string): ProviderEntry<WorksSite> | undefined {
  const matches = entries().filter(entry => entry.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

/** 目的地还在、身份没变才交回；否则抛 `failure` 给的错 */
export function checkedSite(entries: Entries, id: string, identity: string, failure: () => Error): WorksSite {
  const site = siteEntry(entries, id)?.use;
  if (site?.management.identity !== identity) throw failure();
  return site;
}

function destinationOf(entries: Entries, key: WorkKey) {
  return checkedSite(entries, key.destination, key.identity, () => new TextError(t('destinationStale'))).management;
}

/** 稿子在表格与详情里共用的几样：新建还是更新哪个版本、文件数与大小、谁备的 */
function draftFacts({ version, files, people }: Draft): { target: TextRef; size: TextRef; people: string[] } {
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  return {
    target: version === null ? t('draftCreate') : t('draftUpdate', { version }),
    size: t('draftSize', { count: files.length, size: Math.ceil(bytes / 1024) }),
    people: people.map(who => identityKey(who.platform, who.userId)),
  };
}

/**
 * 作品管理入口。传入实时的服务提供者列表，不缓存目的地或其业务句柄。takeDown 把下线排进这件作品的改动里，随后删掉主人记录；
 * publish 发一份稿子，与会话里的 site_publish 同一个函数；discard 丢掉一份，交回作品名
 */
export function registerWorksPage(
  webui: BoundWebui,
  entries: Entries,
  preferred: Preferred,
  takeDown: (identity: string, name: string, unpublish: () => Promise<void>) => Promise<void>,
  drafts: DraftStore,
  publish: (draft: string) => Promise<{ name: string; url: string }>,
  discard: (draft: string) => Promise<string>,
): PageHandle {
  /** 目的地的名称；这个目的地不在了时写它的 ID */
  const labelOf = (id: string) => {
    const entry = siteEntry(entries, id);
    return entry ? destinationLabel(entry) : id;
  };
  const page = webui.definePage({
    key: 'works',
    title: t('worksTitle'),
    icon: 'globe',
    placement: 'plugin',
    actions: {
      publishDraft: {
        label: t('publishLabel'),
        effect: 'destructive',
        confirm: t('publishConfirm'),
        row: true,
        async handler({ rowKey }) {
          const { name, url } = await publish(rowKey);
          return t('published', { name, url });
        },
      },
      discardDraft: {
        label: t('discardLabel'),
        effect: 'destructive',
        confirm: t('discardConfirm'),
        row: true,
        async handler({ rowKey }) {
          return t('discarded', { name: await discard(rowKey) });
        },
      },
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
        id: 'drafts',
        rowKey: 'id',
        label: t('draftsLabel'),
        description: t('draftsNote', { max: MAX_DRAFTS, days: DRAFT_KEEP_DAYS }),
        empty: t('draftsEmpty'),
        columns: [
          { key: 'name', label: t('work'), primary: true },
          { key: 'destination', label: t('destination'), primary: true },
          { key: 'target', label: t('draftTarget') },
          { key: 'size', label: t('draftFiles') },
          { key: 'people', label: t('draftPeople') },
          { key: 'at', label: t('draftAt'), kind: 'time' },
          { key: 'id', label: t('draftId'), kind: 'code' },
        ],
        rowActions: [{ action: 'publishDraft' }, { action: 'discardDraft' }],
        detail: [
          {
            type: 'info',
            id: 'draft-detail',
            async data({ rowKey }) {
              const draft = await drafts.live(rowKey);
              const { target, size, people } = draftFacts(draft);
              return [
                { label: t('work'), value: draft.name },
                { label: t('destination'), value: labelOf(draft.destination) },
                { label: t('destinationId'), value: draft.destination, kind: 'code' },
                { label: t('destinationIdentity'), value: draft.identity, kind: 'code' },
                { label: t('draftTarget'), value: target },
                { label: t('draftFiles'), value: size },
                { label: t('draftPeople'), value: people },
                { label: t('draftAt'), value: draft.at, kind: 'time' },
                { label: t('draftUntil'), value: draft.at + DRAFT_KEEP_MS, kind: 'time' },
                { label: t('draftId'), value: draft.id, kind: 'code' },
              ];
            },
          },
          { type: 'actions', actions: ['publishDraft', 'discardDraft'] },
          {
            type: 'webpage',
            id: 'draft-preview',
            label: t('previewLabel'),
            async file({ rowKey, path }) {
              const draft = await drafts.get(rowKey);
              const bytes = draft && (await drafts.read(draft, path));
              // 稿子里的文件备的时候都按能发的类型核过
              return bytes && { bytes, type: contentTypeOf(path) as string };
            },
          },
          {
            type: 'table',
            id: 'draft-files',
            rowKey: 'path',
            label: t('fileListLabel'),
            columns: [
              { key: 'path', label: t('filePath'), kind: 'code', primary: true },
              { key: 'size', label: t('fileSize'), primary: true },
            ],
            data: async ({ rowKey }) => (await drafts.live(rowKey)).files.map(({ path, size }) => ({ path, size })),
          },
        ],
        data: async () =>
          (await drafts.list()).map(draft => ({
            id: draft.id,
            name: draft.name,
            destination: labelOf(draft.destination),
            at: draft.at,
            ...draftFacts(draft),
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
  return page;
}
