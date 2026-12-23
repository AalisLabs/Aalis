import type { SessionInfo } from '../../packages/api-session-manager/src/index.js';
import type {
  DeclarativePageView,
  PageActionResponse,
  PageView,
  WebpageOpenResponse,
  WebUIService,
} from '../../packages/api-webui/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { createPageRegistry, type Reply } from '../../packages/plugin-webui-server/src/pages.js';
import { fixedRef } from './service-ref.js';

// ════════════════════════════════════════════════════════════
// 页面插件的测试台：webui-server 的真实登记表（质量门槛、闸门、合并 invalidate）包成 WebUIService 交给插件，
// 不监听端口。页面没过门槛时登记表记 error，用例读 logs 断言；invalidate 另记下每一次原样的调用，不受合并窗口影响。
// 数据源与动作经同一套闸门调用，调用者是 owner（webui:console），没有 i18n（语言链为空）。交来的文字对象原样留着，不经出口渲染。
// 插件前端页面同样经 data 取数据源：声明了输入的数据源照协议把输入写成 JSON 字符串，放在 query 的 input 里。
// 文件单元格的句柄一律签成 `signed:<地址>`。
// ════════════════════════════════════════════════════════════

interface PageHostOptions {
  /** 会话面板要核的会话；缺省没有会话 */
  sessions?: (sessionId: string) => SessionInfo | undefined;
}

interface InvalidateCall {
  instance: string;
  pageKey: string;
  componentId?: string;
  sessionId?: string;
}

const CTX = { caller: { platform: 'webui', userId: 'console' } };

export function pageHost(opts: PageHostOptions = {}) {
  /** warn 与 error 级日志：页面没过门槛、数据源返回的形状不对、applies 出错 */
  const logs: string[] = [];
  const invalidations: InvalidateCall[] = [];
  const quiet = () => {};
  const logger: Logger = {
    debug: quiet,
    info: quiet,
    warn: (...args: unknown[]) => void logs.push(`warn ${args.map(String).join(' ')}`),
    error: (...args: unknown[]) => void logs.push(`error ${args.map(String).join(' ')}`),
    child: () => logger,
  };
  const registry = createPageRegistry({
    logger,
    send: quiet,
    sessions: fixedRef({ getSession: (id: string) => opts.sessions?.(id) }),
    signFile: uri => `signed:${uri}`,
  });
  const service: WebUIService = {
    getPort: () => 0,
    getHost: () => '127.0.0.1',
    addPage: registry.addPage,
    addNotice: registry.addNotice,
    invalidate(instance, pageKey, componentId, sessionId) {
      invalidations.push({
        instance,
        pageKey,
        ...(componentId === undefined ? {} : { componentId }),
        ...(sessionId === undefined ? {} : { sessionId }),
      });
      registry.invalidate(instance, pageKey, componentId, sessionId);
    },
  };

  /** 按页面 key 找到登记着的页面；没登记就报错 */
  function registered(pageKey: string): PageView {
    const found = registry.views().find(page => page.key === pageKey);
    if (!found) throw new Error(`页面 ${pageKey} 没有登记；日志：${logs.join(' | ')}`);
    return found;
  }

  /** 按页面 key 找到声明式页面；没登记或是插件前端页面就报错 */
  function view(pageKey: string): DeclarativePageView {
    const found = registered(pageKey);
    if (found.frame) throw new Error(`页面 ${pageKey} 是插件前端页面`);
    return found;
  }

  return {
    service,
    logs,
    invalidations,
    /** 登记着的页面（界面拿到的样子） */
    pages: () => registry.views(),
    view,
    /** 登记着的提示，带所属实例 */
    notices: () => registry.notices(),
    /** 取一个组件（插件前端页面是数据源）的数据：不是 200 就抛出，带状态码与原因 */
    async data<T = unknown>(pageKey: string, componentId: string, query: Record<string, unknown> = {}): Promise<T> {
      const reply = await registry.data(registered(pageKey).instance, pageKey, componentId, query, CTX);
      if (reply.status !== 200) throw new Error(`${reply.status} ${JSON.stringify(reply.body)}`);
      return (reply.body as { data: T }).data;
    },
    /** 调一个动作，原样回状态码与回包 */
    act: (pageKey: string, action: string, body: Record<string, unknown> = {}): Promise<Reply<PageActionResponse>> =>
      registry.act(registered(pageKey).instance, pageKey, action, body, CTX, 'test'),
    /** 点开一个网页组件，交回按路径取文件的函数：同宿主的托管地址，关掉、再点开、页面撤回之后什么都取不到 */
    async webpage(pageKey: string, componentId: string, body: Record<string, unknown> = {}) {
      const reply = await registry.openWebpage(registered(pageKey).instance, pageKey, componentId, body, CTX);
      if (reply.status !== 200) throw new Error(`${reply.status} ${JSON.stringify(reply.body)}`);
      const { token } = reply.body as WebpageOpenResponse;
      return (path: string) => registry.webpageFile(token, path);
    },
    /** 这个会话适用的会话面板页面的 key */
    async panels(sessionId: string): Promise<string[]> {
      const reply = await registry.panelPages(sessionId);
      if (reply.status !== 200) throw new Error(`${reply.status} ${JSON.stringify(reply.body)}`);
      return (reply.body as { pages: Array<{ pageKey: string }> }).pages.map(ref => ref.pageKey);
    },
    /** 清掉合并窗口的计时器 */
    dispose: () => registry.dispose(),
  };
}

export type PageHost = ReturnType<typeof pageHost>;

/** 页面动作的回执或报错 */
export const replyOf = ({ body }: { body: object }) =>
  'message' in body ? body.message : (body as { error: unknown }).error;
