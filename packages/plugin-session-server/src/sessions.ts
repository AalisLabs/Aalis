// ════════════════════════════════════════════════════════════
// 会话列表与会话的增删改：摘要、分区与分组、排序与分页、搜索、按组取与归档区；建、改名、归档与恢复、删除与批量，删之前列出
// 会一起停掉的（子会话与会话名下的事，按会话管理的 session:holdings 登记数）；工作区的
// 各组、登记与取消登记（目录经触及服务判）；工作区的目录（各组里的主目录与附加目录，附加目录的增删都经触及服务）；会话设置
// （行、层、写入与写过的各处，转给会话设置的管理面，层表取自 api-session-settings）；已读。会话与工作区本身都在
// session-manager 里，这里只做投影与转发。
// 房间按接管的适配器实例分组，组名取实例的显示名。
// 摘要里有几项按会话树算：在跑的后台工作数与 token 合计含各级子会话，子会话另带各级父会话；聊天窗口与场所取根会话的。
// ════════════════════════════════════════════════════════════

import type { Contributions } from '@aalis/api-contributions';
import { type PlatformAdapter, resolvePlatformBySession } from '@aalis/api-platform';
import type { ReachService } from '@aalis/api-reach';
import {
  isUnfiled,
  placeLabel,
  rootSessionOf,
  type SessionInfo,
  type SessionManagerService,
  sessionLabel,
  type WorkspaceInfo,
} from '@aalis/api-session-manager';
import {
  type DateGroup,
  type RoomGroup,
  RPC_ERROR_CODES,
  type SessionMethodParams,
  type SessionMethodResult,
  type SessionPeer,
  type SessionSummary,
  type WorkspaceGroup,
} from '@aalis/api-session-protocol';
import {
  isSessionSettingsError,
  SESSION_LAYERS,
  SETTINGS_ABSENT,
  type SessionSettingsAdmin,
  type SessionSettingsLayer,
} from '@aalis/api-session-settings';
import { type Logger, type PluginManagerService, type ServiceSelection, saveFailureText } from '@aalis/core';
import { asText, type TextRef, textOf } from '@aalis/schema-i18n';
import { failure, type MethodHandlers, ProtocolError } from './connection.js';
import type { SeenStore } from './seen.js';
import { t } from './texts.js';

/** 列表一页的默认条数 */
const PAGE_SIZE = 50;

/** 「我的」区靠前的状态，要紧的在前；一个会话按它最要紧的那一种排 */
const OWNER_RANK = ['error', 'interrupted', 'unread', 'running'] as const;

interface SessionDeps {
  sm: SessionManagerService;
  seen: SeenStore;
  /** 这个会话有没有回合在跑 */
  isRunning(sessionId: string): boolean;
  /** 各会话在跑的后台任务数：要遍历登记表，一批摘要取一次 */
  runningTasks(): ReadonlyMap<string, number>;
  /** 已读时推会话摘要，增删附加目录时只推各组。空工作区没有根会话可发 session:updated */
  changed(sessionId?: string): void;
  /** 登记或取消登记了工作区：推给 watch 的连接（带最新的各组），会话设置的层列表也变了 */
  workspacesChanged(): void;
  /**
   * 登记工作区时判目录，给出各组里的主目录，增删工作区的附加目录；不在时 workspace/add、workspace/dirs/* 回 unsupported，
   * 各组不带目录
   */
  reach: ServiceSelection<ReachService>;
  platform: ServiceSelection<PlatformAdapter>;
  /** 会话设置的管理面：session/config/* 与建子会话时写下的那一层都经它；不在时这些方法回 unsupported */
  settings: ServiceSelection<SessionSettingsAdmin>;
  /** 会话名下的事的登记处（session:holdings）：sessions/holdings 按它数；不在时回 unsupported */
  contributions: ServiceSelection<Pick<Contributions, 'collect'>>;
  /** 组名：适配器实例的显示名 */
  plugins: Pick<PluginManagerService, 'getPlugin'>;
  logger: Logger;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** 写过的一处：一层，或某个会话 */
type Override = SessionMethodResult<'session/config/overrides'>['items'][number]['entries'][number];

/** 层表：名字与称呼，按先后 */
const LAYER_ORDER = SESSION_LAYERS.map(({ name, label }) => ({ name, label }));

/** 会话设置拒绝的读写（没登记的项、不合字段的值、不适用于这一处的项、不合法的层）是参数错误，别的照常上抛 */
async function checked<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isSessionSettingsError(err)) throw new ProtocolError(RPC_ERROR_CODES.invalidParams, textOf(err));
    throw err;
  }
}

/** 写进宿主文档的几层落盘失败时回包另带的那一句 */
const unsaved = ({ saveError }: { saveError?: unknown }) =>
  saveError === undefined ? {} : { unsaved: saveFailureText(saveError, 'reload') };

/** 最后一次对话的时刻：最后一轮结束的时刻，没对话过的按建档时刻。已归档的按它排、分日期组，时间范围按它筛 */
const talkedAt = (info: { lastTurn?: { endedAt: number }; createdAt: number }) =>
  info.lastTurn?.endedAt ?? info.createdAt;

/** 会话在列表里的位置：状态的先后、从新到旧的时刻、id。翻页的游标就是上一页最后一条的位置，中途增删、换位的会话不影响其余的 */
type Position = [rank: number, at: number, id: string];

const comparePositions = (a: Position, b: Position) => a[0] - b[0] || b[1] - a[1] || compare(a[2], b[2]);

function positionFrom(cursor: string): Position {
  try {
    const [rank, at, id] = JSON.parse(cursor) as unknown[];
    if (Number.isFinite(rank) && Number.isFinite(at) && typeof id === 'string') return [rank, at, id] as Position;
  } catch {
    // 不是 JSON 数组的照坏的游标回
  }
  throw new ProtocolError(RPC_ERROR_CODES.invalidParams, t('badCursor', { cursor }));
}

/**
 * 搜索：名称、标题、id 包含查询串（不分大小写），或查询串是「平台:目标」——出生平台与聊天窗口的目标
 * （群号或对端账号），如 onebot:20001 命中 QQ 群 20001
 */
function matches(info: SessionInfo, q: string): boolean {
  if ([info.title, info.name, info.id].some(v => v?.toLowerCase().includes(q))) return true;
  const at = q.indexOf(':');
  return (
    at > 0 &&
    info.originPlatform?.toLowerCase() === q.slice(0, at) &&
    info.originChat?.targetId.toLowerCase() === q.slice(at + 1)
  );
}

export function createSessions(deps: SessionDeps) {
  const { sm, seen } = deps;

  const requireSession = (id: string, expected?: SessionInfo): SessionInfo => {
    const session = sm.getSession(id);
    if (!session || (expected && session !== expected)) throw failure('not-found', t('noSession', { id }));
    return session;
  };

  const parentOf = (info: SessionInfo) => (info.parentId ? sm.getSession(info.parentId) : undefined);

  const rootOf = (info: SessionInfo) => {
    let root = info;
    for (let parent = parentOf(root); parent; parent = parentOf(root)) root = parent;
    return root;
  };

  /** 各级父会话，根会话在前 */
  const ancestorsOf = (info: SessionInfo): SessionInfo[] => {
    const parent = parentOf(info);
    return parent ? [...ancestorsOf(parent), parent] : [];
  };

  /** 会话的标题：没取标题的是会话名或默认名 */
  const titleOf = (info: SessionInfo) => info.title || sessionLabel(info);

  /** 各级子会话 */
  const descendantsOf = (info: SessionInfo): SessionInfo[] =>
    info.children.flatMap(id => {
      const child = sm.getSession(id);
      return child ? [child, ...descendantsOf(child)] : [];
    });

  /** 会话所在的区：按根会话的种类，子会话归在根会话的区里 */
  const sectionOfRoot = (root: SessionInfo) => (root.kind === 'room' ? 'rooms' : 'owner');
  const sectionOf = (info: SessionInfo) => sectionOfRoot(rootOf(info));

  /** 本会话与各级子会话的 token 合计；都还没有时没有 */
  function tokensOf(tree: SessionInfo[]): SessionSummary['tokens'] {
    const counted = tree.flatMap(info => (info.tokens ? [info.tokens] : []));
    if (counted.length === 0) return undefined;
    return counted.reduce((sum, t) => ({ input: sum.input + t.input, output: sum.output + t.output }));
  }

  /**
   * 会话的场所：键与类别取 placeOf，显示名取场所记录（没取名的是默认名，窗口还没有记录时是场所键）。根会话是空记录时没有：
   * 会话设置对它不取场所层
   */
  function placeOf(root: SessionInfo): SessionSummary['place'] {
    if (isUnfiled(root)) return undefined;
    const place = sm.placeOf(root.id);
    const record = sm.getPlace(place.key);
    return { ...place, name: record ? placeLabel(record) : place.key };
  }

  const runningBackground = (info: SessionInfo, tasks = deps.runningTasks(), below = descendantsOf(info)) =>
    (tasks.get(info.id) ?? 0) + below.filter(child => deps.isRunning(child.id) || tasks.has(child.id)).length;

  function summarizeMany(rows: SessionInfo[]) {
    if (!rows.length) return [];
    const tasks = deps.runningTasks();
    return rows.map(info => summarize(info, tasks));
  }

  function summarize(info: SessionInfo, tasks: ReadonlyMap<string, number> = deps.runningTasks()): SessionSummary {
    const ancestors = ancestorsOf(info);
    const root = ancestors[0] ?? info;
    const room = root.kind === 'room';
    const chat = root.originPlatform === undefined ? undefined : root.originChat;
    const seenAt = seen.get(info.id);
    const below = descendantsOf(info);
    const tokens = tokensOf([info, ...below]);
    const running = deps.isRunning(info.id);
    // 最近一轮被打断、现在没在跑：可以接着做
    const interrupted = info.lastTurn?.outcome === 'interrupted' && !running;
    const reason = info.status === 'error' || interrupted ? info.lastTurn?.error : undefined;
    const place = placeOf(root);
    return {
      id: info.id,
      title: titleOf(info),
      parentId: info.parentId,
      childCount: info.children.length,
      kind: info.kind,
      section: sectionOfRoot(root),
      platform: root.originPlatform,
      instance: info.originInstance,
      account: root.originChat?.selfId,
      ...(chat ? { chat: { type: chat.type, multiParty: chat.multiParty } } : {}),
      ...(place ? { place } : {}),
      createdAt: info.createdAt,
      updatedAt: info.updatedAt,
      lastReplyAt: info.lastReplyAt,
      running,
      error: info.status === 'error',
      interrupted,
      unread: !room && info.lastReplyAt !== undefined && (seenAt === undefined || info.lastReplyAt > seenAt),
      archived: info.status === 'archived',
      background: runningBackground(info, tasks, below),
      ...(tokens ? { tokens } : {}),
      ...(info.lastTurn ? { lastTurn: { outcome: info.lastTurn.outcome, endedAt: info.lastTurn.endedAt } } : {}),
      ...(reason === undefined ? {} : { reason }),
      ...(ancestors.length ? { ancestors: ancestors.map(a => ({ id: a.id, title: titleOf(a) })) } : {}),
    };
  }

  /** 适配器实例的显示名：插件的显示名（没有时用包名），非默认实例另带实例名；插件已不在的用实例 id */
  function instanceLabel(instance: string): string | TextRef {
    const definition = deps.plugins.getPlugin(instance)?.definition;
    if (!definition) return instance;
    const name = asText(definition.displayName) ?? definition.name;
    return instance === definition.name
      ? name
      : t('instanceLabel', { name, instance: instance.slice(definition.name.length + 1) });
  }

  /** 没归档的房间按接管的适配器实例分组；还没记下实例的按平台成一组，排在同平台各实例之后 */
  function groups(roots: SessionInfo[]): RoomGroup[] {
    type Group = Omit<RoomGroup, 'accounts'> & { accounts: Set<string> };
    const byKey = new Map<string, Group>();
    for (const info of roots) {
      const platform = info.originPlatform;
      if (!platform || info.status === 'archived') continue;
      const key = JSON.stringify([platform, info.originInstance]);
      const group = byKey.get(key) ?? {
        platform,
        instance: info.originInstance,
        label: info.originInstance === undefined ? platform : instanceLabel(info.originInstance),
        rooms: 0,
        accounts: new Set(),
      };
      group.rooms++;
      if (info.originChat?.selfId !== undefined) group.accounts.add(info.originChat.selfId);
      byKey.set(key, group);
    }
    return [...byKey.values()]
      .map(({ accounts, ...group }) => ({ ...group, accounts: accounts.size }))
      .sort(
        (a, b) =>
          compare(a.platform, b.platform) ||
          Number(a.instance === undefined) - Number(b.instance === undefined) ||
          compare(a.instance ?? '', b.instance ?? ''),
      );
  }

  /** 工作区的场所键 */
  const workspaceKey = (workspace: WorkspaceInfo) => `workspace:${workspace.id}`;

  /**
   * 删之前看会一起停掉的：given 连同各级子会话（重复的只算一次），给的之外的子会话个数，与登记处每一份数出的个数（只列大于 0 的）。
   * 一份数的时候抛错只少它那一行，记 warn
   */
  function holdingsOf(given: SessionInfo[]): SessionMethodResult<'sessions/holdings'> {
    if (!deps.contributions.present) throw failure('unsupported', t('noHoldings'));
    const ids = [...new Set(given.flatMap(info => [info.id, ...descendantsOf(info).map(child => child.id)]))];
    const items = deps.contributions.use.collect('session:holdings').flatMap(({ key, spec }) => {
      try {
        const count = spec.count(ids);
        return count > 0 ? [{ label: spec.label, count }] : [];
      } catch (err) {
        deps.logger.warn(`数会话名下的事时 ${key} 抛错，不列它:`, err);
        return [];
      }
    });
    return { children: ids.length - new Set(given.map(info => info.id)).size, items };
  }

  /**
   * 各场所的会话数：根会话按 placeOf 归到场所上，连同它下面各级子会话一起数（含已归档的），与取消登记删的是同一批；空记录的
   * 根会话的场所是默认工作区，算在它那里。取消登记途中根会话已经摘掉、还没删到的子会话不在哪一棵树里，哪里都不算
   */
  function placeCounts(roots = sm.listSessions({ parentId: null })): Map<string, number> {
    const counts = new Map<string, number>();
    for (const root of roots) {
      const { key } = sm.placeOf(root.id);
      counts.set(key, (counts.get(key) ?? 0) + 1 + descendantsOf(root).length);
    }
    return counts;
  }

  /** 工作区的一组；counts 是各场所的会话数，一批共用一份。主目录问触及服务（按登记的工作区现算），它不在时不带目录 */
  function workspaceGroup(workspace: WorkspaceInfo, counts = placeCounts()): WorkspaceGroup {
    const key = workspaceKey(workspace);
    const reach = deps.reach.present ? deps.reach.use : undefined;
    return {
      key,
      name: placeLabel(workspace),
      ...(workspace.root === undefined ? {} : { root: workspace.root }),
      sessions: counts.get(key) ?? 0,
      ...(reach
        ? { dirs: { home: reach.homeOf({ kind: 'workspace', key }), extra: sm.getPlace(key)?.extraRoots ?? [] } }
        : {}),
    };
  }

  /** 房间分组与工作区计数共用根会话表。默认工作区在前，其余按登记先后排列。 */
  function grouping(roots = sm.listSessions({ parentId: null })) {
    const counts = placeCounts(roots);
    const workspaces = sm.listWorkspaces().map(workspace => workspaceGroup(workspace, counts));
    return { groups: groups(roots), workspaces };
  }

  /**
   * 经 workspace/remove 正在取消登记的工作区的场所键。会话管理删完会话树才删记录，这期间照样列出它（各组照旧带它），但在它里面
   * 建会话、再取消登记它都会被拒，所以按没有这个工作区回 not-found；原因写它正在取消登记、带上它的名字（列表里还列着它，
   * 只写场所键的话看不出是哪一个）
   */
  const removing = new Set<string>();

  const requireWorkspace = (key: string): WorkspaceInfo => {
    const workspace = sm.listWorkspaces().find(each => workspaceKey(each) === key);
    if (!workspace) throw failure('not-found', t('noWorkspace', { key }));
    if (removing.has(key)) throw failure('not-found', t('workspaceUnregistering', { name: placeLabel(workspace) }));
    return workspace;
  };

  /**
   * 已归档的根会话的日期组：会话表过一遍、每条读最后一次对话的时刻，日子按服务进程的时区（Date 的本地时间）。近 30 天里分今天、
   * 昨天、近 7 天、近 30 天，更早的按月，今年的月各成一组，往年的月归在年下面；年与月截到近 30 天的起点。只列有会话的组，新的在前
   */
  function dateGroups(roots: SessionInfo[]): DateGroup[] {
    const now = new Date();
    const day = (back: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
    /** 近 30 天的起点：更早的按月 */
    const edge = day(29);
    const recent: DateGroup[] = [
      { span: 'today', from: day(0) },
      { span: 'yesterday', from: day(1), to: day(0) },
      { span: 'last7', from: day(6), to: day(1) },
      { span: 'last30', from: edge, to: day(6) },
    ];
    const hit = new Set<DateGroup>();
    /** 近 30 天之前的会话落在的月：年乘 12 加月（0–11） */
    const months = new Set<number>();
    for (const info of roots) {
      if (info.status !== 'archived') continue;
      const at = talkedAt(info);
      const group = recent.find(each => at >= each.from);
      if (group) {
        hit.add(group);
        continue;
      }
      const date = new Date(at);
      months.add(date.getFullYear() * 12 + date.getMonth());
    }
    const start = (index: number) => new Date(Math.floor(index / 12), index % 12, 1).getTime();
    const cut = (at: number) => Math.min(at, edge);
    const month = (index: number) => ({ month: (index % 12) + 1, from: start(index), to: cut(start(index + 1)) });
    const older: DateGroup[] = [];
    for (const index of [...months].sort((a, b) => b - a)) {
      const year = Math.floor(index / 12);
      const last = older.at(-1);
      if (year === now.getFullYear()) older.push({ span: 'month', ...month(index) });
      else if (last?.span === 'year' && last.year === year) last.months.push(month(index));
      else {
        older.push({
          span: 'year',
          year,
          from: start(year * 12),
          to: cut(start(year * 12 + 12)),
          months: [month(index)],
        });
      }
    }
    return [...recent.filter(group => hit.has(group)), ...older];
  }

  /**
   * 根会话：「我的」区在前，出错、被打断、完成未读、运行中依次靠前，其余按最后活动；房间在后，按最后活动。
   * 子会话按最后活动。缺省不含已归档的，archived 为真时只列已归档的，按最后一次对话排，不给 parentId 时另带日期组；
   * background 只列有后台工作的，归档与否都列；instance、platform 只列一组房间；from、to 按最后一次对话的时刻筛。
   */
  function list(params: SessionMethodParams<'sessions/list'>): SessionMethodResult<'sessions/list'> {
    const after = params.cursor === undefined ? undefined : positionFrom(params.cursor);
    const parent = params.parentId === undefined ? undefined : requireSession(params.parentId);
    const roots = sm.listSessions({ parentId: null });
    const { instance, platform, from, to, background, archived = false } = params;
    let rows = parent ? sm.getChildren(parent.id) : roots;
    if (!background) rows = rows.filter(info => (info.status === 'archived') === archived);
    if (instance !== undefined) rows = rows.filter(info => info.originInstance === instance);
    if (platform !== undefined) {
      rows = rows.filter(info => info.originPlatform === platform && info.originInstance === undefined);
    }
    const query = params.query?.trim().toLowerCase();
    if (query) rows = rows.filter(info => matches(info, query));
    if (from !== undefined) rows = rows.filter(info => talkedAt(info) >= from);
    if (to !== undefined) rows = rows.filter(info => talkedAt(info) < to);
    let listed = summarizeMany(rows);
    if (!parent && params.section) listed = listed.filter(summary => summary.section === params.section);
    if (background) listed = listed.filter(summary => summary.background > 0);
    const rank = (s: SessionSummary) => {
      if (parent) return 0;
      if (s.section === 'rooms') return OWNER_RANK.length + 1;
      const at = OWNER_RANK.findIndex(status => s[status]);
      return at < 0 ? OWNER_RANK.length : at;
    };
    const positionOf = (s: SessionSummary): Position =>
      archived ? [0, talkedAt(s), s.id] : [rank(s), s.updatedAt, s.id];
    const rest = listed
      .map(summary => ({ summary, at: positionOf(summary) }))
      .filter(({ at }) => !after || comparePositions(at, after) > 0)
      .sort((a, b) => comparePositions(a.at, b.at));
    const page = rest.slice(0, params.limit ?? PAGE_SIZE);
    return {
      sessions: page.map(row => row.summary),
      nextCursor: page.length < rest.length ? JSON.stringify(page.at(-1)?.at) : undefined,
      ...grouping(roots),
      ...(archived && !parent ? { dates: dateGroups(roots) } : {}),
    };
  }

  /** 单个和批量的归档、恢复共用队尾，整次请求做完才轮到下一次。错误由各自的请求交回。 */
  let archiving = Promise.resolve();
  function inArchiveOrder(run: () => Promise<void>) {
    const result = archiving.then(run);
    archiving = result.catch(() => {});
    return result;
  }

  /** 归档先子后父，恢复先父后子。等一条更新时其他记录可能被删掉或补建。 */
  async function setArchived(session: SessionInfo, archived: boolean): Promise<void> {
    const children = session.children.map(id => sm.getSession(id));
    if (!archived && session.status === 'archived') await sm.updateSession(session.id, { status: 'completed' });
    for (const child of children) {
      if (child && sm.getSession(child.id) === child) await setArchived(child, archived);
    }
    if (archived && requireSession(session.id, session).status !== 'archived')
      await sm.updateSession(session.id, { status: 'archived' });
  }

  function archiveHandler(archived: boolean): MethodHandlers['session/archive'] {
    return async ({ sessionId }) => {
      const session = requireSession(sessionId);
      await inArchiveOrder(() => setArchived(requireSession(sessionId, session), archived));
      return {};
    };
  }

  /**
   * 会话按哪个入口平台选平台档（只对没有出生平台的会话起作用）：子会话按根会话取，接管根会话 id 的平台适配器，没有时取这条
   * 连接的平台。房间与它的子会话钉死出生平台，不看入口
   */
  async function entryPlatform(session: SessionInfo, peer: SessionPeer): Promise<string | undefined> {
    const root = rootOf(session);
    if (root.originPlatform) return undefined;
    const adapter = await resolvePlatformBySession(deps.platform, root.id, deps.logger);
    return adapter?.use.platform ?? peer.identity.platform;
  }

  /**
   * 增删工作区的附加目录经触及服务（与 /dir add、/dir rm 同一份：判、写、比都在它那里，改的是场所上的那一份）；不在时回
   * unsupported
   */
  const dirsService = (): ReachService => {
    if (!deps.reach.present) throw failure('unsupported', t('noReachForDirs'));
    return deps.reach.use;
  };

  /** 会话设置的管理面；不在时回 unsupported */
  const admin = (): SessionSettingsAdmin => {
    if (!deps.settings.present) throw failure('unsupported', SETTINGS_ABSENT);
    return deps.settings.use;
  };

  /** 会话的各行，另带平台档按哪个平台取 */
  async function sessionRows(sessionId: string, peer: SessionPeer): Promise<SessionMethodResult<'session/config/get'>> {
    const settings = admin();
    const session = requireSession(sessionId);
    const at = { platform: await entryPlatform(session, peer) };
    const platform = rootOf(requireSession(sessionId, session)).originPlatform ?? at.platform;
    return { items: settings.rows({ sessionId, at }), ...(platform === undefined ? {} : { platform }) };
  }

  const layerRows = (layer: SessionSettingsLayer) => checked(() => ({ items: admin().rows({ layer }) }));

  /**
   * 这条连接在工作区 key 里新建的会话此刻会有的各行。入口平台取连接身份的平台：这条连接建出的会话没有平台适配器认领时，读设置
   * 也按它（见 entryPlatform）
   */
  function newSessionRows(key: string, peer: SessionPeer): SessionMethodResult<'session/config/layer/get'> {
    const settings = admin();
    requireWorkspace(key);
    const platform = peer.identity.platform;
    return { items: settings.rows({ newSession: { place: key }, at: { platform } }), platform };
  }

  /** 一个实例写过的各处按项分组；会话带标题，子会话另带父会话 */
  function overrides(plugin: string): SessionMethodResult<'session/config/overrides'> {
    const titled = (info: SessionInfo) => ({ sessionId: info.id, title: titleOf(info) });
    const items = new Map<string, Override[]>();
    for (const { key, value, at } of admin().placements(plugin)) {
      let target: Override['target'];
      if ('layer' in at) target = { layer: at.layer };
      else {
        const info = sm.getSession(at.sessionId);
        if (!info) continue;
        const parent = parentOf(info);
        target = { ...titled(info), ...(parent ? { parent: titled(parent) } : {}) };
      }
      const entry = { target, value };
      const entries = items.get(key);
      if (entries) entries.push(entry);
      else items.set(key, [entry]);
    }
    return { items: [...items].map(([key, entries]) => ({ key, entries })) };
  }

  const handlers: Pick<
    MethodHandlers,
    | 'sessions/list'
    | 'sessions/watch'
    | 'session/create'
    | 'session/rename'
    | 'session/archive'
    | 'session/unarchive'
    | 'session/delete'
    | 'session/batch'
    | 'sessions/holdings'
    | 'workspace/add'
    | 'workspace/remove'
    | 'workspace/dirs/add'
    | 'workspace/dirs/remove'
    | 'session/config/get'
    | 'session/config/update'
    | 'session/config/layers'
    | 'session/config/layer/get'
    | 'session/config/layer/update'
    | 'session/config/overrides'
    | 'session/markSeen'
  > = {
    'sessions/list': list,
    'sessions/watch': (_params, conn) => {
      conn.watching = true;
      return {};
    },
    'session/create': async ({ name, parentId, workspace }, conn) => {
      const parent = parentId === undefined ? undefined : requireSession(parentId);
      const home = workspace === undefined ? undefined : requireWorkspace(workspace);
      // 子会话建立时写下父会话此刻每一项适用于子会话的生效值（并进 metadata，建档时一次写下）；会话设置不在时不建
      let metadata: SessionInfo['metadata'];
      // 认入口平台要等：这期间父会话被删了的、它的根会话已经摘掉的（父会话链断了，整棵树正在删）、它所在的工作区正在
      // 取消登记的（那棵树就要删掉），都按没有回
      if (parent) {
        const settings = admin();
        const platform = await entryPlatform(parent, conn.peer);
        const root = rootSessionOf(requireSession(parent.id, parent), id => sm.getSession(id));
        if (!root) throw failure('not-found', t('noSession', { id: parent.id }));
        const place = placeOf(root);
        if (place && removing.has(place.key)) {
          throw failure('not-found', t('workspaceUnregistering', { name: place.name }));
        }
        metadata = settings.childMetadata(parent.id, { platform });
      }
      // 根会话的创建来源取这条连接所在审批面的登记名（传输层登记得到），不取连接自报的；子会话不带，按根会话取
      const session = await sm.createSession(
        { name, parentId, status: 'waiting', ...(metadata ? { metadata } : {}) },
        parent ? undefined : { createdFrom: conn.peer.surface.name, ...(home ? { workspace: home.id } : {}) },
      );
      return { session: summarize(session) };
    },
    'session/rename': async ({ sessionId, title }) => {
      requireSession(sessionId);
      await sm.updateSessionTitle(sessionId, title);
      return {};
    },
    'session/archive': archiveHandler(true),
    'session/unarchive': archiveHandler(false),
    'session/delete': async ({ sessionId }) => {
      requireSession(sessionId);
      await sm.deleteSession(sessionId);
      return {};
    },
    'session/batch': async ({ op, ids }) => {
      const failed: SessionMethodResult<'session/batch'>['failed'] = [];
      const present: SessionInfo[] = [];
      for (const id of ids) {
        const session = sm.getSession(id);
        if (session) present.push(session);
        else failed.push({ sessionId: id, message: t('noSession', { id }) });
      }
      const run = async () => {
        for (const session of present) {
          const { id } = session;
          // 受理后消失的记录（含随父会话删除的）跳过，同 ID 补建的也不动。
          if (sm.getSession(id) !== session) continue;
          try {
            await (op === 'archive' ? setArchived(session, true) : sm.deleteSession(id));
          } catch (err) {
            failed.push({ sessionId: id, message: textOf(err) });
          }
        }
      };
      await (op === 'archive' ? inArchiveOrder(run) : run());
      return { failed };
    },
    'sessions/holdings': params => {
      if ('workspace' in params) {
        requireWorkspace(params.workspace);
        return holdingsOf(
          sm.listSessions({ parentId: null }).filter(root => sm.placeOf(root.id).key === params.workspace),
        );
      }
      return holdingsOf(params.sessionIds.flatMap(id => sm.getSession(id) ?? []));
    },
    'workspace/add': async ({ path }) => {
      if (!deps.reach.present) throw failure('unsupported', t('noReach'));
      const check = await deps.reach.use.checkDir(path);
      if ('refusal' in check) throw new ProtocolError(RPC_ERROR_CODES.invalidParams, check.refusal);
      // 这个目录的工作区正在取消登记（见 removing）：会话管理这时不让再登记它，原因用本插件的字典（随读者的语言）
      if (sm.listWorkspaces().some(each => each.root === check.path && removing.has(workspaceKey(each)))) {
        throw new ProtocolError(RPC_ERROR_CODES.invalidParams, t('workspaceRemoving', { path: check.path }));
      }
      const added = sm.addWorkspace(check.path);
      if (!added.existed) deps.workspacesChanged();
      return { workspace: workspaceGroup(added.workspace) };
    },
    'workspace/remove': async ({ key }) => {
      const workspace = requireWorkspace(key);
      if (workspace.root === undefined) {
        throw new ProtocolError(RPC_ERROR_CODES.invalidParams, t('defaultWorkspaceStays'));
      }
      // 没有贡献点服务时可能一个会话都没删，清理出错时工作区已取消登记。两种情况都上抛并推送实际列表
      removing.add(key);
      try {
        await sm.removeWorkspace(workspace.id);
      } finally {
        removing.delete(key);
        deps.workspacesChanged();
      }
      return {};
    },
    // 先认工作区：聊天窗口的键不经这里改。判目录要读磁盘：回来之后再认一次，这期间开始或做完取消登记的回 not-found，不论
    // 触及服务那边是记不上而抛错、交回目录不能用的原因，还是记上了（记录随取消登记删掉）。改了的推最新的各组
    'workspace/dirs/add': async ({ key, path }) => {
      const service = dirsService();
      requireWorkspace(key);
      const check = await service.addDir({ kind: 'workspace', key }, path).finally(() => requireWorkspace(key));
      if ('refusal' in check) throw new ProtocolError(RPC_ERROR_CODES.invalidParams, check.refusal);
      deps.changed();
      return {};
    },
    'workspace/dirs/remove': async ({ key, path }) => {
      const service = dirsService();
      requireWorkspace(key);
      const removed = await service.removeDir({ kind: 'workspace', key }, path);
      requireWorkspace(key);
      if (removed === undefined) throw new ProtocolError(RPC_ERROR_CODES.invalidParams, t('dirNotListed', { path }));
      deps.changed();
      return {};
    },
    'session/config/get': ({ sessionId }, conn) => sessionRows(sessionId, conn.peer),
    'session/config/update': async ({ sessionId, plugin, key, value }, conn) => {
      requireSession(sessionId);
      const written = await checked(() => admin().update({ sessionId }, { plugin, key, value }));
      return { ...(await sessionRows(sessionId, conn.peer)), ...unsaved(written) };
    },
    'session/config/layers': () => ({ layers: admin().layers(), order: LAYER_ORDER }),
    'session/config/layer/get': ({ layer, newSession }, conn) =>
      newSession && layer.scope === 'place' ? newSessionRows(layer.key, conn.peer) : layerRows(layer),
    'session/config/layer/update': async ({ layer, plugin, key, value }) => {
      const written = await checked(() => admin().update({ layer }, { plugin, key, value }));
      return { ...(await layerRows(layer)), ...unsaved(written) };
    },
    'session/config/overrides': ({ plugin }) => overrides(plugin),
    'session/markSeen': async ({ sessionId }) => {
      requireSession(sessionId);
      await seen.mark(sessionId, Date.now());
      deps.changed(sessionId);
      return {};
    },
  };

  return {
    handlers,
    summarize,
    summarizeMany,
    runningBackground,
    grouping,
    requireSession,
    sectionOf,
    ancestorsOf,
    descendantsOf,
  };
}
