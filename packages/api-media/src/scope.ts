// ============================================================
// scope.ts — 附件判据：一次调用能取哪些会话附件
//
// 只认会话附件目录（`attachments:/<会话目录>/`）里的：按目录名反查会话，本会话树的与调用所在会话历史里系统记下的能取，别的会话
// （含与本会话树撞名的）交还给调用方判；不在会话附件目录下的存储地址一律不能取（本机文件用真实路径，经触及判）。第一方的判据是
// attachmentScopeOf：别的会话的换成会话管理的取用判定（api-session-manager 的 accessOf）；发附件、看图的工具把交还的判定交给
// 工具调用上下文的 approveFor；回复里的媒体标记与取文件不出卡，只认对这一轮的人在范围内的（api-authority 的 withinScope）或这一轮
// 是 owner 的，取文件另按普通门槛。界面下载句柄不读历史，读者是 owner，按 attachmentForOwner 判。
//
// 判据按目录约定判归属，不是隔离：同一个根里的符号链接，或能往本会话目录写文件的工具，都能把别处的附件伪装成本会话的。会话
// 目录名取自 session-attachments 的 sessionDirName，换法有损（见它的说明）：反查会话的目录名按大小写折叠比（大小写不敏感的卷上
// 读到的是同一个目录），几个会话落进同一个目录时，本会话树以外的每个都要过取用判定，与本会话树撞名也一样。
// ============================================================

import { type AccessVerdict, accessOf, rootSessionOf, type SessionManagerService } from '@aalis/api-session-manager';
import { isHostAbsolutePath, isStorageUri, isWebUrl, parseStorageUri } from '@aalis/api-storage';
import type { ServiceSelection } from '@aalis/core';
import { type ArchivedAttachment, type Message, WellKnownMetadataKeys } from '@aalis/schema-message';
import { ATTACHMENTS_ROOT, sessionDirName } from './session-attachments.js';

/** 一次调用：所在的会话 */
export interface AttachmentScopeCall {
  readonly sessionId: string;
}

/** 判据要的几样，由调用方按这一次调用给 */
export interface AttachmentScopeDeps {
  /** 会话表：会话管理在场才给，判会话树与按目录名反查会话；不给时只认调用所在会话，别的会话的附件一律不能取 */
  sessions?: Pick<SessionManagerService, 'getSession' | 'listSessions'>;
  /** 某会话最近的历史（第一方取 200 条）：记忆不在时为空 */
  history: (sessionId: string) => Promise<readonly Message[]>;
}

/** 会话管理的选择：在场与取用 */
type Sessions = Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>;

/** 目录名的大小写折叠：只差大小写、或折叠后相同（如 `ſ` 与 `s`）的写法在大小写不敏感的卷上是同一个目录 */
const fold = (name: string) => name.toUpperCase().toLowerCase();

/**
 * 附件地址规整成可比的形态：网址（api-storage 的 isWebUrl：http、https，协议名不分大小写）原样；存储地址规整（消 `.`、
 * `..`）；其余不是网址也不是存储地址的（相对路径、本机路径含盘符路径、`file://`、data URI，以及带反斜杠的：有的系统按
 * 目录分隔解析它）没有。`base64://…` 按根名 base64 的存储地址交出，不在会话附件目录下，取不了
 */
export function attachmentRef(input: string): string | undefined {
  const s = input.trim();
  if (isWebUrl(s)) return s;
  if (s.includes('\\') || isHostAbsolutePath(s) || !isStorageUri(s)) return undefined;
  const { root, segments } = parseStorageUri(s);
  return `${root}:/${segments.join('/')}`;
}

/**
 * 历史里系统记下的附件引用（经 {@link attachmentRef} 规整）：入站附件清单（metadata 的 Attachments 各项的 ref）与发出的附件
 * （SentRef）。不读正文里的占位符：群友能打出伪造的
 */
export function historyAttachmentRefs(messages: readonly Message[]): string[] {
  const refs: string[] = [];
  for (const { metadata } of messages) {
    const attachments = metadata?.[WellKnownMetadataKeys.Attachments];
    const raws = [
      ...(Array.isArray(attachments) ? attachments.map(a => (a as ArchivedAttachment | null)?.ref) : []),
      metadata?.[WellKnownMetadataKeys.SentRef],
    ];
    for (const raw of raws) {
      const ref = typeof raw === 'string' ? attachmentRef(raw) : undefined;
      if (ref) refs.push(ref);
    }
  }
  return refs;
}

/**
 * 规整后的地址 uri 在哪个会话的附件目录里：按目录名在本会话树（根会话加它的全部子会话）与会话表里反查（按大小写折叠比，几个
 * 会话撞同一个目录时取并集）。mine 是本会话树里有没有，others 是本会话树以外的；不是会话附件目录（`attachments:/<目录>/…`）
 * 下的地址没有
 */
function ownersOf(
  uri: string,
  sessionId: string,
  sessions: AttachmentScopeDeps['sessions'],
): { mine: boolean; others: string[] } | undefined {
  if (!isStorageUri(uri)) return undefined;
  const { root, segments } = parseStorageUri(uri);
  if (root !== ATTACHMENTS_ROOT || segments.length < 2) return undefined;
  const dir = fold(segments[0]);
  const tree = sessionTree(sessionId, sessions);
  const named = (id: string) => fold(sessionDirName(id)) === dir;
  return {
    mine: [...tree].some(named),
    others: (sessions?.listSessions() ?? []).map(({ id }) => id).filter(id => !tree.has(id) && named(id)),
  };
}

/**
 * 这次调用能不能取 target（存储地址，判据先按 {@link attachmentRef} 规整，调用方读规整后的那个）：能取时交还还要过取用判定的会话
 *（没有的是空列表），不能取时没有。只认会话附件目录（`attachments:/<目录>/`）里的，按目录名反查会话（见 ownersOf）：
 * 1. 反查出的会话都在本会话树里，或等于调用所在会话历史里系统记下的引用（{@link historyAttachmentRefs}）：能取，没有要判的。先比
 *    目录，不中再读历史；
 * 2. 反查出本会话树以外的会话（与本会话树撞名的也算）：交还这些会话，都要过取用判定，本会话树的不交；一个会话都反查不到时不能。
 *
 * 不在会话附件目录下的不能，调用所在会话历史里记过的也一样。附件目录按整棵会话树（子任务里能用发起它的群里的图），历史只取
 * 调用所在会话
 */
export async function attachmentInScope(
  target: string,
  call: AttachmentScopeCall,
  deps: AttachmentScopeDeps,
): Promise<readonly string[] | undefined> {
  const uri = attachmentRef(target);
  const owners = uri && ownersOf(uri, call.sessionId, deps.sessions);
  if (!uri || !owners) return undefined;
  if (owners.mine && owners.others.length === 0) return [];
  if (historyAttachmentRefs(await deps.history(call.sessionId)).includes(uri)) return [];
  return owners.others.length > 0 ? owners.others : undefined;
}

/**
 * 第一方的判据：交出这次调用判 target 的函数（{@link attachmentInScope}）。能取时交还要过的取用判定：别的会话的附件每个候选换成
 * 会话管理的取用判定（accessOf，当前会话是调用所在会话），不看身份；不能取时没有。工具把交还的判定交给工具调用上下文的
 * approveFor；回复里的标记只认全部对这一轮的人在范围内的，或这一轮是 owner 的
 */
export function attachmentScopeOf(
  call: AttachmentScopeCall,
  services: { sessionManager: Sessions; history: AttachmentScopeDeps['history'] },
): (target: string) => Promise<readonly AccessVerdict[] | undefined> {
  const { sessionManager, history } = services;
  const deps: AttachmentScopeDeps = { sessions: sessionManager.present ? sessionManager.use : undefined, history };
  return async target =>
    (await attachmentInScope(target, call, deps))?.map(id => accessOf(sessionManager, call.sessionId, id, 'read'));
}

/**
 * owner 在这个会话里能不能取会话附件 target，给 owner 的界面签发下载句柄时判：按目录名反查出的会话（见 ownersOf）要么在本会话
 * 树里，要么经会话管理的取用判定（accessOf）判得出来历；owner 取得到判得出来历的任何会话的东西，不看在不在范围内。本会话树以外的
 * 每个都要判得出，一个都反查不到时不能。不读历史（签发是同步的），不是会话附件目录下的地址回 false
 */
export function attachmentForOwner(target: string, sessionId: string, sessionManager: Sessions): boolean {
  const uri = attachmentRef(target);
  const owners = uri && ownersOf(uri, sessionId, sessionManager.present ? sessionManager.use : undefined);
  if (!owners || (!owners.mine && owners.others.length === 0)) return false;
  return owners.others.every(id => accessOf(sessionManager, sessionId, id, 'read').ok);
}

/** 会话树的全部会话 id：根会话与它的全部子会话，连同调用所在的会话；会话管理不在时只有它自己 */
function sessionTree(sessionId: string, sessions: AttachmentScopeDeps['sessions']): Set<string> {
  const tree = new Set<string>();
  const lookup = (id: string) => sessions?.getSession(id);
  const root = rootSessionOf(lookup(sessionId), lookup);
  const pending = root ? [root.id] : [];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (tree.has(id)) continue;
    tree.add(id);
    pending.push(...(lookup(id)?.children ?? []));
  }
  return tree.add(sessionId);
}
