import {
  chmodSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { persona } from '../../packages/api-persona/src/index.js';
import { type StorageService, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { HUB_PLUGINS } from '../fixtures/hubs.js';
import { inotify } from '../fixtures/inotify.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Linux 上的 watch：系统的监听认的是挂上那一刻的那个目录。监听着的目录、它的上一级或它里面的一项被换掉（删了再放、改名换上）之后，
// 照换上来的重挂并报一次变动，之后的改动照样有事件。
// fs.watch 是照 Linux 的样子做的替身，存储、磁盘与人设插件是真的；真的 fs.watch 上同样的几件事见 storage-local-watch.test.ts。
// ════════════════════════════════════════════════════════════

type Watch = ReturnType<typeof inotify>['watch'];

const fake = vi.hoisted(() => ({ watch: undefined as unknown }));
vi.mock('node:fs', async importActual => ({
  ...(await importActual<typeof import('node:fs')>()),
  watch: (...args: Parameters<Watch>) => (fake.watch as Watch)(...args),
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
let base: string;
let self: string;
let disk: ReturnType<typeof inotify>;
let app: App;
let storage: StorageService;
let seen: string[];
let warnings: string[];

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-watch-linux-')));
  self = join(base, 'self');
  mkdirSync(join(self, 'persona', 'sub'), { recursive: true });
  writeFileSync(join(self, 'persona', 'a.yaml'), '0');
  writeFileSync(join(self, 'persona', 'sub', 'b.yaml'), '0');
  disk = inotify();
  fake.watch = disk.watch;
  warnings = [];
  const logger = Object.assign(silentLogger(), { warn: (message: string) => void warnings.push(message) });
  logger.child = () => logger;
  app = new App({ logger });
  provideHostPaths(app, base);
  await app.plugins.register(storageLocal, {});
  storage = app.bind({ storage: storageService }).storage.use;
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  seen = [];
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  await app.stop();
  rmSync(base, { recursive: true, force: true });
});

const at = (path: string) => join(self, path);
const listen = (uri: string) => storage.watch!(uri, ({ path }) => void seen.push(path));
/** 等事件送到、去抖过完，取走报过的路径（不重复，按名字排） */
const reported = async () => {
  await new Promise(resolve => setTimeout(resolve, 90));
  return [...new Set(seen.splice(0))].sort();
};
/** 拿一份只有 name 一个文件的备份换掉 dir */
const replace = {
  删了再放(dir: string, name: string) {
    disk.remove(dir);
    disk.mkdir(dir);
    disk.write(join(dir, name), '备份');
  },
  改名换上(dir: string, name: string) {
    disk.mkdir(`${dir}.new`);
    disk.write(join(`${dir}.new`, name), '备份');
    if (existsSync(`${dir}.old`)) disk.remove(`${dir}.old`);
    disk.move(dir, `${dir}.old`);
    disk.move(`${dir}.new`, dir);
  },
};
const ways = Object.keys(replace) as (keyof typeof replace)[];

describe('监听目录', () => {
  it.each(ways)('目录整个换掉（%s）：报它与换上来的，之后改里面的文件照样有事件，再换一次也是', async way => {
    listen('self:/persona');
    for (const round of ['第一次', '第二次']) {
      replace[way](at('persona'), 'a.yaml');
      expect(await reported(), round).toEqual(expect.arrayContaining(['persona', 'persona/a.yaml']));
      disk.write(at('persona/a.yaml'), '1');
      expect(await reported(), round).toEqual(['persona/a.yaml']);
    }
  });

  it.each(ways)('它的上一级换掉（%s）：换上来的里面还没有它的，放上时报，之后改里面的文件照样有事件', async way => {
    listen('self:/persona/sub');
    replace[way](at('persona'), 'c.yaml');
    expect(await reported()).toContain('persona/sub');
    disk.mkdir(at('persona/sub'));
    expect(await reported()).toContain('persona/sub');
    disk.write(at('persona/sub/b.yaml'), '1');
    expect(await reported()).toEqual(['persona/sub/b.yaml']);
    // 上一级里别的东西不归它
    disk.write(at('persona/c.yaml'), '1');
    disk.mkdir(at('persona/other'));
    expect(await reported()).toEqual([]);
  });

  it('存储根自己换掉：同样', async () => {
    listen('self:/persona');
    replace.改名换上(self, 'x');
    disk.mkdir(at('persona'));
    expect(await reported()).toContain('persona');
    disk.write(at('persona/a.yaml'), '1');
    expect(await reported()).toEqual(['persona/a.yaml']);
  });

  it('监听存储根自己：换掉之后照样有事件，路径相对存储根', async () => {
    listen('self:/');
    replace.改名换上(self, 'x');
    expect(await reported()).toEqual(['', 'x']);
    disk.write(at('x'), '1');
    expect(await reported()).toEqual(['x']);
  });

  it.each(ways)('里面的目录换掉（%s）：报它与换上来的，之后改里面的文件照样有事件', async way => {
    listen('self:/persona');
    replace[way](at('persona/sub'), 'b.yaml');
    expect(await reported()).toEqual(expect.arrayContaining(['persona/sub', 'persona/sub/b.yaml']));
    disk.write(at('persona/sub/b.yaml'), '1');
    expect(await reported()).toEqual(['persona/sub/b.yaml']);
  });

  it('里面的目录挪走之后，在新的地方改它不再有事件', async () => {
    listen('self:/persona');
    disk.move(at('persona/sub'), join(base, 'sub'));
    expect(await reported()).toContain('persona/sub');
    disk.write(join(base, 'sub', 'b.yaml'), '1');
    expect(await reported()).toEqual([]);
  });

  // 文件工具与不少编辑器这样存
  it.each([
    'persona/a.yaml',
    'persona/sub/b.yaml',
    'persona/later/c.yaml',
  ])('里面的文件（%s）连着几次先写临时名再改名换上：每次都报，之后原地再改也报', async file => {
    listen('self:/persona');
    disk.mkdir(at('persona/later'));
    disk.write(at('persona/later/c.yaml'), '0');
    await reported();
    for (const round of ['第一次', '第二次', '第三次']) {
      disk.write(at(`${file}.tmp`), round);
      disk.move(at(`${file}.tmp`), at(file));
      expect(await reported(), round).toContain(file);
    }
    disk.write(at(file), '再改');
    expect(await reported()).toEqual([file]);
  });

  it('目录可以是链接；里面的链接指到的文件改了报这个链接，指到目录的不往下走', async () => {
    disk.mkdir(at('real'));
    disk.write(at('real/a.yaml'), '0');
    disk.write(at('elsewhere'), '0');
    symlinkSync(at('real'), at('linked'));
    symlinkSync(at('elsewhere'), at('real/link.yaml'));
    symlinkSync(at('real'), at('real/loop'));
    listen('self:/linked');
    disk.write(at('real/a.yaml'), '1');
    expect(await reported()).toEqual(['linked/a.yaml', 'linked/loop']);
    disk.write(at('elsewhere'), '1');
    expect(await reported()).toEqual(['linked/link.yaml']);
  });
});

describe('监听文件', () => {
  it.each(ways)('所在的目录换掉（%s）：报它，之后改它照样有事件，同一目录里别的文件不报', async way => {
    listen('self:/persona/a.yaml');
    disk.write(at('persona/other'), '0');
    expect(await reported()).toEqual([]);
    replace[way](at('persona'), 'a.yaml');
    expect(await reported()).toEqual(['persona/a.yaml']);
    disk.write(at('persona/a.yaml'), '1');
    expect(await reported()).toEqual(['persona/a.yaml']);
    disk.write(at('persona/other'), '1');
    expect(await reported()).toEqual([]);
  });
});

describe('挂与关', () => {
  it('挂上的那一刻已经在的不报', async () => {
    listen('self:/persona');
    expect(await reported()).toEqual([]);
  });

  it('要监听的不存在：抛 ENOENT，什么都没挂上', () => {
    expect(() => listen('self:/absent')).toThrow(/ENOENT/);
    expect(disk.count()).toBe(0);
  });

  it.each(['挂上之后', '目录换掉、还没报的时候'])('退订把挂着的都关掉，不再有事件：%s', async when => {
    const off = listen('self:/persona');
    expect(disk.count()).toBeGreaterThan(0);
    if (when !== '挂上之后') {
      replace.删了再放(at('persona'), 'a.yaml');
      await new Promise(setImmediate);
    }
    off();
    expect(disk.count()).toBe(0);
    disk.write(at('persona/a.yaml'), '1');
    expect(await reported()).toEqual([]);
  });

  it('换过之后退订：为换上来的挂的也都关掉', async () => {
    const off = listen('self:/persona');
    const before = disk.count();
    replace.改名换上(at('persona'), 'a.yaml');
    disk.mkdir(at('persona/sub'));
    await reported();
    expect(disk.count(), '挂着的个数与换掉之前不同').toBe(before);
    off();
    expect(disk.count()).toBe(0);
  });

  /** 挂 broken 里的一个就抛 code */
  const breakAt = (code: string, broken: (path: string) => boolean) => {
    fake.watch = ((path, listener) => {
      if (broken(path)) throw Object.assign(new Error(`${code}: watch '${path}'`), { code });
      return disk.watch(path, listener);
    }) satisfies Watch;
  };

  it('有监听不了的目录：记一次告警，别处照常有事件', async () => {
    mkdirSync(at('persona/more'));
    breakAt('ENOSPC', path => /sub$|more$/.test(path));
    listen('self:/persona');
    disk.write(at('persona/a.yaml'), '1');
    expect(await reported()).toEqual(['persona/a.yaml']);
    disk.mkdir(at('persona/later'));
    disk.write(at('persona/later/c.yaml'), '1');
    expect(await reported()).toEqual(['persona/later', 'persona/later/c.yaml']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/self:\/persona.*ENOSPC/);
  });

  it('存储根的上一级监听不了：记一次告警，存储根里面的照常有事件', async () => {
    breakAt('EACCES', path => path === dirname(self));
    listen('self:/persona');
    replace.改名换上(at('persona'), 'a.yaml');
    expect(await reported()).toContain('persona');
    disk.write(at('persona/a.yaml'), '1');
    expect(await reported()).toEqual(['persona/a.yaml']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('EACCES');
  });

  // 系统管理员不受权限位约束
  it.skipIf(process.getuid?.() === 0)('里面有进不去的目录：记一次告警，不抛出，别处照常有事件', async () => {
    mkdirSync(at('persona/sub/inner'));
    chmodSync(at('persona/sub'), 0o444);
    listen('self:/persona');
    try {
      expect(warnings).toEqual([expect.stringContaining('EACCES')]);
      disk.write(at('persona/a.yaml'), '1');
      expect(await reported()).toEqual(['persona/a.yaml']);
    } finally {
      chmodSync(at('persona/sub'), 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)('刚放进来就进不去了：记一次告警，不抛出，照样报', async () => {
    listen('self:/persona');
    disk.mkdir(at('persona/sub/inner'));
    chmodSync(at('persona/sub'), 0o444);
    try {
      expect(await reported()).toContain('persona/sub/inner');
      expect(warnings).toEqual([expect.stringContaining('EACCES')]);
    } finally {
      chmodSync(at('persona/sub'), 0o755);
    }
  });

  it('要挂的目录刚好被删掉：不算错，再放上时照样有事件', async () => {
    let gone = true;
    breakAt('ENOENT', path => gone && path.endsWith('sub'));
    listen('self:/persona');
    gone = false;
    replace.删了再放(at('persona/sub'), 'b.yaml');
    await reported();
    disk.write(at('persona/sub/b.yaml'), '1');
    expect(await reported()).toEqual(['persona/sub/b.yaml']);
    expect(warnings).toEqual([]);
  });

  it.each(['linux', 'darwin'])('挂着的监听自己出错（%s）：记告警，不抛出', system => {
    Object.defineProperty(process, 'platform', { ...platform, value: system });
    const watchers: FSWatcher[] = [];
    fake.watch = (path: string) => {
      watchers.push(disk.watch(path, () => {}));
      return watchers[watchers.length - 1];
    };
    listen('self:/persona');
    expect(watchers).not.toEqual([]);
    for (const watcher of watchers) watcher.emit('error', new Error('坏了'));
    expect(warnings).toHaveLength(watchers.length);
  });
});

it.each(ways)('人设：目录整个换掉（%s）之后，换上来的卡生效，之后再改也生效', async way => {
  const card = (name: string) => `name: ${name}\ndescription: d\nprompt: p\n`;
  await Promise.all(HUB_PLUGINS.map(definition => app.plugins.register(definition)));
  await app.plugins.register(personaPlugin);
  const names = async () => (await app.bind({ services }).services.use.get(persona)?.listModels?.()) ?? [];
  replace[way](at('persona'), 'zzcard.yaml');
  disk.write(at('persona/zzcard.yaml'), card('zzcard'));
  await vi.waitFor(async () => expect(await names()).toContain('zzcard'));
  disk.write(at('persona/zzlater.yaml'), card('zzlater'));
  await vi.waitFor(async () => expect(await names()).toContain('zzlater'));
});
