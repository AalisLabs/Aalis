import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { ApprovalOutcome, ApprovalRequest } from '../../packages/api-approval/src/index.js';
import { approvals } from '../../packages/api-approval/src/index.js';
import { authority, type Judgment, type Verdict } from '../../packages/api-authority/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { type WorksSite, worksSite } from '../../packages/api-publish/src/index.js';
import { type ReachRequest, reach } from '../../packages/api-reach/src/index.js';
import { type LocalFiles, storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, LogHub, provide } from '../../packages/core/src/index.js';
import reviewPlugin from '../../packages/plugin-publish-review/src/index.js';
import sitePlugin from '../../packages/plugin-works-site/src/index.js';
import { type FakePages, startFakePages } from './fake-pages.js';

// ════════════════════════════════════════════════════════════
// 起作品站与发布审核两个插件：作品站连本机的 Pages 替身，网络服务直接用 fetch；工具表记下登记，处理函数直接调；触及、本机
// 文件视图、审批与权限是替身。会话的当前目录与触及的范围都是临时目录下的 project（越界的读要问，boundary 为 deny 时直接拒）；
// 本机文件视图读真实的文件。owner 是 webui 的 console。
// ════════════════════════════════════════════════════════════

export const OWNER = { platform: 'webui', userId: 'console' } as const;

type Spec = Omit<RegisteredTool, 'pluginName'>;

/** 只读的本机文件视图，同宿主的：列目录给真实路径接上名字、先目录后文件各按名字排，stat 给真实路径；列过的目录记进 listed */
function fsView(listed: string[]): LocalFiles {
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
    async readFile(path) {
      return readFileSync(realpathSync(path));
    },
  } as LocalFiles;
}

export interface Harness {
  readonly fake: FakePages;
  /** 作品站服务 */
  readonly site: WorksSite;
  /** 临时目录；其下的 project 是会话的当前目录与触及的范围 */
  readonly root: string;
  readonly project: string;
  /** 审批服务收到的请求与随请求交来的中止信号 */
  readonly cards: ApprovalRequest[];
  readonly cardSignals: Array<AbortSignal | undefined>;
  /** 调用所在回合的中止信号 */
  readonly turn: AbortController;
  /** 交给 approveFor 的判定 */
  readonly judged: Judgment[][];
  /** 插件的日志 */
  readonly logs: string[];
  /** 本机文件视图列过的目录 */
  readonly listed: string[];
  /** 审批的结局；缺省批准 */
  answer: (req: ApprovalRequest) => ApprovalOutcome;
  /** approveFor 的结局；缺省都准 */
  approveFor: (judgments: readonly Judgment[]) => Verdict;
  /** 越界的读：问，还是直接拒 */
  boundary: 'ask' | 'deny';
  /** 在临时目录下写一个文件（连同上级） */
  write(path: string, content: string | Uint8Array): string;
  /** 调发布工具，交回解析过的结果 */
  publish(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
}

export async function startHarness(
  options: {
    grants?:
      | readonly Record<string, string | boolean>[]
      | ((root: string, identity: string) => readonly Record<string, string | boolean>[]);
    people?: readonly { platform: string; userId: string }[];
  } = {},
): Promise<Harness> {
  const fake = await startFakePages();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'works-publish-')));
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });

  const hub = new LogHub();
  const logs: string[] = [];
  hub.onEntry(entry => logs.push(entry.message));
  const app = new App({ logHub: hub, logLevel: 'debug' });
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
  host.provide.use(storage, { local: () => fsView(listed) } as never);
  host.provide.use(authority, {
    isOwner: (platform: string, userId?: string) => platform === OWNER.platform && userId === OWNER.userId,
  } as never);

  const h: Harness = {
    fake,
    site: host.site.use,
    root,
    project,
    cards: [],
    cardSignals: [],
    turn: new AbortController(),
    judged: [],
    logs,
    listed,
    answer: req => ({ approvalId: String(h.cards.indexOf(req)), approved: true }),
    approveFor: () => ({ ok: true }),
    boundary: 'ask',
    write(path, content) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
    publish(args) {
      return h.call('site_publish', args);
    },
    async call(name, args) {
      const tool = registered.get(name);
      if (!tool) throw new Error(`${name} 没有登记`);
      // 同执行器：处理函数抛错转成 { error }
      const result = await tool
        .handler(args, {
          sessionId: 'webui:s1',
          platform: 'webui',
          people: options.people ?? [OWNER],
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
    async stop() {
      await app.stop();
      await fake.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  host.provide.use(approvals, {
    request: async (req: ApprovalRequest, signal?: AbortSignal) => {
      h.cards.push(req);
      h.cardSignals.push(signal);
      return h.answer(req);
    },
    list: () => [],
  } as never);
  const within = (path: string) => path === project || path.startsWith(project + sep);
  host.provide.use(reach, {
    forCall: async () => ({
      at: (input: string | undefined) => resolve(project, input || '.'),
      async require(requests: readonly ReachRequest[], approve?: (j: readonly Judgment[]) => Promise<Verdict>) {
        const outside = requests.filter(r => 'path' in r && !within(r.path));
        if (outside.length > 0 && h.boundary === 'deny') {
          return { allowed: false, message: '越界的读直接拒绝' };
        }
        const verdict = await approve?.(
          requests.map(r =>
            'path' in r && !within(r.path)
              ? { ok: true, inRange: false, ask: `读 ${r.path}：不在这个会话可读的范围里` }
              : { ok: true, inRange: true },
          ),
        );
        return verdict?.ok === false ? { allowed: false, message: String(verdict.reason) } : { allowed: true };
      },
    }),
  } as never);

  await app.plugin(sitePlugin, {
    accountId: fake.accountId,
    projectName: fake.projectName,
    apiToken: fake.token,
    apiBase: fake.url,
  });
  await app.plugin(reviewPlugin, {
    scopedGrants: JSON.stringify(
      typeof options.grants === 'function'
        ? options.grants(root, host.site.use.management?.identity ?? '')
        : (options.grants ?? []),
    ),
  });
  return h;
}
