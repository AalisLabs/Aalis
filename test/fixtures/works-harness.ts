import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { Judgment, UserIdentity, Verdict } from '../../packages/api-authority/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { type WorksSite, worksSite } from '../../packages/api-publish/src/index.js';
import { type ReachRequest, reach } from '../../packages/api-reach/src/index.js';
import { type LocalFiles, storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sitePlugin from '../../packages/plugin-publish-cloudflare/src/index.js';
import reviewPlugin from '../../packages/plugin-publish-review/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { type FakePages, startFakePages } from './fake-pages.js';
import { type MemoryFiles, memoryStorage } from './memory-files.js';
import { type PageHost, pageHost } from './page-host.js';
import { webStream } from './web-stream.js';

// ════════════════════════════════════════════════════════════
// 起作品站与发布审核两个插件：作品站连本机的 Pages 替身，网络服务直接用 fetch；工具表记下登记，处理函数直接调，approveFor
// 是替身（记下判定，按 approveFor 给结局）；触及、本机文件视图与存储是替身，页面登记在真实的登记表里（见 page-host.ts）。
// 会话的当前目录与触及的范围都是临时目录下的 project（越界的读要问，boundary 为 deny 时直接拒；asked 里的路径在范围内也要问；
// 不给批准函数时有要问的就拒）；本机文件视图读真实的文件；插件私有目录的内容在 stored 里。owner 是 webui 的 console。
// ════════════════════════════════════════════════════════════

export const OWNER = { platform: 'webui', userId: 'console' } as const;

type Spec = Omit<RegisteredTool, 'pluginName'>;

/** 只读的本机文件视图，同宿主的：列目录给真实路径接上名字、先目录后文件各按名字排，stat 给真实路径；列过的目录记进 listed */
function fsView(listed: string[]): Pick<LocalFiles, 'list' | 'stat' | 'createReadStream'> {
  const entry = (path: string, name: string) => {
    const stat = statSync(path);
    return { name, path, isDirectory: stat.isDirectory(), size: stat.size, mtime: '', ext: '' };
  };
  return {
    async list(dir) {
      const real = realpathSync(dir);
      listed.push(real);
      return readdirSync(real)
        .map(name => entry(join(real, name), name))
        .sort((a, b) => (a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name)));
    },
    async stat(path) {
      return { ...entry(realpathSync(path), ''), birthtime: '', mode: 0 };
    },
    async createReadStream(path) {
      return webStream(createReadStream(realpathSync(path)));
    },
  };
}

export interface Harness {
  readonly fake: FakePages;
  /** 作品站服务 */
  readonly site: WorksSite;
  /** 临时目录；其下的 project 是会话的当前目录与触及的范围 */
  readonly root: string;
  readonly project: string;
  /** 调用所在回合的中止信号 */
  turn: AbortController;
  /** 交给 approveFor 的判定 */
  readonly judged: Judgment[][];
  /** 插件的日志 */
  readonly logs: string[];
  /** 本机文件视图列过的目录 */
  readonly listed: string[];
  /** 每次交触及的路径（交之前调 onRequire） */
  readonly required: string[][];
  onRequire: (paths: readonly string[]) => void;
  /** 存储里的文件：地址 → 内容 */
  readonly stored: MemoryFiles;
  /** 每次写存储之前调；抛错就是没写成 */
  onStore: (uri: string) => void | Promise<void>;
  /** 作品管理页与浏览器上传页 */
  readonly pages: PageHost;
  /** approveFor 的结局；缺省都准 */
  approveFor: (judgments: readonly Judgment[]) => Verdict;
  /** 越界的读：问，还是直接拒 */
  boundary: 'ask' | 'deny';
  /** 在范围内也要问的路径（如受保护的文件） */
  readonly asked: Set<string>;
  /** 在临时目录下写一个文件（连同上级） */
  write(path: string, content: string | Uint8Array): string;
  /** 备一份稿子，备成了就发，交回发布的结果；没备成时交回备稿的结果 */
  publish(args: Record<string, unknown>, people?: readonly UserIdentity[]): Promise<Record<string, unknown>>;
  /** 调一个工具；people 是这一轮的人，缺省是 owner */
  call(name: string, args: Record<string, unknown>, people?: readonly UserIdentity[]): Promise<Record<string, unknown>>;
  /** 停用发布审核插件再起，私有目录的内容照旧 */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const fake = await startFakePages();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'works-publish-')));
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });

  const hub = new LogHub();
  const logs: string[] = [];
  hub.onEntry(entry => logs.push(entry.message));
  const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
  const host = app.bind({ provide, site: worksSite });
  const registered = new Map<string, Spec>();
  host.provide.use(tools, {
    register: (tool: Spec) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  host.provide.use(network, {
    fetchFixed: (_caller: string, url: string, init?: RequestInit) => fetch(url, init),
  } as never);
  const listed: string[] = [];
  const stored: MemoryFiles = new Map();
  const memory = memoryStorage(stored);
  host.provide.use(storage, {
    ...memory,
    local: () => fsView(listed) as LocalFiles,
    async writeFile(uri, data) {
      await h.onStore(uri);
      await memory.writeFile(uri, data);
    },
  });
  const pages = pageHost();
  host.provide.use(webuiServer, pages.service);

  const h: Harness = {
    fake,
    site: host.site.use,
    root,
    project,
    turn: new AbortController(),
    judged: [],
    logs,
    listed,
    required: [],
    onRequire: () => {},
    stored,
    onStore: () => {},
    pages,
    approveFor: () => ({ ok: true }),
    boundary: 'ask',
    asked: new Set(),
    write(path, content) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
    async publish(args, people) {
      const prepared = await h.call('site_prepare', args, people);
      return prepared.error ? prepared : h.call('site_publish', { name: args.name, draft: prepared.draft }, people);
    },
    async call(name, args, people = [OWNER]) {
      const tool = registered.get(name);
      if (!tool) throw new Error(`${name} 没有登记`);
      // 同执行器：处理函数抛错转成 { error }
      const result = await tool
        .handler(args, {
          sessionId: 'webui:s1',
          platform: 'webui',
          people,
          turnId: 't1',
          callId: 'c1',
          signal: h.turn.signal,
          approveFor: async judgments => {
            h.judged.push([...judgments]);
            return h.approveFor(judgments);
          },
        })
        .catch((err: Error) => JSON.stringify({ error: err.message }));
      return JSON.parse(typeof result === 'string' ? result : result.content);
    },
    async restart() {
      await app.plugins.reload(reviewPlugin.name);
    },
    async stop() {
      await app.stop();
      pages.dispose();
      await fake.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  const within = (path: string) => path === project || path.startsWith(project + sep);
  host.provide.use(reach, {
    forCall: async () => ({
      at: (input: string | undefined) => resolve(project, input || '.'),
      async require(requests: readonly ReachRequest[], approve?: (j: readonly Judgment[]) => Promise<Verdict>) {
        const paths = requests.flatMap(r => ('path' in r ? [r.path] : []));
        h.onRequire(paths);
        h.required.push(paths);
        const outside = requests.filter(r => 'path' in r && !within(r.path));
        if (outside.length > 0 && h.boundary === 'deny') {
          return { allowed: false, message: '越界的读直接拒绝' };
        }
        // 同触及：不给批准函数时有要问的就拒，写明第一个
        const held = paths.find(path => !within(path) || h.asked.has(path));
        if (!approve && held) return { allowed: false, message: `读 ${held}：要 owner 批准，这里没有可用的审批` };
        const verdict = await approve?.(
          requests.map(r =>
            'path' in r && !within(r.path)
              ? { ok: true, inRange: false, ask: `读 ${r.path}：不在这个会话可读的范围里` }
              : 'path' in r && h.asked.has(r.path)
                ? { ok: true, inRange: true, ask: `读 ${r.path}：受保护的路径` }
                : { ok: true, inRange: true },
          ),
        );
        return verdict?.ok === false ? { allowed: false, message: String(verdict.reason) } : { allowed: true };
      },
    }),
  } as never);

  await app.plugins.register(sitePlugin, {
    accountId: fake.accountId,
    projectName: fake.projectName,
    apiToken: fake.token,
    apiBase: fake.url,
  });
  await app.plugins.register(reviewPlugin, {});
  return h;
}
