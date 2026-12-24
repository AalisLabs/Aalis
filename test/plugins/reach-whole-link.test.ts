import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment, Verdict } from '../../packages/api-authority/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 整个换掉一个路径（删除、移动的两端）判的就是要动的那个路径：上级的真实路径接上最后一段，最后一段是链接时不跟随，与存储动的
// 是同一个，审批卡上写的也是它。工作区里指到外面的链接删、挪都不问；范围外或受保护的目录里指进围栏的链接，删、挪它按它所在的
// 地方问；断掉的链接同样按它本身判。经 file_delete、file_move 走完判定（凭据的 require）与存储兜底（凭据的 permitted）。
// 写文件写不了链接，出卡之前就回，不写它指到哪；链接自己所在的地方读不得的，照常问，不说那里是链接。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];
beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

type Spec = Omit<RegisteredTool, 'pluginName'>;

/** 起实例与文件工具，在 dirs.base/proj 建项目会话；call 跑一个工具，记下卡上要问的，approve 决定批不批 */
async function setup() {
  const { app, host } = await startReach(dirs);
  apps.push(app);
  const registered = new Map<string, Spec>();
  host.provide.use(tools, {
    register: (tool: Spec) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  await app.plugins.register(toolSystemPlugin, {});
  await pluginsSettled(app);
  const project = join(dirs.base, 'proj');
  mkdirSync(project);
  const session = await projectSession(host.sessionManager.use, project);
  const call = async (name: string, args: Record<string, string>, approve = false) => {
    const asked: string[] = [];
    const out = await registered.get(name)!.handler(args, {
      ...ownerTurn(session),
      approveFor: async (judgments: readonly Judgment[]): Promise<Verdict> => {
        for (const each of judgments) if (each.ok && each.ask !== undefined) asked.push(toSource(each.ask));
        return asked.length > 0 && !approve ? { ok: false, reason: '没批' } : { ok: true };
      },
    });
    return { asked, out: String(out) };
  };
  return { project, call };
}

const isLink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** 围栏外一个装着文件的目录 */
function outsideDir(): string {
  const outside = join(dirs.base, 'elsewhere');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  return outside;
}

it('删除工作区里指到工作区外的链接：按链接本身判，不问，删掉的是链接', async () => {
  const { project, call } = await setup();
  const outside = outsideDir();
  const link = join(project, 'shortcut');
  symlinkSync(outside, link);
  const { asked } = await call('file_delete', { path: link });
  expect({ asked, linkLeft: isLink(link), targetKept: existsSync(join(outside, 'keep.txt')) }).toEqual({
    asked: [],
    linkLeft: false,
    targetKept: true,
  });
});

it('移动工作区里指到工作区外的链接：两端都按链接本身判，不问，挪的是链接', async () => {
  const { project, call } = await setup();
  const outside = outsideDir();
  const link = join(project, 'shortcut');
  symlinkSync(outside, link);
  const moved = join(project, 'renamed');
  const { asked } = await call('file_move', { from: link, to: moved });
  expect({ asked, from: isLink(link), to: isLink(moved) && readlinkSync(moved) }).toEqual({
    asked: [],
    from: false,
    to: outside,
  });
});

it('断掉的链接：删除按链接本身判，不问；原先顺着它指到的不存在的地方判', async () => {
  const { project, call } = await setup();
  const link = join(project, 'dangling');
  symlinkSync(join(dirs.base, 'nowhere', 'file'), link);
  const { asked } = await call('file_delete', { path: link });
  expect({ asked, linkLeft: isLink(link) }).toEqual({ asked: [], linkLeft: false });
});

it('围栏外指进项目的链接：删除按它所在的地方问，卡上写的是链接本身，没批就不动', async () => {
  const { project, call } = await setup();
  writeFileSync(join(project, 'dotfile'), 'mine');
  const outside = outsideDir();
  const link = join(outside, 'pointer');
  symlinkSync(join(project, 'dotfile'), link);
  const { asked } = await call('file_delete', { path: link });
  expect(asked).toEqual([`写 ${link}：超出了可写范围`]);
  expect(isLink(link)).toBe(true);
  expect(existsSync(join(project, 'dotfile'))).toBe(true);
});

it('受保护的目录（~/.ssh）里指进项目的链接：删除、挪走都按受保护的规则问，没批就不动', async () => {
  const { project, call } = await setup();
  writeFileSync(join(project, 'key'), 'mine');
  const ssh = join(dirs.user, '.ssh');
  mkdirSync(ssh);
  const link = join(ssh, 'config');
  symlinkSync(join(project, 'key'), link);
  const deleted = await call('file_delete', { path: link });
  expect(deleted.asked).toHaveLength(1);
  expect(deleted.asked[0]).toMatch(new RegExp(`^写 ${link.replaceAll('/', '\\/')}：`));
  expect(deleted.asked[0]).not.toContain('超出了可写范围');
  const moved = await call('file_move', { from: link, to: join(project, 'taken') });
  expect(moved.asked).toHaveLength(1);
  expect(moved.asked[0]).toMatch(new RegExp(`^写 ${link.replaceAll('/', '\\/')}：`));
  expect(isLink(link)).toBe(true);
  expect(existsSync(join(project, 'taken'))).toBe(false);
});

it('批过之后照判过的那个路径动：挪走的是围栏外的链接本身，存储兜底认这次批过的', async () => {
  const { project, call } = await setup();
  writeFileSync(join(project, 'dotfile'), 'mine');
  const outside = outsideDir();
  const link = join(outside, 'pointer');
  symlinkSync(join(project, 'dotfile'), link);
  const moved = join(project, 'pointer');
  const { asked, out } = await call('file_move', { from: link, to: moved }, true);
  expect(asked).toEqual([`写 ${link}：超出了可写范围`]);
  expect(out).toContain('移动成功');
  expect({ from: isLink(link), to: isLink(moved) }).toEqual({ from: false, to: true });
});

describe('写到链接', () => {
  const REFUSED = JSON.stringify({ error: '不允许写入符号链接' });
  /** 各个写文件的工具，写 path */
  const writes = (path: string): Array<[string, Record<string, string>]> => [
    ['file_write', { path, content: '新' }],
    ['file_edit', { path, oldText: 'keep', newText: '新' }],
    ['file_append', { path, content: '新' }],
    ['http_download', { url: 'https://example.com/a', savePath: path }],
  ];

  it('出卡之前就回，不写它指到哪：指到文件、目录、不在了的地方，经别的链接到的，链接自己在可写的范围外的', async () => {
    const { project, call } = await setup();
    const outside = outsideDir();
    const target = join(outside, 'keep.txt');
    symlinkSync(target, join(project, 'file'));
    symlinkSync(outside, join(project, 'dir'));
    symlinkSync(join(outside, 'none'), join(project, 'broken'));
    mkdirSync(join(project, 'real'));
    symlinkSync(target, join(project, 'real', 'file'));
    symlinkSync('real', join(project, 'via'));
    symlinkSync(join(project, 'plain'), join(outside, 'back'));
    for (const path of ['file', 'dir', 'broken', 'via/file', '../elsewhere/back'])
      for (const [name, args] of writes(join(project, path)))
        expect(await call(name, args, true), `${name} ${path}`).toEqual({
          asked: [],
          out: name === 'http_download' ? REFUSED.replace('不允许', '下载失败：不允许') : REFUSED,
        });
    expect(readFileSync(target, 'utf-8')).toBe('keep');
  });

  it('链接自己所在的地方读不得的照常问，读写各项的话与不是链接的一样，不写它指到哪；批了写不成，不是链接的写得成', async () => {
    const { project, call } = await setup();
    const target = join(outsideDir(), 'keep.txt');
    const link = join(project, '.env');
    const plain = join(project, '.env.local');
    symlinkSync(target, link);
    for (const [i, [name, args]] of writes(link).entries()) {
      writeFileSync(plain, 'keep');
      // 批了就真的去下载的，只看卡上的话
      const approved = name !== 'http_download';
      const { asked, out } = await call(name, args, approved);
      const same = await call(name, writes(plain)[i][1], approved);
      expect(asked, name).toEqual(same.asked.map(each => each.replace(plain, link)));
      expect(asked, name).not.toEqual([]);
      if (!approved) continue;
      expect(out, name).toContain('不允许写入符号链接');
      expect(same.out, name).not.toContain('error');
    }
    expect(readFileSync(target, 'utf-8')).toBe('keep');
  });

  it('要建的目录自己所在的地方读不得的，照跟随链接的判：卡上写真的落点，批了就算已经在了', async () => {
    const { project, call } = await setup();
    const outside = outsideDir();
    const link = join(project, '.env.d');
    symlinkSync(outside, link);
    const { asked, out } = await call('file_mkdir', { path: link }, true);
    expect(asked).toEqual([`写 ${outside}：超出了可写范围`]);
    expect(JSON.parse(out)).toMatchObject({ path: outside });
  });

  it('建目录：指到目录的算已经在了，读不得的照常问；看得到指到的不是目录、不在了的，不出卡就回', async () => {
    const { project, call } = await setup();
    const outside = outsideDir();
    symlinkSync(outside, join(project, 'dir'));
    const made = await call('file_mkdir', { path: join(project, 'dir') }, true);
    expect(JSON.parse(made.out)).toMatchObject({ path: outside });
    const hidden = join(dirs.user, '.ssh');
    mkdirSync(hidden);
    symlinkSync(hidden, join(project, 'hidden'));
    const { asked, out } = await call('file_mkdir', { path: join(project, 'hidden') }, true);
    expect(asked).toEqual([expect.stringMatching(`^写 ${hidden}：`)]);
    expect(JSON.parse(out)).toMatchObject({ path: hidden });
    symlinkSync(join(outside, 'keep.txt'), join(project, 'file'));
    symlinkSync(join(outside, 'none'), join(project, 'broken'));
    for (const name of ['file', 'broken'])
      expect(await call('file_mkdir', { path: join(project, name) }, true), name).toEqual({ asked: [], out: REFUSED });
  });
});
