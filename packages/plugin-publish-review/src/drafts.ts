// ============================================================
// drafts.ts — 稿子：准备发布的一件作品的固定副本，备好之后内容不再变，发的、预览的都是它
//
// 一份稿子是私有目录里的一个目录 drafts/<编号>/：文件按写下的先后存成 0、1、2……（从浏览器分片传来的一片一个），draft.json
// 记各是哪个路径的，连同作品名、目的地、备稿时的线上版本、谁备的与什么时候。路径只写在 draft.json 里、不当磁盘上的文件名：
// 不分大小写的盘上 A.js 与 a.js 不会互相盖掉，预览里的网页写的路径也碰不到磁盘。
// draft.json 最后写、最先删：没有它的目录是没备完或没删完的（写、删到一半出错，进程中断），不算稿子，下次列稿子时删掉。
// ============================================================

import type { UserIdentity } from '@aalis/api-authority';
import { isStorageNotFound, type PluginDirStorage } from '@aalis/api-storage';
import { TextError } from '@aalis/schema-i18n';
import { sameIdentity } from '@aalis/schema-message';
import { t } from './texts.js';

/** 最多留这么多份 */
export const MAX_DRAFTS = 20;
/** 这么多天没发的删掉 */
export const DRAFT_KEEP_DAYS = 7;
export const DRAFT_KEEP_MS = DRAFT_KEEP_DAYS * 24 * 60 * 60_000;
const ROOT = 'drafts';
/** 编号只由宿主生成：写成别样的（带 ../、别处的路径）都不是稿子，不拿去拼路径 */
const DRAFT_ID = /^[0-9a-f]{12}$/;

/** 备的是什么：作品名、目的地（登记 ID 与它的站点身份）、备稿时的线上版本（没有这件作品时为 null）、谁备的 */
export interface DraftHead {
  readonly name: string;
  readonly destination: string;
  readonly identity: string;
  readonly version: string | null;
  readonly people: readonly UserIdentity[];
}

export interface Draft extends DraftHead {
  readonly id: string;
  /** 什么时候备好的，毫秒时间戳 */
  readonly at: number;
  readonly files: readonly DraftFile[];
}

/** 稿子里的一个文件：parts 是它的字节依次存在哪几个编号里 */
interface DraftFile {
  readonly path: string;
  size: number;
  readonly parts: number[];
}

/** 正在备的一份：备完 commit，备不成 discard */
export interface DraftBuild {
  /** 写一段字节；同一个路径再写接在后面 */
  add(path: string, bytes: Uint8Array): Promise<void>;
  /** 写完了：成为一份稿子，换掉同一批人对同一个目的地备的同名作品 */
  commit(): Promise<Draft>;
  discard(): Promise<void>;
}

const samePeople = (a: readonly UserIdentity[], b: readonly UserIdentity[]) =>
  a.length === b.length && a.every(who => b.some(other => sameIdentity(who, other)));

const gone = (id: string) => new TextError(t('draftGone', { id }));

/**
 * own 是插件的私有目录；signal 在这次激活开始关闭时断开；changed 在稿子多了、少了时调；warn 记哪一份没删掉与原因
 */
export function createDraftStore(
  own: PluginDirStorage,
  signal: AbortSignal,
  changed: () => void,
  warn: (message: string) => void,
) {
  /** 正在备的编号：它们还没有 draft.json，列稿子时不当成剩下的半份删掉 */
  const building = new Set<string>();
  const dirOf = (id: string) => `${ROOT}/${id}`;

  /** 读一份；没有、没备完或过了期的为 undefined */
  async function get(id: string): Promise<Draft | undefined> {
    if (!DRAFT_ID.test(id)) return undefined;
    try {
      const draft = JSON.parse(String(await own.readFile(`${dirOf(id)}/draft.json`, 'utf8'))) as Draft;
      return Date.now() - draft.at < DRAFT_KEEP_MS ? draft : undefined;
    } catch (err) {
      if (isStorageNotFound(err) || err instanceof SyntaxError) return undefined;
      throw err;
    }
  }

  /** 读一份；没有的抛错 */
  async function live(id: string): Promise<Draft> {
    const draft = await get(id);
    if (!draft) throw gone(id);
    return draft;
  }

  /** 删一份；已经不在的照样算删掉。先删 draft.json：删到一半出错，剩下的也不再是稿子，下次列稿子时接着删 */
  async function remove(id: string): Promise<void> {
    for (const path of [`${dirOf(id)}/draft.json`, dirOf(id)])
      await own.delete(path).catch(err => {
        if (!isStorageNotFound(err)) throw err;
      });
    changed();
  }

  /** 顺手删一份：删不掉只记 warn，不耽误手上的事 */
  const sweep = (id: string) =>
    remove(id).catch(err => warn(`稿子 ${id} 没有删掉：${err instanceof Error ? err.message : String(err)}`));

  /**
   * 全部稿子，新的在前；过了期的、没备完与没删完的顺手删掉。这次激活关了之后才走到这里的（关之前在等作品站回应）不删：building 只
   * 记这次激活正在备的，再起来的那一次正在备的在它看来也是没备完的
   */
  async function list(): Promise<Draft[]> {
    const { entries } = await own.list(ROOT).catch(err => {
      if (isStorageNotFound(err)) return { entries: [] };
      throw err;
    });
    const drafts: Draft[] = [];
    for (const { name: id } of entries) {
      // 不是编号的（如系统写的 .DS_Store）不碰；先看是不是正在备的再读：读的那一会儿它可能刚好备完
      if (!DRAFT_ID.test(id) || building.has(id)) continue;
      const draft = await get(id);
      if (draft) drafts.push(draft);
      else if (!signal.aborted) await sweep(id);
    }
    return drafts.sort((a, b) => b.at - a.at);
  }

  /** 备好 head 之后要换掉的旧稿子；换掉之后仍满着的抛错 */
  async function replacedBy(head: DraftHead): Promise<Draft[]> {
    const drafts = await list();
    const replaced = drafts.filter(
      draft =>
        draft.name === head.name && draft.destination === head.destination && samePeople(draft.people, head.people),
    );
    if (drafts.length - replaced.length >= MAX_DRAFTS) throw new TextError(t('draftsFull', { max: MAX_DRAFTS }));
    return replaced;
  }

  /** 依次成稿：几份同时备完时各自数得到前一份 */
  let committing: Promise<unknown> = Promise.resolve();

  return {
    get,
    live,
    list,
    remove,
    sweep,

    /** 稿子里这个路径的字节；没有这个文件时为 undefined，稿子这时已被换掉、丢掉的抛错 */
    async read(draft: Draft, path: string): Promise<Buffer | undefined> {
      const file = draft.files.find(item => item.path === path);
      if (!file) return undefined;
      const parts: Uint8Array[] = [];
      try {
        for (const part of file.parts) parts.push((await own.readFile(`${dirOf(draft.id)}/${part}`)) as Uint8Array);
      } catch (err) {
        throw isStorageNotFound(err) ? gone(draft.id) : err;
      }
      return Buffer.concat(parts);
    },

    /** 开始备一份；已经满了的当即抛错，免得读完、传完才知道 */
    async begin(head: DraftHead): Promise<DraftBuild> {
      await replacedBy(head);
      const id = crypto.randomUUID().slice(-12);
      const files = new Map<string, DraftFile>();
      let parts = 0;
      // 一次写一段；有一段没写成，之后的与 commit 都跟着失败
      let written: Promise<void> = Promise.resolve();
      return {
        add(path, bytes) {
          building.add(id);
          const file = files.get(path) ?? { path, size: 0, parts: [] };
          files.set(path, file);
          const part = parts++;
          file.parts.push(part);
          file.size += bytes.length;
          written = written.then(() => own.writeFile(`${dirOf(id)}/${part}`, bytes));
          return written;
        },
        commit() {
          const run = committing.then(async () => {
            await written;
            const replaced = await replacedBy(head);
            const draft: Draft = { ...head, id, at: Date.now(), files: [...files.values()] };
            await own.writeFile(`${dirOf(id)}/draft.json`, JSON.stringify(draft));
            building.delete(id);
            for (const old of replaced) await sweep(old.id);
            changed();
            return draft;
          });
          committing = run.catch(() => {});
          return run;
        },
        async discard() {
          await written.catch(() => {});
          await sweep(id);
          building.delete(id);
        },
      };
    },
  };
}

export type DraftStore = ReturnType<typeof createDraftStore>;
