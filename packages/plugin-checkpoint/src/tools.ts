// ════════════════════════════════════════════════════════════
// 给模型的两个工具：看一个文件的旧版本（file_versions），把它恢复成其中一份（file_restore）。
//
// 列出按给的路径的读判定；用其中一份另判留下它的会话（同读别的会话），恢复再加写，一起交，在同一张卡上。记录里的别的路径读不得的
// 一概不写出来，卡上也不写：当时在那里的那一份不给。会话 id 与对方说过的话只写范围内的会话的。
// ════════════════════════════════════════════════════════════

import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import type { Judgment } from '@aalis/api-authority';
import { fitPage, largestFitting } from '@aalis/api-llm';
import type { MemoryService } from '@aalis/api-memory';
import type { ReachCredential, ReachRequest } from '@aalis/api-reach';
import { type AccessVerdict, accessOf, type SessionManagerService } from '@aalis/api-session-manager';
import { type LocalFiles, type LocalItem, localCall } from '@aalis/api-storage';
import type { BoundTools, ToolCallContext } from '@aalis/api-tools';
import type { ServiceSelection } from '@aalis/core';
import {
  type ArchivedForward,
  buildAttachmentRefMatcher,
  formatTimeLabel,
  type Message,
  parseAttachmentRefs,
  readableMentions,
  WellKnownMetadataKeys,
  withForwards,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { isInside, look, type PathState } from './path-state.js';
import type { CheckpointServiceImpl } from './service.js';
import {
  assertListed,
  type Backup,
  backupBy,
  type ChangeRecord,
  distinct,
  isChanged,
  lineage,
  NO_VERSION,
} from './versions.js';

interface ToolDeps {
  service: CheckpointServiceImpl;
  /** 签发凭据与开本机文件视图的两项服务 */
  local: Parameters<typeof localCall>[0];
  memory: Pick<ServiceSelection<MemoryService>, 'use'>;
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>;
  /** 数据目录的 tmp 的真实路径，各会话的临时区在它下面 */
  tmpDir: string;
}

/** 与文件工具同一套门槛：范围内 0 级起可用、不问，范围外只限 owner、一律要确认 */
const POLICY = { level: 'owner', inScope: 0, confirm: false } as const;
/** 每页至多列这么多份 */
const PAGE = 20;
/** 没有能用的旧版本时，至多给这么多个附近另有旧版本的 */
const NEARBY = 10;
/** 换掉它的那一轮说的话至多写这么多个字 */
const ASKED_CHARS = 60;
/** 调用方没给上限时，一次至多给这么多 token 的内容 */
const RESULT_TOKENS = 20_000;

const HONEST = '照实告诉对方恢复不了，有 git 的可以看提交过的；要重写一份，先说明是重写的，不是恢复。';
const UNREAD = '有的旧版本记录读不出，原因在日志里：没列出来的说不准有没有，照实告诉对方。';
const CHANGED =
  '与最近一次记下的改动之后不一样：有人手改过、被命令改过、在网页上撤销过回滚，或那次改动没有记录（改它的会话已经删了、不留备份）';
/** 最近一次改动的那一轮还没结束的，随目录移走之后还没单独动过的，改之前那一份没有备份的（如太大） */
const UNSURE = '说不准有没有被手改过：最近一次改动之后的样子没有记下';
const LINK = '现在在那里的是链接';
/** 读不得的路径换成的话 */
const ELSEWHERE = '在别处时（这里读不得那个路径）';
const HIDDEN = '这一份当时在别处，这里读不得那个路径，看不了也恢复不了。对方知道它原来在哪的，path 写那个路径再来';

const label = (at: number) => formatTimeLabel(at, Date.now());

/** 回给模型的一份旧版本：from 到 to 是这份内容在用的时间 */
const aboutOf = ({ id, at, saved, moved }: Backup) => ({
  version: id,
  from: label(Date.parse(saved.mtime)),
  to: moved ? '改名或移动之后还在用，用到什么时候说不准' : label(at),
  size: saved.size,
});

/** 有没有能用的 */
const hasBackup = (versions: ReturnType<typeof distinct>) => versions.some(each => 'saved' in each);

/** 一条输入里发言人自己写的话：存档另记了的用那一份（引用与附件的描述不在里面），附件与转发的占位去掉，@ 写成名字 */
function spokenIn({ content, metadata }: Message): string {
  const { SpokenContent, Forwards } = WellKnownMetadataKeys;
  const spoken = metadata?.[SpokenContent];
  const forwards = metadata?.[Forwards] as readonly ArchivedForward[] | undefined;
  const said = withForwards(
    readableMentions(typeof spoken === 'string' ? spoken : (content ?? '')),
    forwards?.map(({ id }) => ({ id, content: '' })),
  );
  return parseAttachmentRefs(said).reduce(
    (rest, { kind, ref }) => rest.replace(buildAttachmentRefMatcher(kind, ref), ''),
    said,
  );
}

/** 一份旧版本的内容，从 startLine 到 endLine：整个结果不超过 maxTokens 个 token，给到放得下的最后一整行，写明从哪接着看 */
function contentOf(
  path: string,
  version: Backup,
  data: Buffer,
  { startLine = 1, endLine = Number.POSITIVE_INFINITY }: { startLine?: number; endLine?: number },
  maxTokens: number,
): Record<string, unknown> {
  const about = aboutOf(version);
  if (!isUtf8(data) || data.includes(0)) {
    const { version: id, size } = about;
    return { path, version: id, size, note: '不是文本，看不了内容；能用 file_restore 整份恢复' };
  }
  // 行的算法同 file_read：\n 与 \r\n 都算换行，结尾的换行不算多一行
  const lines = data.toString('utf-8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const totalLines = lines.length;
  const start = Math.max(1, startLine);
  if (start > Math.max(1, totalLines)) throw new Error(`这一份只有 ${totalLines} 行`);
  const wanted = lines.slice(start - 1, Math.max(start, endLine));
  const part = (given: readonly string[], next?: string) => {
    const content = given.map((line, i) => `${start + i}\t${line}`).join('\n');
    return { path, ...about, content, startLine: start, endLine: start + given.length - 1, totalLines, next };
  };
  const whole = (n: number) =>
    part(wanted.slice(0, n), n < wanted.length ? `没给完，startLine 写 ${start + n} 接着看` : undefined);
  const given = largestFitting(0, wanted.length, whole, maxTokens);
  if (given.content !== '' || wanted.length === 0) return given;
  const [first] = wanted;
  const head = (chars: number) => {
    const text = truncateChars(first, chars);
    const rest = wanted.length > 1 ? `；后面的 startLine 写 ${start + 1} 接着看` : '';
    return part([text], `第 ${start} 行太长，只给了开头 ${text.length} 个字${rest}`);
  };
  return largestFitting(0, first.length, head, maxTokens);
}

export function registerVersionTools(
  tools: BoundTools,
  { service, local, memory, sessionManager, tmpDir }: ToolDeps,
): void {
  /** 开始一次调用：path 是给的路径 */
  async function begin(given: string, callCtx: ToolCallContext) {
    const origin: Judgment[] = [];
    const { credential, open } = await localCall(local, {
      ...callCtx,
      approveFor: judgments => callCtx.approveFor([...origin, ...judgments]),
    });
    const path = credential.at(given);
    /** 给的路径的真实路径，此刻读不得的没有；现在在那里的是链接时不跟随 */
    const landed = () => credential.permitted('read', path, true);
    return {
      credential,
      path,
      landed,
      /** 读给的路径与 more 一起交判定，用旧版本 from 的连同留下它的会话；过了交回本机文件视图与真实路径 */
      async open(more: readonly ReachRequest[] = [], from?: Backup) {
        if (from) {
          const verdict = accessTo(from.record, callCtx);
          const ask = `用别的会话在 ${label(from.at)} 留下的旧版本`;
          origin.push(verdict.ok && !verdict.inRange ? { ...verdict, ask } : verdict);
        }
        const view = await open([{ effect: 'read', path, whole: true }, ...more]);
        const real = await landed();
        if (real === undefined) throw new Error(`${path} 刚变成读不得的了`);
        return { view, real };
      },
    };
  }

  const accessTo = ({ sessionId }: ChangeRecord, callCtx: ToolCallContext): AccessVerdict =>
    accessOf(sessionManager, callCtx.sessionId, sessionId, 'read');

  /**
   * 当时在读不得的别处的那一份用不了，回的话。在临时区里的写那个路径也恢复不了（那里的不留备份），要到临时区是它的那个会话里。写得出是哪个
   * 的只有留下它的会话自己的临时区（tmp/sessions/<会话 id 的十六进制>）：别的可能是它从另一个会话那里挪出来的
   */
  function hidden({ path, record }: Backup, callCtx: ToolCallContext): string {
    if (!isInside(tmpDir, path)) return HIDDEN;
    const verdict = accessTo(record, callCtx);
    const { sessionId } = record;
    const isOwn = isInside(join(tmpDir, 'sessions', Buffer.from(sessionId).toString('hex')), path);
    const whose = verdict.ok && verdict.inRange && isOwn ? `会话 ${sessionId} ` : '别的会话';
    return `这一份当时在${whose}的临时区里，这里看不了也恢复不了，要到那个会话里恢复`;
  }

  /**
   * 读给的路径、more 与用版本号是 id 的那一份交判定，过了交回那一份与真实路径。用不了的抛错：不是这个路径的旧版本，或当时在读不得的
   * 别处（不说在哪）。看得出的当场回，不为它出卡：读给的路径要批的，批过才知道真实路径
   */
  async function take(
    id: string,
    { credential, landed, open }: Awaited<ReturnType<typeof begin>>,
    callCtx: ToolCallContext,
    more?: readonly ReachRequest[],
  ) {
    const changes = await service.history();
    const version = backupBy(changes, id);
    const check = async (path: string) => {
      assertListed(lineage(changes, path), version);
      // 当时就在给的路径上的，读它已经判过
      if (!(await credential.permitted('read', version.path, true))) throw new Error(hidden(version, callCtx));
    };
    const known = await landed();
    if (known !== undefined) await check(known);
    const { real } = await open(more, version);
    await check(real);
    return { path: real, version };
  }

  /** 换掉一份内容的是哪个会话、那一轮说了什么：说的话只写范围内的会话的，记忆里删掉了的没有 */
  async function by(record: ChangeRecord, callCtx: ToolCallContext) {
    const { sessionId, messages } = record;
    const verdict = accessTo(record, callCtx);
    if (!verdict.ok) return { session: '别的会话（判不出来历，看不了内容也恢复不了）' };
    if (!verdict.inRange) return { session: '别的会话（看内容、恢复要 owner 批）' };
    let asked = '';
    // 收下的几条排在前面，到第一条不是的为止；够长了就不再取
    for (const at of messages) {
      if (asked.length > ASKED_CHARS) break;
      const said = await memory.use.getMessagesBySessionRange(sessionId, at, at);
      const input = said.find(({ role }) => role === 'user');
      if (!input) break;
      asked = `${asked} ${spokenIn(input)}`.replace(/\s+/g, ' ').trim();
    }
    return {
      asked: truncateChars(asked, ASKED_CHARS, '…') || undefined,
      session: sessionId === callCtx.sessionId ? undefined : sessionId,
    };
  }

  async function list(
    view: LocalFiles,
    path: string,
    offset: number,
    credential: ReachCredential,
    callCtx: ToolCallContext,
  ) {
    const changes = await service.history();
    const { versions, movedTo, after, near, versionsAt } = lineage(changes, path);
    const now = await look(view, path);
    const readable = (at: string) => credential.permitted('read', at, true);
    // 移到的地方读不得的，不说在那里
    const moved = !now && movedTo && (await readable(movedTo.path)) ? movedTo : undefined;
    const there = moved && !moved.gone ? await look(view, moved.path).catch(() => undefined) : undefined;
    // 改名、搬家时备份的就是现在这一份，不算旧版本
    const rows = distinct(versions, now ?? there);

    const shown = await Promise.all(
      rows.slice(offset, offset + PAGE).map(async each => ({
        ...('saved' in each
          ? { ...aboutOf(each), ...(await by(each.record, callCtx)) }
          : { to: label(each.at), none: each.none }),
        path: each.path === path ? undefined : (await readable(each.path)) ? each.path : ELSEWHERE,
      })),
    );

    const nearby: string[] = [];
    if (!hasBackup(rows))
      for (const group of near()) {
        if (nearby.length > 0) break;
        for (const at of group) {
          if (nearby.length === NEARBY) break;
          if (!(await readable(at))) continue;
          if (hasBackup(distinct(versionsAt(at), await look(view, at).catch(() => undefined)))) nearby.push(at);
        }
      }
    // 链接指到的地方：读不得的、解析不出的不说
    const target =
      now?.link === undefined ? undefined : await credential.permitted('read', path).catch(() => undefined);

    const about = {
      now: target ? `${LINK}，指到 ${target}` : await describe(view, now, after, versions.length > 0),
      movedTo: there || moved?.more ? moved?.path : undefined,
      nearby: nearby.length > 0 ? nearby : undefined,
      note: [
        hasBackup(rows)
          ? `from 到 to 是这份内容在用的时间，asked 是换掉它、给它改名的那一轮对方说的话。「昨天那版」指昨天最后在用的那一份。${service.unread ? UNREAD : ''}`
          : noneOf(rows.length, path, [
              ...(target ? ['要链接指到的那个文件的，path 写 now 里的那个路径；'] : []),
              ...(nearby.length > 0 ? ['nearby 里的有旧版本，看要的是不是其中一个；'] : []),
            ]),
        ...(there ? ['文件现在在 movedTo，要改它就把 path 写成它；照旧名恢复会另建一份。'] : []),
        ...(!there && moved?.more
          ? ['文件改名之后又改过，最后在 movedTo，现在也不在那里了：改名之后的旧版本，把 path 写成 movedTo 来列。']
          : []),
      ].join(''),
    };
    return fitPage(rows, { offset, limit: PAGE, maxTokens: callCtx.resultMaxTokens }, ({ length }, paging) => ({
      path,
      ...about,
      ...paging,
      versions: shown.slice(0, length),
    }));
  }

  /** 现在在那里的是什么；known 为这个路径有过记录 */
  async function describe(view: LocalFiles, now: LocalItem | undefined, after: PathState | undefined, known: boolean) {
    if (!now) return known ? '没有这个文件了' : '没有这个文件';
    if (now.link !== undefined) return LINK;
    if (now.isDirectory) return '现在在那里的是目录';
    const about = { size: now.size, modified: label(Date.parse(now.mtime)) };
    if (known && after === undefined) return { ...about, changed: UNSURE };
    return { ...about, changed: (await isChanged(view, now.path, now, after)) ? CHANGED : undefined };
  }

  /** 能用的一份都没有：写明为什么；elsewhere 是还能到哪里找 */
  function noneOf(total: number, path: string, elsewhere: readonly string[]): string {
    const why = service.unsavable(path)?.none;
    const none =
      why === undefined
        ? '。只有用文件工具改、删、移动之前才留；命令改的、人手改的没有，超出保留数的、随会话删掉的已清理。'
        : `：${why}。`;
    const what = total > 0 ? '这几份都没有备份。' : service.unread ? '' : `这个文件没有留下旧版本${none}`;
    const others = elsewhere.length > 0 ? `${elsewhere.join('')}都不是的，` : '';
    return what + others + (service.unread ? UNREAD : HONEST);
  }

  const handler =
    <Args>(run: (args: Args, callCtx: ToolCallContext) => Promise<object | string>) =>
    async (args: Record<string, unknown>, callCtx: ToolCallContext): Promise<string> => {
      try {
        const result = await run(args as Args, callCtx);
        return typeof result === 'string' ? result : JSON.stringify(result);
      } catch (err) {
        const { message } = err as Error;
        return JSON.stringify({ error: message === NO_VERSION && service.unread ? UNREAD : message });
      }
    };

  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_versions',
        description:
          '看一个文件的旧版本。用文件工具改、删、移动文件之前都自动留了一份（一轮里改几遍的，只留第一遍之前的），这里列出这些备份：每一份是哪段时间里的内容（from 到 to）、' +
          '多大、换掉它的那一轮对方说了什么。要把文件改回去、还原、找回删掉的内容时先用它。不写 version 时列出，新的在前，' +
          '一页放不下时少给几份。翻页：下次调用传 offset = 上次结果的 next_offset，直到 has_more=false。' +
          '写了 version 给出那一份的内容，只想捡回其中一段时看它，再用 file_edit 补进去；整份恢复用 file_restore。' +
          '命令改的、人手改的没有备份，git 里提交过的用 git 找。',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: '哪个文件：绝对路径，或相对当前目录的路径。改过名的写原来的或现在的都行，删掉了的写原来的',
            },
            version: { type: 'string', description: '列出来的 version，原样写。写了就给出那一份的内容' },
            startLine: { type: 'integer', minimum: 1, description: '看内容时从哪一行起，默认 1' },
            endLine: { type: 'integer', minimum: 1, description: '看内容时到哪一行为止，默认到放得下的最后一行' },
            offset: { type: 'integer', minimum: 0, description: '列出时跳过前面多少份，默认 0，每页至多 20 份' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    policy: POLICY,
    touches: ['local:read', 'session:read'],
    parallel: true,
    handler: handler(
      async (
        args: { path: string; version?: string; startLine?: number; endLine?: number; offset?: number },
        callCtx,
      ) => {
        const call = await begin(args.path, callCtx);
        if (!args.version) {
          const { view, real } = await call.open();
          return list(view, real, Math.max(0, args.offset ?? 0), call.credential, callCtx);
        }
        const { path, version } = await take(args.version, call, callCtx);
        return contentOf(path, version, await service.read(version), args, callCtx.resultMaxTokens ?? RESULT_TOKENS);
      },
    ),
  });

  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_restore',
        description:
          '把一个文件恢复成 file_versions 列出的某一份旧版本，内容与权限位都回到那时候，二进制文件也行；删掉了的会建回来。' +
          '对方说改回去、还原、撤掉刚才的修改、要昨天那版时用它，不要凭上下文或记忆重写一份当作恢复。' +
          '恢复之前现在的内容会另存成一份旧版本，恢复错了再恢复那一份就行。' +
          '现在的内容存不下（太大、这个会话不记检查点）时不恢复，照实告诉对方。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '恢复到哪个文件：绝对路径，或相对当前目录的路径' },
            version: { type: 'string', description: 'file_versions 列出来的 version，原样写' },
          },
          required: ['path', 'version'],
          additionalProperties: false,
        },
      },
    },
    policy: POLICY,
    touches: ['local:read', 'local:write', 'session:read'],
    handler: handler(async (args: { path: string; version: string }, callCtx) => {
      const call = await begin(args.path, callCtx);
      // 存不下的先回，不为做不成的事出卡
      service.savable(call.path);
      const { version } = await take(args.version, call, callCtx, [{ effect: 'write', path: call.path }]);
      const { path, written, before, changed } = await service.restore(call.credential, call.path, version);
      if (!written) return { path, message: '现在就是这一份，没有改动' };
      return {
        path,
        restored: aboutOf(version),
        before,
        changed:
          before && changed
            ? `恢复前的内容${CHANGED}。那些改动也一起退掉了，告诉对方：它们在 before 那一份里，要就拿得回来`
            : undefined,
        message: before ? '已恢复。恢复前的内容存成了 before 这一份，要它就再恢复它。' : '已建回来。恢复前没有这个文件',
      };
    }),
  });
}
