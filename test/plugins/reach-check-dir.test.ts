import { chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DirCheck } from '../../packages/api-reach/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { allows } from '../fixtures/reach.js';
import {
  dir,
  OWNER_QQ,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 触及服务的目录判法：checkDir 依次判写法、存在且是目录、太宽、受保护、包住受保护的，先命中的为准，按真实路径判；能用时只交回
// 真实路径，不能用时只交回带上路径的原因。addDir 判完这几条再判与这个场所已有的目录重叠，都过了才记到场所上。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  // 数据目录单独放在一层目录里：装着它的目录与用户主目录的上级分开判
  dirs.data = join(dirs.base, 'inst', 'data');
  mkdirSync(dirs.data, { recursive: true });
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** reach 是触及插件的配置，不给即默认 */
async function start(reach?: Record<string, unknown>) {
  const started = await startReach(dirs, reach === undefined ? {} : { reach });
  apps.push(started.app);
  return { paths: started.paths, sm: started.host.sessionManager.use, svc: started.host.reach.use };
}

const at = (...parts: string[]) => join(dirs.base, ...parts);

const refusalOf = (check: DirCheck) => ('refusal' in check ? check.refusal : undefined);
/** 判的结果写成短码：能用为 ok，不能用为原因的键 */
const codeOf = (check: DirCheck) => refusalOf(check)?.key ?? 'ok';

const VOLUME = '/System/Volumes/Data';
/** macOS 自带的 /home 是根目录下指到数据卷里的符号链接（没被关掉时） */
const HOME_IS_LINK = (() => {
  try {
    return lstatSync('/home').isSymbolicLink() && realpathSync('/home') === `${VOLUME}/home`;
  } catch {
    return false;
  }
})();

describe('checkDir', () => {
  it('依次判写法、存在且是目录、太宽、受保护、包住受保护的；能用的只交回真实路径，不能用的只交回原因，原因带上路径', async () => {
    const proj = dir(at('code', 'proj'));
    const homeProj = dir(join(dirs.user, 'proj'));
    writeFileSync(at('code', 'a.txt'), '');
    symlinkSync(proj, at('code', 'proj-link'));
    symlinkSync(at('code', 'a.txt'), at('code', 'a-link'));
    symlinkSync(dirs.user, at('home-link'));
    const ssh = dir(join(dirs.user, '.ssh', 'x'));
    symlinkSync(ssh, at('ssh-link'));
    const nodeModule = dir(join(dirs.app, 'node_modules', 'x'));
    dir(join(dirs.user, '.config'));
    const envOnly = dir(at('code', 'env-only'));
    writeFileSync(join(envOnly, '.env'), 'X=1');
    const dotBare = dir(at('code', 'layout', '.bare'));
    const bareClone = dir(at('code', 'backup.git'));
    const { paths, svc } = await start();
    const window = dir(join(paths.places, 'onebot', 'group', '20001'));
    for (const path of [paths.workspace, paths.self, paths.tmp]) dir(path);

    // 不能用的：路径是原因里带上的那个，inner 是包住的那条规则的根；能用的：路径是交回的那个
    const cases: [given: string, code: string, path: string, inner?: string][] = [
      // 写法：原因带上收到的写法
      ['code/proj', 'dirForm', 'code/proj'],
      ['~other/proj', 'dirForm', '~other/proj'],
      ['~/proj', 'ok', homeProj],
      // 存在且是目录
      [at('nope'), 'dirMissing', at('nope')],
      ['~/nope', 'dirMissing', join(dirs.user, 'nope')],
      [at('code', 'a.txt'), 'dirNotDir', at('code', 'a.txt')],
      [at('code', 'a-link'), 'dirNotDir', at('code', 'a.txt')],
      // 太宽
      ['/', 'dirTooBroad', '/'],
      ['~', 'dirTooBroad', dirs.user],
      [at('home-link'), 'dirTooBroad', dirs.user],
      // 受保护
      ['~/.ssh/x', 'dirProtected', ssh],
      [at('ssh-link'), 'dirProtected', ssh],
      [nodeModule, 'dirProtected', nodeModule],
      [paths.data, 'dirProtected', paths.data],
      [paths.workspace, 'dirProtected', paths.workspace],
      [window, 'dirProtected', window],
      [paths.self, 'dirProtected', paths.self],
      [paths.tmp, 'dirProtected', paths.tmp],
      // 按名字认的 git 目录：裸仓库的两种约定名字
      [dotBare, 'dirProtected', dotBare],
      [bareClone, 'dirProtected', bareClone],
      // 包住受保护的：规则的根不存在也算（~/.config/gh 没建）
      [dirs.base, 'dirHoldsProtected', dirs.base],
      ['~/.config', 'dirHoldsProtected', join(dirs.user, '.config'), join(dirs.user, '.config', 'gh')],
      [at('inst'), 'dirHoldsProtected', at('inst'), paths.data],
      // 能用
      [envOnly, 'ok', envOnly],
      [proj, 'ok', proj],
      [at('code', 'proj-link'), 'ok', proj],
    ];
    for (const [given, code, path, inner] of cases) {
      const check = await svc.checkDir(given);
      if (code === 'ok') {
        expect(check, given).toEqual({ path });
        continue;
      }
      expect(check, given).toEqual({
        refusal: expect.objectContaining({ key: code, params: expect.objectContaining({ path }) }),
      });
      expect(refusalOf(check)?.source, `原因带上路径：${given}`).toContain(path);
      if (inner !== undefined) expect(refusalOf(check)?.params?.inner, given).toBe(inner);
    }
  });

  it('~ 开头的写法里经链接之后再 ..：按磁盘解析，与同一个路径的绝对写法判的是同一个目录', async () => {
    const viaDisk = dir(at('other', 'b'));
    dir(join(dirs.user, 'code', 'b'));
    symlinkSync(dir(at('other', 'x')), join(dirs.user, 'code', 'lnk'));
    const { svc } = await start();
    expect(await svc.checkDir('~/code/lnk/../b')).toEqual({ path: viaDisk });
    expect(await svc.checkDir(`${dirs.user}/code/lnk/../b`)).toEqual({ path: viaDisk });
  });

  it.skipIf(process.platform === 'win32')('上级没有权限、取不到真实路径：拒，原因同不存在', async () => {
    const locked = dir(at('locked'));
    const inside = dir(join(locked, 'p'));
    const { svc } = await start();
    chmodSync(locked, 0o000);
    try {
      expect(await svc.checkDir(inside)).toEqual({
        refusal: expect.objectContaining({ key: 'dirMissing', params: { path: inside } }),
      });
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  /** 建好链接；later 在激活之后做；inner 是那条规则的根之后落在的地方，refused 是装着它的目录 */
  const UNBUILT_ROOTS: [name: string, prepare: () => { later?: () => void; inner: string; refused: string[] }][] = [
    [
      '它的上级是指到别处的链接',
      () => {
        const config = dir(at('dotfiles', 'config'));
        symlinkSync(config, join(dirs.user, '.config'));
        return { inner: join(config, 'gh'), refused: [at('dotfiles'), '~/.config'] };
      },
    ],
    [
      '它的上级是断掉的链接，指向处激活之后才建出来',
      () => {
        symlinkSync(at('dotfiles', 'config'), join(dirs.user, '.config'));
        return {
          later: () => void dir(at('dotfiles', 'config')),
          inner: at('dotfiles', 'config', 'gh'),
          refused: [at('dotfiles')],
        };
      },
    ],
    [
      '它自己是断掉的相对链接、放在链接出去的上级里（相对的是上级的真实位置）',
      () => {
        symlinkSync(dir(at('vol', 'config')), join(dirs.user, '.config'));
        symlinkSync('../gh-data', at('vol', 'config', 'gh'));
        return { later: () => void dir(at('vol', 'gh-data')), inner: at('vol', 'gh-data'), refused: [at('vol')] };
      },
    ],
    [
      '它自己是断掉的链接、指向里经另一个链接之后再 ..（按磁盘解析，不在字面上消掉）',
      () => {
        symlinkSync(dir(at('vol', 'config')), join(dirs.user, '.config'));
        symlinkSync(dir(at('far', 'x')), at('vol', 'config', 'lnk'));
        symlinkSync('lnk/../gh-data', at('vol', 'config', 'gh'));
        return { later: () => void dir(at('far', 'gh-data')), inner: at('far', 'gh-data'), refused: [at('far')] };
      },
    ],
    [
      '它自己是断掉的链接、指向里的 .. 在字面上绕回它自己下面（激活照常完成）',
      () => {
        dir(join(dirs.user, '.config'));
        symlinkSync('missing/../gh/sub', join(dirs.user, '.config', 'gh'));
        return { inner: join(dirs.user, '.config', 'gh'), refused: ['~/.config'] };
      },
    ],
  ];
  it.each(UNBUILT_ROOTS)('规则的根还不存在、%s：它之后落在的地方同样是根，装着它的拒', async (_name, prepare) => {
    const { later, inner, refused } = prepare();
    const { svc } = await start();
    later?.();
    for (const given of refused) {
      expect(refusalOf(await svc.checkDir(given)), given).toMatchObject({
        key: 'dirHoldsProtected',
        params: { inner },
      });
    }
  });

  it('去掉「本应用的数据与密钥」的勾：数据目录与它布局里的目录照样不能当工作区，装着它的照样拒', async () => {
    const { paths, svc } = await start({ guardReadWrite: ['@credentials'] });
    for (const path of [paths.workspace, paths.tmp, paths.state]) dir(path);
    for (const given of [paths.data, paths.workspace, paths.tmp, paths.state]) {
      expect(codeOf(await svc.checkDir(given)), given).toBe('dirProtected');
    }
    expect(codeOf(await svc.checkDir(at('inst')))).toBe('dirHoldsProtected');
  });

  it('读写都要批的里按正则写的条目：落在里面算受保护，装着它不算（同一部署下别的实例的数据目录）', async () => {
    const other = dir(join(dirs.app, 'data-other', 'x'));
    const { svc } = await start();
    expect(codeOf(await svc.checkDir(other))).toBe('dirProtected');
    expect(await svc.checkDir(dirs.app)).toEqual({ path: dirs.app });
  });

  it('数据目录经符号链接给出、两项受保护的路径都去掉了内置类别：数据目录里布局以外的文件夹按真实路径照样不能当工作区', async () => {
    const real = dirs.data;
    dirs.data = at('data-link');
    symlinkSync(real, dirs.data);
    const { svc } = await start({ guardReadWrite: [], guardWrite: [] });
    expect(codeOf(await svc.checkDir(dir(join(real, 'zz-other'))))).toBe('dirProtected');
  });

  it('数据目录经符号链接给出时按它的真实路径判：激活之后才建出来的布局目录里的文件夹也一样', async () => {
    const real = dirs.data;
    dirs.data = at('data-link');
    symlinkSync(real, dirs.data);
    const { paths, svc } = await start();
    dir(paths.workspace);
    expect(codeOf(await svc.checkDir(paths.workspace))).toBe('dirProtected');
    expect(codeOf(await svc.checkDir(dir(join(real, 'places', 'onebot', 'group', '20001'))))).toBe('dirProtected');
  });

  it.each([
    'state',
    'logs',
    'cache',
    'run',
    'tmp',
    'self',
    'workspace',
    'places',
    'attachments',
  ])('数据目录布局里的 %s 是指到数据目录外的链接时，那里的文件夹同样算数据目录里，装着那里的上级算包住受保护的：checkDir 与 addDir 都拒', async name => {
    const outside = dir(at('vol', `ext-${name}`));
    symlinkSync(outside, join(dirs.data, name));
    const { sm, svc } = await start();
    const inside = dir(join(outside, 'onebot', 'private', OWNER_QQ));
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(codeOf(await svc.checkDir(inside))).toBe('dirProtected');
    expect(codeOf(await svc.addDir(sm.placeOf(webui), inside))).toBe('dirProtected');
    expect(refusalOf(await svc.checkDir(at('vol')))).toMatchObject({
      key: 'dirHoldsProtected',
      params: { inner: realpathSync(outside) },
    });
    expect(codeOf(await svc.addDir(sm.placeOf(webui), at('vol')))).toBe('dirHoldsProtected');
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toBeUndefined();
  });

  it('数据目录布局里的目录是断掉的链接（指向处还没建）：装着指向处的上级同样拒', async () => {
    // 用宿主给的 run：存储给的几处是断链时存储建不出那个根，触及不激活
    symlinkSync(at('ext', 'run'), join(dirs.data, 'run'));
    dir(at('ext'));
    const { svc } = await start();
    expect(refusalOf(await svc.checkDir(at('ext')))).toMatchObject({
      key: 'dirHoldsProtected',
      params: { inner: at('ext', 'run') },
    });
  });

  it('安装集经符号链接给出、数据目录在它里面沿链接的写法给：本实例默认工作区里的文件按真实路径照样读得了', async () => {
    const link = at('app-link');
    symlinkSync(dirs.app, link);
    dir(join(dirs.app, 'data'));
    const started = await startReach({ ...dirs, data: join(link, 'data') }, { appPath: link });
    apps.push(started.app);
    const webui = (await started.host.sessionManager.use.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    const credential = await started.host.reach.use.forCall(ownerTurn(webui));
    expect(await allows(credential, 'read', join(dirs.app, 'data', 'workspace', 'a.md'))).toBe(true);
  });

  it.each([
    'logs',
    'attachments',
  ])('激活之后才把布局里的 %s 挪到外面、原处换成链接：新位置与装着它的上级同样拒', async name => {
    dir(join(dirs.data, name));
    const { svc } = await start();
    const moved = at('vol', `moved-${name}`);
    dir(at('vol'));
    renameSync(join(dirs.data, name), moved);
    symlinkSync(moved, join(dirs.data, name));
    expect(codeOf(await svc.checkDir(moved))).toBe('dirProtected');
    expect(codeOf(await svc.checkDir(at('vol')))).toBe('dirHoldsProtected');
  });
});

describe('addDir：再判与这个场所已有的目录重叠', () => {
  it('项目工作区：与主目录、附加目录相同或互为上下级的拒、不写；别的场所的附加目录不算；不相干的记到场所上；checkDir 不看场所', async () => {
    const home = dir(at('code', 'proj'));
    const extra = dir(at('extra', 'E'));
    const elsewhereExtra = dir(at('extra-elsewhere', 'X'));
    for (const path of [home, extra]) dir(join(path, 'sub'));
    const other = dir(at('other'));
    const { sm, svc } = await start();
    const session = await projectSession(sm, home);
    const elsewhere = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    const place = sm.placeOf(session);
    await sm.setExtraRoots(place, [extra]);
    await sm.setExtraRoots(sm.placeOf(elsewhere), [elsewhereExtra]);

    const overlapping: [given: string, taken: string][] = [
      [home, home],
      [join(home, 'sub'), home],
      [at('code'), home],
      [extra, extra],
      [join(extra, 'sub'), extra],
      [at('extra'), extra],
    ];
    for (const [given, taken] of overlapping) {
      const check = await svc.addDir(place, given);
      expect(check, given).toEqual({
        refusal: expect.objectContaining({ key: 'dirOverlaps', params: { path: given, other: taken } }),
      });
      expect(refusalOf(check)?.source).toContain(taken);
    }
    expect(sm.getPlace(place.key)?.extraRoots).toEqual([extra]);
    expect(await svc.addDir(place, elsewhereExtra)).toEqual({ path: elsewhereExtra });
    expect(await svc.addDir(place, other)).toEqual({ path: other });
    expect(sm.getPlace(place.key)?.extraRoots).toEqual([extra, elsewhereExtra, other]);
    for (const [given] of overlapping) expect(await svc.checkDir(given), given).toEqual({ path: given });
  });

  it('先命中的为准：受保护、包住受保护的排在重叠之前', async () => {
    const home = dir(at('code', 'proj'));
    const { paths, sm, svc } = await start();
    dir(paths.workspace);
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    const project = await projectSession(sm, home);
    expect(codeOf(await svc.addDir(sm.placeOf(webui), paths.workspace)), '默认工作区给它的主目录').toBe('dirProtected');
    expect(codeOf(await svc.addDir(sm.placeOf(project), dirs.base)), '主目录的上级里有受保护的').toBe(
      'dirHoldsProtected',
    );
  });
});

describe.runIf(process.platform === 'darwin')('macOS 上的写法：不分大小写、数据卷的前缀', () => {
  it('只差大小写的写法同样判中：受保护、包住受保护的、与场所已有的重叠', async () => {
    // 磁盘上的名字与清单、登记的写法只差大小写
    dir(join(dirs.user, '.SSH', 'y'));
    dir(join(dirs.user, '.Config'));
    const proj = dir(at('code', 'Proj'));
    dir(join(proj, 'sub'));
    const { sm, svc } = await start();
    const session = await projectSession(sm, at('code', 'PROJ'));
    expect(codeOf(await svc.checkDir('~/.SSH/y'))).toBe('dirProtected');
    expect(codeOf(await svc.checkDir('~/.config'))).toBe('dirHoldsProtected');
    expect(codeOf(await svc.addDir(sm.placeOf(session), join(proj, 'sub')))).toBe('dirOverlaps');
    expect(await svc.checkDir(at('code', 'proj', 'SUB'))).toEqual({ path: join(proj, 'sub') });
  });

  it('数据卷的另一个写法（/System/Volumes/Data 打头）：与短的写法是同一个目录的按短的判、交回短的，去掉时也认；够不到短写法的几层按装着受保护的拒', async () => {
    const proj = dir(at('code', 'proj'));
    const { paths, sm, svc } = await start();
    dir(paths.workspace);
    expect(codeOf(await svc.checkDir(VOLUME + dirs.user))).toBe('dirTooBroad');
    expect(codeOf(await svc.checkDir(VOLUME + paths.workspace))).toBe('dirProtected');
    expect(refusalOf(await svc.checkDir(VOLUME + dirs.base))).toMatchObject({
      key: 'dirHoldsProtected',
      params: { path: dirs.base },
    });
    for (const path of ['/System', '/System/Volumes', VOLUME]) {
      expect(codeOf(await svc.checkDir(path)), path).toBe('dirHoldsProtected');
    }
    expect(await svc.checkDir(VOLUME + proj)).toEqual({ path: proj });
    expect(await svc.checkDir(`${VOLUME}/usr`), '去掉前缀之后不是同一个目录的不换').toEqual({ path: `${VOLUME}/usr` });

    const place = sm.placeOf((await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id);
    expect(await svc.addDir(place, VOLUME + proj)).toEqual({ path: proj });
    expect(codeOf(await svc.addDir(place, VOLUME + join(proj, 'sub')))).toBe('dirMissing');
    dir(join(proj, 'sub'));
    expect(codeOf(await svc.addDir(place, VOLUME + join(proj, 'sub')))).toBe('dirOverlaps');
    expect(await svc.removeDir(place, VOLUME + proj)).toBe(proj);
    expect(sm.getPlace(place.key)?.extraRoots).toBeUndefined();
  });

  it('宿主给的数据目录是数据卷的写法：两种写法的默认工作区与数据目录照样受保护，装着数据目录的上级照样拒；加不进去，写短写法的 secrets.yaml 照样读写都要批', async () => {
    const short = dirs.data;
    dirs.data = VOLUME + short;
    const { paths, sm, svc } = await start();
    dir(paths.workspace);
    for (const given of [join(short, 'workspace'), paths.workspace, short]) {
      expect(codeOf(await svc.checkDir(given)), given).toBe('dirProtected');
    }
    expect(codeOf(await svc.checkDir(at('inst')))).toBe('dirHoldsProtected');
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(codeOf(await svc.addDir(sm.placeOf(webui), short))).toBe('dirProtected');
    const credential = await svc.forCall(ownerTurn(webui));
    expect(await credential.require([{ effect: 'write', path: join(short, 'secrets.yaml') }])).toMatchObject({
      allowed: false,
      message: expect.stringContaining('读写都要批的位置'),
    });
  });

  it('内核认的 /.nofollow 前缀（后面接的路径与不带前缀的是同一个目录）：按不带前缀的判、交回不带前缀的，去掉时也认', async () => {
    const NOFOLLOW = '/.nofollow';
    const proj = dir(at('code', 'proj'));
    const ssh = dir(join(dirs.user, '.ssh', 'x'));
    const { paths, sm, svc } = await start();
    dir(paths.workspace);
    for (const given of [NOFOLLOW, NOFOLLOW + NOFOLLOW, NOFOLLOW + dirs.user]) {
      expect(codeOf(await svc.checkDir(given)), given).toBe('dirTooBroad');
    }
    for (const given of [NOFOLLOW + paths.data, NOFOLLOW + paths.workspace, NOFOLLOW + ssh]) {
      expect(codeOf(await svc.checkDir(given)), given).toBe('dirProtected');
    }
    expect(codeOf(await svc.checkDir(NOFOLLOW + dirs.base))).toBe('dirHoldsProtected');
    expect(await svc.checkDir(NOFOLLOW + proj)).toEqual({ path: proj });
    expect(await svc.checkDir(NOFOLLOW + VOLUME + proj), '两个前缀叠着').toEqual({ path: proj });

    const place = sm.placeOf((await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id);
    expect(await svc.addDir(place, proj)).toEqual({ path: proj });
    expect(codeOf(await svc.addDir(place, NOFOLLOW + proj))).toBe('dirOverlaps');
    expect(await svc.removeDir(place, NOFOLLOW + proj)).toBe(proj);
  });

  it('宿主给的安装集是数据卷的写法：清单里按安装集拼的规则照样判中（同一部署下别的实例的数据目录、包的构建产物）', async () => {
    const other = dir(join(dirs.app, 'data-other', 'x'));
    const dist = dir(join(dirs.app, 'packages', 'foo', 'dist'));
    const started = await startReach(dirs, { appPath: VOLUME + dirs.app });
    apps.push(started.app);
    const svc = started.host.reach.use;
    expect(codeOf(await svc.checkDir(other))).toBe('dirProtected');
    expect(codeOf(await svc.checkDir(dist))).toBe('dirProtected');
  });

  it('数据目录在安装集里、两个都按数据卷的写法给：本实例默认工作区里的文件按短的写法照样读得了', async () => {
    dirs.data = join(dirs.app, 'data');
    dir(dirs.data);
    const started = await startReach({ ...dirs, data: VOLUME + dirs.data }, { appPath: VOLUME + dirs.app });
    apps.push(started.app);
    const webui = (await started.host.sessionManager.use.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    const credential = await started.host.reach.use.forCall(ownerTurn(webui));
    expect(await allows(credential, 'read', join(dirs.data, 'workspace', 'a.md'))).toBe(true);
  });

  it('用户主目录是数据卷的写法（HOME 这样给）：~ 与短写法的主目录照样太宽，~/.ssh 下照样受保护', async () => {
    process.env.HOME = VOLUME + dirs.user;
    dir(join(dirs.user, '.ssh', 'x'));
    const { svc } = await start();
    expect(codeOf(await svc.checkDir('~'))).toBe('dirTooBroad');
    expect(codeOf(await svc.checkDir(dirs.user))).toBe('dirTooBroad');
    expect(codeOf(await svc.checkDir('~/.ssh/x'))).toBe('dirProtected');
  });

  it('数据目录布局里的目录链接到按数据卷的写法给的目录：那里的文件夹照样算数据目录里', async () => {
    const outside = dir(at('vol', 'ext-logs'));
    symlinkSync(VOLUME + outside, join(dirs.data, 'logs'));
    const { svc } = await start();
    expect(codeOf(await svc.checkDir(dir(join(outside, 'x'))))).toBe('dirProtected');
  });

  it.runIf(HOME_IS_LINK)('短的写法自己是符号链接时不换（/home 指到数据卷里）：交回的是真实路径', async () => {
    const { svc } = await start();
    expect(await svc.checkDir('/home')).toEqual({ path: `${VOLUME}/home` });
  });
});
