import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptContribution } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { projectInstructions } from '../../packages/plugin-reach/src/instructions.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 项目指令文件与它们引用的在断开的网络盘上：看它的系统调用不回来、也叫停不了，每一次占着线程池的一个线程，线程池缺省一共四个，占满了
// 整个进程的文件读写都停住。一块盘至多占一个，一次加载合计有时限，按停止随即停下，盘回来了照常带。
// ════════════════════════════════════════════════════════════

/**
 * 一块盘的替身：dir 设了之后，落在它里面的系统调用（calls 给了的只算这几样）停到 back 落定才往下走。stuck 是此刻停着的几次，most 是
 * 同时停过的最多几次
 */
const disk = {
  dir: undefined as string | undefined,
  calls: undefined as readonly string[] | undefined,
  back: Promise.resolve(),
  stuck: 0,
  most: 0,
};
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return join(real(dirname(path)), basename(path));
    }
  };
  /** 落在盘里的先停住；作用在链接本身的（own）按链接自己在哪算 */
  const onDisk =
    <A extends unknown[], R>(name: string, call: (path: string, ...rest: A) => Promise<R>, own = false) =>
    async (path: string, ...rest: A): Promise<R> => {
      const plain = path.replace(/^\/\.nofollow(?=\/)/, '');
      const at = own ? join(real(dirname(plain)), basename(plain)) : real(plain);
      if (disk.dir && `${at}/`.startsWith(`${disk.dir}/`) && (disk.calls?.includes(name) ?? true)) {
        disk.most = Math.max(disk.most, ++disk.stuck);
        await disk.back;
        disk.stuck--;
      }
      return call(path, ...rest);
    };
  return {
    ...fs,
    stat: onDisk('stat', fs.stat as never),
    lstat: onDisk('lstat', fs.lstat as never, true),
    realpath: onDisk('realpath', fs.realpath as never),
    readlink: onDisk('readlink', fs.readlink as never, true),
    open: onDisk('open', fs.open as never),
  };
});

let dirs: ReachDirs;
let savedHome: string | undefined;
let mend = () => {};
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  mend();
  for (const app of apps.splice(0)) await app.stop();
  await mended();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

const put = (path: string, text: string): string => {
  writeFileSync(join(dir(dirname(path)), basename(path)), text);
  return path;
};
const link = (path: string, to: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(to, path);
  return path;
};
const nas = () => dir(join(dirs.base, 'nas'));
/** 那块盘断开，直到 mend；calls 给了的只有这几样系统调用不回来 */
const cut = (calls?: readonly string[]) => {
  disk.back = new Promise<void>(resolve => {
    mend = () => {
      disk.dir = undefined;
      resolve();
    };
  });
  Object.assign(disk, { dir: nas(), calls, most: 0 });
};

/** 停着的几次都往下走、各自读完了 */
const mended = async () => {
  await expect.poll(() => disk.stuck).toBe(0);
  await sleep(150);
};
/** 去看断开的盘，等到别人不再等它的时候停下 */
const giveUp = async (look: (signal: AbortSignal) => Promise<unknown>) => {
  await expect(look(AbortSignal.timeout(1200))).rejects.toThrow('timeout');
};

/** 一次加载：带上的各个文件（相对临时目录）、warn 各条的正文、用了多少毫秒 */
async function load(layers: readonly string[], options?: Parameters<typeof projectInstructions>[5]) {
  const warns: string[] = [];
  const from = performance.now();
  const found = await within(
    projectInstructions(
      layers,
      ['AALIS.md', 'AGENTS.md'],
      async path => realpathSync(path),
      dirs.user,
      { warn: (...args) => void warns.push(args.map(String).join(' ')) },
      options,
    ),
    9000,
  );
  const files = found.map(({ path }) => path.slice(dirs.base.length + 1));
  return { files, warns, ms: performance.now() - from };
}

describe('各层自己的指令文件', () => {
  it('只少没回话的那几层，各记一条 warn；头一次等 5 秒，之后不再等；盘回来了照带', async () => {
    const work = join(dirs.base, 'work');
    const layers = [work, join(work, 'a'), join(work, 'a', 'b'), join(work, 'a', 'b', 'c')];
    put(join(work, 'AALIS.md'), '根的');
    link(join(layers[1], 'AALIS.md'), put(join(nas(), 'a.md'), 'a 的'));
    put(join(layers[2], 'AGENTS.md'), 'b 的');
    link(join(layers[3], 'AALIS.md'), put(join(nas(), 'c.md'), 'c 的'));
    cut();
    const first = await load(layers);
    expect(first.files).toEqual(['work/AALIS.md', 'work/a/b/AGENTS.md']);
    expect(first.warns).toEqual([
      expect.stringContaining(`${layers[1]} 的项目指令文件`),
      expect.stringContaining(`${layers[3]} 的项目指令文件`),
    ]);
    expect(first.ms).toBeGreaterThan(4900);
    const again = await load(layers);
    expect(again.files).toEqual(first.files);
    expect(again.warns).toHaveLength(2);
    expect(again.ms).toBeLessThan(1000);
    mend();
    await mended();
    expect((await load(layers)).files).toEqual(
      ['AALIS.md', 'a/AALIS.md', 'a/b/AGENTS.md', 'a/b/c/AALIS.md'].map(name => `work/${name}`),
    );
  });
});

describe('引用', () => {
  it('没回话的当没引用，别的照带；头一次等 5 秒，之后不再等', async () => {
    const work = join(dirs.base, 'work');
    put(join(work, 'AALIS.md'), `@in.md @${join(nas(), 'x.md')} @${join(nas(), 'y.md')} @after.md`);
    for (const name of ['in.md', 'after.md']) put(join(work, name), name);
    cut();
    const first = await load([work]);
    expect(first).toMatchObject({ files: ['work/AALIS.md', 'work/in.md', 'work/after.md'], warns: [] });
    const again = await load([work]);
    expect(again.files).toEqual(first.files);
    expect(again.ms).toBeLessThan(1000);
    expect(disk.most).toBe(1);
  });
});

describe('一块盘至多占一个线程', () => {
  /** 五个项目，各按 write 用到那块盘上的一份；几个会话同时、前后几轮地看 */
  const projects = async (write: (work: string, target: string) => void, calls?: readonly string[]) => {
    const works = ['p1', 'p2', 'p3', 'p4', 'p5'].map(name => dir(join(dirs.base, name)));
    for (const work of works) write(work, put(join(nas(), `${basename(work)}.md`), '共用的约定'));
    cut(calls);
    await Promise.all(works.map(work => giveUp(signal => load([work], { signal }))));
    await Promise.all(works.map(work => load([work])));
    for (const work of works) await load([work]);
    expect(disk.most).toBe(1);
  };

  it('几个项目各引用那块盘上的一份', () => projects((work, target) => put(join(work, 'AALIS.md'), `@${target}`)));

  it('几个项目的指令文件各是链接，指到那块盘上的一份', () =>
    projects((work, target) => link(join(work, 'AALIS.md'), target)));

  it.each([
    ['打开时', 'open'],
    ['读链接时', 'readlink'],
  ])('几个项目的指令文件链接到同一份，看得到、%s不回来', (_name, call) => {
    link(join(nas(), 'shared.md'), 'p1.md');
    return projects(work => link(join(work, 'AALIS.md'), join(nas(), 'shared.md')), [call]);
  });
});

it('看之前就已经停下的不去看：从根起第一级就不回来时也随即抛出', async () => {
  const work = dir(join(dirs.base, 'work'));
  cut();
  disk.dir = `/${work.split('/')[1]}`;
  const loading = load([work], { signal: AbortSignal.abort(new Error('停下')) });
  await expect(within(loading, 1000)).rejects.toThrow('停下');
  expect(disk.most).toBe(0);
});

it('别的会话正在看的，等它回来再看，照样带上', async () => {
  const work = join(dirs.base, 'work');
  link(join(work, 'AALIS.md'), put(join(nas(), 'x.md'), '慢一点的'));
  cut();
  setTimeout(mend, 300);
  const loads = await Promise.all([load([work]), load([work]), load([work])]);
  expect(loads.map(({ files }) => files)).toEqual(Array(3).fill(['work/AALIS.md']));
  expect(disk.most).toBe(1);
});

describe('插件里', () => {
  /** 起触及插件；项目目录是 root。交回一轮开头的两份贡献与一轮中间的钩子各跑一次的办法 */
  async function start(root: string) {
    const { app, host } = await startReach(dirs);
    apps.push(app);
    const bound = app.bind({ contributions, hooks });
    const session = await projectSession(host.sessionManager.use, root);
    const opening = async (id: string, signal?: AbortSignal) => {
      const entry = bound.contributions.use
        .collect('agent:prompt')
        .find(each => each.key === `${reachPlugin.name}/${id}`);
      const view = { sessionId: session, platform: 'webui', inputs: [], signal, dryRun: false };
      const spec = entry?.spec as PromptContribution;
      return (await spec.build({ ...view, tools: new Set<string>(), messages: [] })) as string[] | null;
    };
    const midway = async (signal?: AbortSignal) => {
      const data = { messages: [], tools: [], acceptsImages: false, sessionId: session, platform: 'webui', signal };
      await bound.hooks.use.run('agent:llm:before', data);
      return data.messages.map(({ content }) => content as string);
    };
    return { app, host, session, opening, midway };
  }

  it('按停止随即停下：一轮开头的两份与一轮中间的钩子一样', async () => {
    const root = dir(join(dirs.user, 'proj'));
    const { host, session, opening, midway } = await start(root);
    link(join(root, 'AALIS.md'), put(join(nas(), 'x.md'), '共用的约定'));
    link(join(root, 'a', 'AALIS.md'), join(nas(), 'x.md'));
    const file = put(join(root, 'a', 'x.txt'), '甲');
    const credential = await host.reach.use.forCall(ownerTurn(session));
    await credential.require([{ effect: 'read', path: file }], async () => ({ ok: true }));
    expect(await credential.permitted('read', file)).toMatchObject({ path: file });
    await host.sessionManager.use.setCurrentDir(session, join(root, 'a'));
    cut();
    const looks = [
      (signal: AbortSignal) => opening('instructions', signal),
      (signal: AbortSignal) => opening('dir-instructions', signal),
      midway,
    ];
    for (const look of looks) {
      const stop = new AbortController();
      setTimeout(() => stop.abort(new Error('停下')), 100);
      await expect(within(look(stop.signal), 900)).rejects.toThrow('停下');
    }
  });

  it('项目目录自己在那块盘上：全局的照带；停下的一轮、后面几轮、插件重载之后合起来只占一个线程，都不再等', async () => {
    const root = dir(join(nas(), 'team', 'proj'));
    const below = dir(join(root, 'a', 'b', 'c'));
    for (const at of [root, join(root, 'a'), join(root, 'a', 'b'), below]) put(join(at, 'AALIS.md'), '项目的');
    put(join(dirs.data, 'self', 'reach', 'AALIS.md'), '全局的指令');
    const first = await start(root);
    await first.host.sessionManager.use.setCurrentDir(first.session, below);
    cut();
    const turn = (signal?: AbortSignal) =>
      Promise.all([first.opening('instructions', signal), first.opening('dir-instructions', signal)]);
    await giveUp(turn);
    // 停下的那一轮等了 1.2 秒；满 5 秒才算没回话
    await sleep(4000);
    for (const reload of [false, false, true]) {
      if (reload) await first.app.plugins.reload(reachPlugin.name);
      expect(await within(turn(), 1000)).toEqual([[expect.stringContaining('全局的指令')], null]);
    }
    expect(disk.most).toBe(1);
  });
});
