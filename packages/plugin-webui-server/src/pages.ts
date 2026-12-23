// ============================================================
// pages.ts — 页面与提示的登记表，以及数据源与动作的服务端闸门
//
// 页面与提示按插件实例登记、按条目撤回，页面表变了推 plugins.changed，提示变了推 attention.changed（「需要处理」，见
// attention.ts）；invalidate 按实例、页面、组件与会话合并短时间内的连发；会话面板按会话一次算完
// 适用的页面。数据源与动作只许调页面声明过的，参数按声明核过再交给插件：会话面板的会话 id 是宿主单独设的字段，调用前
// 经会话管理核过会话存在；行动作只收 rowKey，插件按它重新查；输入按声明的字段校验类型、必填与可选项，拒收多余的键。
// 确认框只是界面上的交互，这里的闸门是 owner 身份（登录认证，见 auth.ts）加改状态请求的来源校验（网络服务入站时的核对，见
// @aalis/api-network 的 serve）。
// 路由（routes/pages.ts）只把请求交给这里、把结果写回。插件交来的文字可以是文字对象，由回应的渲染按读者语言换掉
// （localize.ts）：Markdown 正文的字符串参数要转义，插件前端的数据是原样 JSON、不进渲染，这两样随结果交给路由。
//
// 插件前端页面登记时另从声明页面的模块往上找插件包根，核 webui/ 目录与入口文件，随机一个 token 记进登记条目：
// /frames/<token>/ 只托管这一次登记的 webui/（routes/frames.ts），页面撤回或重新登记后旧的 token 就找不到了。
// 它的数据源按名字分派，输入以 JSON 放在查询参数里，按声明的字段核；返回值要能转成 JSON。
//
// 网页组件由 owner 点开：随机一个 token 连同那一行与会话记进登记条目，每个组件至多一个，再点开就换掉。/webpages/<token>/
// 凭它按路径向插件要文件（routes/webpages.ts），关掉、换掉、页面撤回后旧的 token 就找不到了。
// ============================================================

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RenderOptions } from '@aalis/api-i18n';
import type { SessionManagerService } from '@aalis/api-session-manager';
import { isStorageUri } from '@aalis/api-storage';
import type {
  ActionInputFields,
  DeclarativePageView,
  ErrorResponse,
  FileCell,
  FrameDataResponse,
  FramePageView,
  Notice,
  PageActionResponse,
  PageContext,
  PageDataResponse,
  PageDefinition,
  PageRef,
  PageView,
  PanelPagesResponse,
  PanelSession,
  SessionPageContext,
  TableRow,
  WebpageFile,
  WebpageOpenResponse,
  WebuiAdminEvent,
} from '@aalis/api-webui';
import type { Logger, ServiceSelection } from '@aalis/core';
import { parseConfig, parseInstanceId, type SchemaIssue, validateConfig } from '@aalis/schema-config';
import { isTextError, isTextRef, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import { isRecord } from './is-record.js';
import {
  type CheckedFrame,
  type CheckedPage,
  type CheckedSource,
  checkNotice,
  checkPage,
  isMediaColumn,
  type SourceComponent,
} from './page-check.js';
import { issueViews } from './route.js';
import { t } from './texts.js';

/** invalidate 的合并窗口：同一实例、页面、组件与会话一秒内最多推一次，窗口里再来的并成窗口结束时的一次 */
export const INVALIDATE_WINDOW_MS = 1000;
/** 会话面板的 applies 最多等这么久，超时按不适用处理 */
export const APPLIES_TIMEOUT_MS = 2000;

interface PageRegistryDeps {
  logger: Logger;
  /** 推管理面事件 */
  send(event: WebuiAdminEvent): void;
  /** 会话管理：会话面板核会话存在、取会话种类 */
  sessions: Pick<ServiceSelection<Pick<SessionManagerService, 'getSession'>>, 'present' | 'use'>;
  /** 文件单元格的存储地址换成下载句柄；不能签发时回 undefined */
  signFile(uri: string, name: string): string | undefined;
}

/** 回给路由的结果：状态码与回应，失败时回应是 ErrorResponse；render 是这次回应要的渲染选项 */
export interface Reply<T> {
  status: number;
  body: T | ErrorResponse;
  render?: RenderOptions;
}

/** Markdown 正文：文字对象的字符串参数按 Markdown 转义 */
const MARKDOWN: RenderOptions = { escape: 'markdown' };
/** 插件前端的数据是原样 JSON：里面形如文字对象的值不换 */
const RAW: RenderOptions = { skip: () => true };

/** 闸门拒了这次调用：状态码与给人看的原因 */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly reason: TextRef,
    readonly issues?: SchemaIssue[],
  ) {
    super(reason.source);
  }
}

interface PageEntry {
  instance: string;
  definition: PageDefinition;
  checked: CheckedPage;
  /** 插件前端页面的托管：webui/ 的 realpath、这次登记的 token，与界面拿到的框架地址和能力 */
  frame?: { dir: string; token: string; view: FramePageView['frame'] };
  /** 点开着的网页组件：组件 id 到这一次的 token 与向插件要文件的函数 */
  opened: Map<string, { token: string; file(path: string): Promise<WebpageFile | undefined> }>;
}

/** 组件的数据源与取文件的函数收到的参数：详情里的另带 rowKey */
type ComponentArgs = { ctx: PageContext | SessionPageContext; rowKey?: string };

/** 托管地址里的随机段：128 位 */
const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');

/** 标识（rowKey、会话 id）：非空字符串 */
const isName = (value: unknown): value is string => typeof value === 'string' && value !== '';
/** 给人看的文字：字符串或文字对象 */
const isText = (value: unknown): value is string | TextRef => typeof value === 'string' || isTextRef(value);

/** 页面的先后：order 小的在前，没写 order 的排在后面，再按实例与 key */
const rank = (order: number | undefined) => order ?? Number.MAX_SAFE_INTEGER;

/** 路径的 realpath；不存在或取不了（含带空字符的路径）回 undefined */
function realpathOf(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** relative 按 realpath 落在 dir（本身是 realpath）之内时回它的 realpath；不存在或越界（含指向外面的符号链接）回 undefined */
export function realWithin(dir: string, relative: string): string | undefined {
  const real = realpathOf(join(dir, relative));
  return real?.startsWith(dir + sep) ? real : undefined;
}

/** 从 from 往上找最近一个带 name 的 package.json（双格式构建里只写 type 的跳过），它的 name 要等于插件名 */
function packageRoot(from: string, plugin: string): { root: string } | { problem: string } {
  for (let dir = from; ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      let name: unknown;
      try {
        name = JSON.parse(readFileSync(manifest, 'utf-8'))?.name;
      } catch {
        return { problem: `frame.module：${manifest} 读不出来` };
      }
      if (name !== undefined) {
        return name === plugin
          ? { root: dir }
          : { problem: `frame.module：包根 ${dir} 的 package.json 名为 ${String(name)}，不是插件名 ${plugin}` };
      }
    }
    if (dirname(dir) === dir) return { problem: `frame.module：从 ${from} 往上找不到带 name 的 package.json` };
  }
}

/** 插件前端的 webui/ 目录（realpath）：从声明页面的模块找到插件包根，核 webui/ 是目录、入口是它里面的文件 */
function frameDirOf(frame: CheckedFrame, instance: string): { dir: string } | { problem: string } {
  let from: string;
  try {
    from = dirname(fileURLToPath(frame.module));
  } catch {
    return { problem: 'frame.module：要是 file: 地址（写 import.meta.url）' };
  }
  // 插件名是实例 id 第一个「:」之前的部分
  const found = packageRoot(from, parseInstanceId(instance).moduleName);
  if ('problem' in found) return found;
  const dir = realpathOf(join(found.root, 'webui'));
  if (!dir || !statSync(dir).isDirectory()) return { problem: `frame.module：包根 ${found.root} 下没有 webui/ 目录` };
  const entry = realWithin(dir, frame.entry);
  if (!entry || !statSync(entry).isFile()) {
    return { problem: `frame.entry：webui/${frame.entry} 不是 webui/ 里的文件` };
  }
  return { dir };
}

export function createPageRegistry(deps: PageRegistryDeps) {
  const { logger } = deps;
  const pages = new Map<string, PageEntry>();
  const notices = new Map<string, { instance: string; notice: Notice }>();
  const windows = new Map<string, { again: boolean; timer: ReturnType<typeof setTimeout> }>();
  const keyOf = (instance: string, key: string) => JSON.stringify([instance, key]);

  const sorted = () =>
    [...pages.values()].sort(
      (a, b) =>
        rank(a.definition.order) - rank(b.definition.order) ||
        a.instance.localeCompare(b.instance) ||
        a.definition.key.localeCompare(b.definition.key),
    );

  function entryOf(instance: string, pageKey: string): PageEntry {
    const entry = pages.get(keyOf(instance, pageKey));
    if (!entry) throw new Refusal(404, t('pageMissing', { page: pageKey, instance }));
    return entry;
  }

  /** 只许这些键，多余的列出来拒掉 */
  function onlyKeys(value: Record<string, unknown>, allowed: string[]): void {
    const extra = Object.keys(value).filter(key => !allowed.includes(key));
    if (extra.length > 0) throw new Refusal(400, t('extraParams', { keys: extra }));
  }

  function requiredName(value: unknown, name: string): string {
    if (!isName(value)) throw new Refusal(400, t('nameRequired', { name }));
    return value;
  }

  /** 调用上下文：会话面板核过会话存在，另给规范化后的会话 id */
  function contextOf(entry: PageEntry, sessionId: unknown, ctx: PageContext): PageContext | SessionPageContext {
    if (entry.checked.placement !== 'session') return ctx;
    const session = sessionOf(requiredName(sessionId, 'sessionId'));
    return { ...ctx, sessionId: session.id };
  }

  /** 组件的参数：只收 sessionId（会话面板）与 rowKey（详情里的组件），多出或缺了都拒收 */
  function argsOf(
    entry: PageEntry,
    inDetail: boolean,
    given: Record<string, unknown>,
    base: PageContext,
  ): ComponentArgs {
    onlyKeys(given, [...(entry.checked.placement === 'session' ? ['sessionId'] : []), ...(inDetail ? ['rowKey'] : [])]);
    const rowKey = inDetail ? requiredName(given.rowKey, 'rowKey') : undefined;
    const ctx = contextOf(entry, given.sessionId, base);
    return rowKey === undefined ? { ctx } : { ctx, rowKey };
  }

  function sessionOf(sessionId: string) {
    if (!deps.sessions.present) throw new Refusal(503, t('noSessionManager'));
    const session = deps.sessions.use.getSession(sessionId);
    if (!session) throw new Refusal(404, t('sessionMissing', { session: sessionId }));
    return session;
  }

  /** 输入按声明的字段校验并解析：拒收多余的键，类型、必填与可选项不对的逐项列出 */
  function inputOf(fields: ActionInputFields, input: unknown = {}): Record<string, unknown> {
    if (!isRecord(input)) throw new Refusal(400, t('inputNotObject'));
    const extra = Object.keys(input).filter(key => !Object.hasOwn(fields, key));
    if (extra.length > 0) throw new Refusal(400, t('inputExtraKeys', { keys: extra }));
    const issues = validateConfig(fields, input);
    if (issues.length > 0) {
      const reasons = issues.map(issue => t('inputIssue', { path: issue.path, reason: issue.text }));
      throw new Refusal(400, t('inputInvalid', { issues: textClauses(reasons) }), issues);
    }
    return parseConfig(fields, input);
  }

  /** 插件前端数据源的 input 查询参数：一个 JSON 字符串；没给时按空对象核 */
  function queryInput(value: unknown): unknown {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new Refusal(400, t('inputNotJsonString'));
    try {
      return JSON.parse(value);
    } catch {
      throw new Refusal(400, t('inputBadJson'));
    }
  }

  /** 插件前端的数据源返回的值要能转成 JSON，不能的按形状不对处理 */
  function jsonData(entry: PageEntry, source: string, raw: unknown): unknown {
    let text: string | undefined;
    try {
      text = JSON.stringify(raw);
    } catch (err) {
      throw breach(entry, source, t('notJson', { error: textOf(err) }));
    }
    if (text === undefined) throw breach(entry, source, t('notJsonValue'));
    return raw;
  }

  /** 插件的数据源返回的形状不对：记告警，这一块显示出错 */
  function breach(entry: PageEntry, componentId: string, problem: TextRef): Refusal {
    const message = t('breach', { source: componentId, problem });
    logger.warn(`页面 ${entry.definition.key}（${entry.instance}）的${message.source}`);
    return new Refusal(500, message);
  }

  /** 表格的行：核 rowKey 与 visibleWhen 指名的字段，图片列换成 /api/media 地址，文件列换成下载句柄 */
  function rowsOf(entry: PageEntry, table: Extract<SourceComponent, { type: 'table' }>, raw: unknown) {
    if (!Array.isArray(raw)) throw breach(entry, table.id, t('wantRows'));
    const flags = (table.rowActions ?? []).flatMap(rowAction => rowAction.visibleWhen ?? []);
    const media = table.columns.filter(column => isMediaColumn(column.kind));
    const seen = new Set<string>();
    return raw.map((row: unknown, i) => {
      if (!isRecord(row)) throw breach(entry, table.id, t('rowNotObject', { row: i + 1 }));
      const key = row[table.rowKey];
      if (!isName(key) || seen.has(key)) {
        throw breach(entry, table.id, t('rowKeyInvalid', { row: i + 1, key: table.rowKey }));
      }
      seen.add(key);
      for (const flag of flags) {
        if (typeof row[flag] !== 'boolean')
          throw breach(entry, table.id, t('rowFlagInvalid', { row: i + 1, key: flag }));
      }
      const out: Record<string, unknown> = { ...(row as TableRow) };
      for (const column of media) {
        const uri = row[column.key];
        if (uri === undefined || uri === null || uri === '') continue;
        if (typeof uri !== 'string' || !isStorageUri(uri)) {
          throw breach(entry, table.id, t('rowUriInvalid', { row: i + 1, key: column.key }));
        }
        if (column.kind === 'image') out[column.key] = `/api/media?${new URLSearchParams({ uri })}`;
        else {
          const name = uri.slice(uri.lastIndexOf('/') + 1);
          out[column.key] = { name, handle: deps.signFile(uri, name) } satisfies FileCell;
        }
      }
      return out;
    });
  }

  /** 按组件种类核数据源返回的形状 */
  function shaped(entry: PageEntry, source: CheckedSource, raw: unknown): unknown {
    const component = source.component;
    switch (component.type) {
      case 'table':
        return rowsOf(entry, component, raw);
      case 'markdown':
        if (!isText(raw)) throw breach(entry, component.id, t('wantText'));
        return raw;
      case 'info':
        if (!Array.isArray(raw) || !raw.every(item => isRecord(item) && isText(item.label))) {
          throw breach(entry, component.id, t('wantInfo'));
        }
        return raw;
    }
  }

  /**
   * 调插件的数据源或动作的处理函数：抛错时宿主记一行告警再抛出（what 写哪个实例、页面与数据源或动作），插件的失败在宿主的日志里
   * 查得到，动作出错提示的「查看日志」链到宿主
   */
  async function logged<T>(what: string, call: () => T | Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      logger.warn(`${what}：${toSource(textOf(err))}`);
      throw err;
    }
  }

  /** 执行一次调用：闸门拒的回它的状态码；插件抛的回 500 与原因，挂着文字对象且 status 在 400–599 的（TextError）用它的 status */
  async function guarded<T>(run: () => Promise<Reply<T>>): Promise<Reply<T>> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof Refusal) {
        return {
          status: err.status,
          body: err.issues ? { error: err.reason, issues: issueViews(err.issues) } : { error: err.reason },
        };
      }
      const status = isTextError(err) ? (err as { status?: unknown }).status : undefined;
      const code = typeof status === 'number' && status >= 400 && status < 600 ? status : 500;
      return { status: code, body: { error: textOf(err) } };
    }
  }

  function invalidate(instance: string, pageKey: string, componentId?: string, sessionId?: string): void {
    const key = JSON.stringify([instance, pageKey, componentId ?? null, sessionId ?? null]);
    const open = windows.get(key);
    if (open) {
      open.again = true;
      return;
    }
    const event: WebuiAdminEvent = { type: 'page.invalidate', instance, pageKey, componentId, sessionId };
    deps.send(event);
    const slot = {
      again: false,
      timer: setTimeout(function close() {
        if (!slot.again) {
          windows.delete(key);
          return;
        }
        slot.again = false;
        deps.send(event);
        slot.timer = setTimeout(close, INVALIDATE_WINDOW_MS);
      }, INVALIDATE_WINDOW_MS),
    };
    windows.set(key, slot);
  }

  /** 会话面板的 applies：抛错、超时或没回布尔值都按不适用，记一条告警 */
  async function applies(entry: PageEntry, session: PanelSession): Promise<boolean> {
    const { definition } = entry;
    if (!definition.applies) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const verdict = await Promise.race([
        Promise.resolve().then(() => definition.applies?.(session)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`超过 ${APPLIES_TIMEOUT_MS} 毫秒没有答复`)), APPLIES_TIMEOUT_MS);
        }),
      ]);
      if (typeof verdict !== 'boolean') throw new Error('没有回布尔值');
      return verdict;
    } catch (err) {
      logger.warn(
        `会话面板页面 ${entry.definition.key}（${entry.instance}）的 applies 出错，按不适用处理: ${toSource(textOf(err))}`,
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    addPage(definition: PageDefinition, instance: string): () => void {
      const refuse = (problems: string[]) => {
        logger.error(
          `页面 ${String((definition as { key?: unknown } | null)?.key)}（${instance}）没过登记校验，未登记：${problems.join('；')}`,
        );
        return () => {};
      };
      const result = checkPage(definition);
      if (!result.ok) return refuse(result.problems);
      const key = keyOf(instance, definition.key);
      const entry: PageEntry = { instance, definition, checked: result.page, opened: new Map() };
      if (result.page.kind === 'frame') {
        const { entry: path, host } = result.page.frame;
        const hosted = frameDirOf(result.page.frame, instance);
        if ('problem' in hosted) return refuse([hosted.problem]);
        const token = randomToken();
        const src = `/frames/${token}/${path.split('/').map(encodeURIComponent).join('/')}`;
        entry.frame = { dir: hosted.dir, token, view: { src, host } };
      }
      pages.set(key, entry);
      deps.send({ type: 'plugins.changed' });
      // 插件重载时撤回与重新登记几乎同时，界面多半看不到页面不在的那一刻：打开着的这一页要换成新一次激活的数据
      invalidate(instance, definition.key);
      return () => {
        if (pages.get(key) !== entry) return;
        pages.delete(key);
        deps.send({ type: 'plugins.changed' });
      };
    },

    addNotice(notice: Notice, instance: string): () => void {
      const problems = checkNotice(notice, pageKey => pages.get(keyOf(instance, pageKey))?.checked.placement);
      if (problems.length > 0) {
        logger.error(
          `提示 ${String((notice as { id?: unknown } | null)?.id)}（${instance}）没过登记校验，未登记：${problems.join('；')}`,
        );
        return () => {};
      }
      const key = keyOf(instance, notice.id);
      const entry = { instance, notice };
      notices.set(key, entry);
      deps.send({ type: 'attention.changed' });
      return () => {
        if (notices.get(key) !== entry) return;
        notices.delete(key);
        deps.send({ type: 'attention.changed' });
      };
    },

    /** 登记着的提示，带所属实例 */
    notices: () => [...notices.values()].map(({ instance, notice }) => ({ instance, ...notice })),

    invalidate,

    /** 页面的位置；没登记的回 undefined */
    placementOf: (ref: PageRef) => pages.get(keyOf(ref.instance, ref.pageKey))?.checked.placement,

    /**
     * GET /api/pages：声明式页面的声明经 JSON 下发时函数随之去掉；插件前端页面按字段组装，不带模块、入口与数据源。声明了 applies
     * 的写上 conditional
     */
    views: (): PageView[] =>
      sorted().map(({ instance, definition, checked, frame }) => {
        const conditional = definition.applies !== undefined && { conditional: true as const };
        return frame
          ? {
              instance,
              key: definition.key,
              title: definition.title,
              icon: definition.icon,
              placement: checked.placement,
              order: definition.order,
              ...(checked.actions.size > 0 && { actions: Object.fromEntries(checked.actions) }),
              ...conditional,
              frame: frame.view,
            }
          : {
              ...(definition as Omit<DeclarativePageView, 'instance' | 'placement'>),
              instance,
              placement: checked.placement,
              ...conditional,
            };
      }),

    /** 插件前端的 webui/ 目录：token 是这一次登记的；页面撤回或重新登记后旧的找不到 */
    frameDir: (token: string): string | undefined =>
      [...pages.values()].find(entry => entry.frame?.token === token)?.frame?.dir,

    /** 这个会话适用的会话面板页面，按页面的先后 */
    panelPages: (sessionId: unknown): Promise<Reply<PanelPagesResponse>> =>
      guarded(async () => {
        const session = sessionOf(requiredName(sessionId, 'sessionId'));
        const target: PanelSession = { sessionId: session.id, kind: session.kind };
        const candidates = sorted().filter(entry => entry.checked.placement === 'session');
        const verdicts = await Promise.all(candidates.map(entry => applies(entry, target)));
        const refs: PageRef[] = candidates
          .filter((entry, i) => verdicts[i] && pages.get(keyOf(entry.instance, entry.definition.key)) === entry)
          .map(entry => ({ instance: entry.instance, pageKey: entry.definition.key }));
        return { status: 200, body: { pages: refs } };
      }),

    /**
     * 取一个组件的数据；query 只收 sessionId（会话面板）与 rowKey（详情里的组件）。插件前端页面的 componentId 是数据源名，
     * query 只收 sessionId（会话面板）与 input（声明了输入的数据源）
     */
    data: (
      instance: string,
      pageKey: string,
      componentId: string,
      query: Record<string, unknown>,
      base: PageContext,
    ): Promise<Reply<PageDataResponse | FrameDataResponse>> =>
      guarded(async () => {
        const entry = entryOf(instance, pageKey);
        const { checked } = entry;
        if (checked.kind === 'frame') {
          const source = checked.sources.get(componentId);
          if (!source) throw new Refusal(404, t('noSource', { page: pageKey, source: componentId }));
          onlyKeys(query, [
            ...(checked.placement === 'session' ? ['sessionId'] : []),
            ...(source.input ? ['input'] : []),
          ]);
          const input = source.input ? inputOf(source.input, queryInput(query.input)) : undefined;
          const ctx = contextOf(entry, query.sessionId, base);
          const data = jsonData(
            entry,
            componentId,
            await logged(`页面 ${pageKey}（${instance}）的数据源 ${componentId} 没取到`, () =>
              source.data({ input, ctx }),
            ),
          );
          return { status: 200, body: { data }, render: RAW };
        }
        const source = checked.sources.get(componentId);
        if (!source) throw new Refusal(404, t('noComponent', { page: pageKey, component: componentId }));
        const args = argsOf(entry, source.inDetail, query, base);
        const fetched = await logged(`页面 ${pageKey}（${instance}）的数据源 ${componentId} 没取到`, () =>
          source.component.data(args),
        );
        const body = { data: shaped(entry, source, fetched) };
        return source.component.type === 'markdown' ? { status: 200, body, render: MARKDOWN } : { status: 200, body };
      }),

    /** 调一个动作；body 只收 sessionId（会话面板）、rowKey（行动作）与 input（声明了输入的动作） */
    act: (
      instance: string,
      pageKey: string,
      name: string,
      body: unknown,
      base: PageContext,
      from: string,
    ): Promise<Reply<PageActionResponse>> =>
      guarded(async () => {
        const entry = entryOf(instance, pageKey);
        const action = entry.checked.actions.get(name);
        if (!action) throw new Refusal(404, t('noAction', { page: pageKey, action: name }));
        if (!isRecord(body)) throw new Refusal(400, t('requestNotObject'));
        onlyKeys(body, [
          ...(entry.checked.placement === 'session' ? ['sessionId'] : []),
          ...(action.row ? ['rowKey'] : []),
          ...(action.input ? ['input'] : []),
        ]);
        const rowKey = action.row ? requiredName(body.rowKey, 'rowKey') : undefined;
        const input = action.input ? inputOf(action.input, body.input) : undefined;
        const ctx = contextOf(entry, body.sessionId, base);
        if (action.effect !== 'read') {
          logger.info(`页面动作 ${name}（${action.effect}）：${instance} 的页面 ${pageKey}，来自 ${from}`);
        }
        const result: unknown = await logged(`页面 ${pageKey}（${instance}）的动作 ${name} 没做成`, () =>
          action.handler(rowKey === undefined ? { input, ctx } : { rowKey, input, ctx }),
        );
        if (result !== undefined && !isText(result)) {
          logger.warn(`页面 ${pageKey}（${instance}）的动作 ${name} 返回的不是一句话，按失败处理`);
          throw new Refusal(500, t('notASentence', { action: name }));
        }
        return { status: 200, body: result === undefined ? {} : { message: result } };
      }),

    /** 点开一个网页组件：发新的 token，这个组件上一次的随即失效 */
    openWebpage: (
      instance: string,
      pageKey: string,
      componentId: string,
      body: unknown,
      base: PageContext,
    ): Promise<Reply<WebpageOpenResponse>> =>
      guarded(async () => {
        const entry = entryOf(instance, pageKey);
        const { checked } = entry;
        const webpage = checked.kind === 'declarative' ? checked.webpages.get(componentId) : undefined;
        if (!webpage) throw new Refusal(404, t('noComponent', { page: pageKey, component: componentId }));
        if (!isRecord(body)) throw new Refusal(400, t('requestNotObject'));
        const args = argsOf(entry, webpage.inDetail, body, base);
        const token = randomToken();
        entry.opened.set(componentId, {
          token,
          file: path =>
            logged(`页面 ${pageKey}（${instance}）的网页 ${componentId} 的文件 ${path} 没取到`, () =>
              webpage.component.file({ ...args, path }),
            ),
        });
        return { status: 200, body: { token, src: `/webpages/${token}/index.html` } };
      }),

    /** 关掉点开的网页：token 不再认；已经失效的不做什么 */
    closeWebpage(token: string): void {
      for (const { opened } of pages.values())
        for (const [componentId, open] of opened) if (open.token === token) opened.delete(componentId);
    },

    /** 点开着的网页的一个文件；token 不认、插件没有这个文件时回 undefined */
    webpageFile: async (token: string, path: string): Promise<WebpageFile | undefined> =>
      [...pages.values()]
        .flatMap(({ opened }) => [...opened.values()])
        .find(open => open.token === token)
        ?.file(path),

    /** 停用时清掉合并窗口的计时器 */
    dispose(): void {
      for (const { timer } of windows.values()) clearTimeout(timer);
      windows.clear();
    },
  };
}

export type PageRegistry = ReturnType<typeof createPageRegistry>;
