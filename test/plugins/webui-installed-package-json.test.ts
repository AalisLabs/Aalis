import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installedPackageJson, localPackageLookup } from '../../packages/plugin-webui-server/src/routes/marketplace.js';

// ════════════════════════════════════════════════════════════
// 本地已装包的信息：从安装集目录起逐级向上，在 node_modules 里按包名找 package.json 来读，与 Node 找包的次序相同，
// 不经包的 exports。exports 没列 ./package.json 的包按 require.resolve 找会抛错，已装的包会被当成没装。
// 包名可能来自检索结果：不是包名写法的不去文件系统上找。
// ════════════════════════════════════════════════════════════

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-installed-pkg-'));
  dirs.push(dir);
  return dir;
}

function install(root: string, name: string, manifest: Record<string, unknown>): void {
  mkdirSync(join(root, 'node_modules', name), { recursive: true });
  writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, ...manifest }));
}

describe('本地已装包的 package.json', () => {
  it('exports 没列 ./package.json 的包照样读得到（带作用域的同样）', () => {
    const project = tempDir();
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { 'zz-sealed': '^1.0.0' } }));
    install(project, 'zz-sealed', { version: '1.2.3', exports: { '.': './index.js' } });
    install(project, '@zz/sealed', { version: '0.4.0', exports: './index.js' });
    const lookup = localPackageLookup(project, new Map());
    expect(lookup('zz-sealed')).toMatchObject({ version: '1.2.3', provides: [] });
    expect(lookup('@zz/sealed')?.version).toBe('0.4.0');
  });

  it('安装集目录下没有时逐级向上找；近的一份优先', () => {
    const root = tempDir();
    const project = join(root, 'apps', 'site');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), '{}');
    install(root, 'zz-up', { version: '2.0.0' });
    install(root, 'zz-both', { version: '1.0.0' });
    install(project, 'zz-both', { version: '1.1.0' });
    const lookup = localPackageLookup(project, new Map());
    expect(lookup('zz-up')?.version).toBe('2.0.0');
    expect(lookup('zz-both')?.version).toBe('1.1.0');
  });

  it('node_modules 里是符号链接的包（按内容寻址的安装布局）：交出真实路径，没装的交出 undefined', () => {
    const project = tempDir();
    const store = tempDir();
    writeFileSync(join(store, 'package.json'), JSON.stringify({ name: 'zz-linked', version: '3.0.0' }));
    mkdirSync(join(project, 'node_modules'));
    symlinkSync(store, join(project, 'node_modules', 'zz-linked'), 'dir');
    expect(installedPackageJson(project, 'zz-linked')).toBe(realpathSync(join(store, 'package.json')));
    expect(installedPackageJson(project, 'zz-absent')).toBeUndefined();
  });

  it('不是包名写法的名字不去文件系统上找：指向安装集之外的相对路径读不到', () => {
    const project = tempDir();
    writeFileSync(join(project, 'package.json'), '{}');
    mkdirSync(join(project, 'node_modules'));
    // 安装集之外确有一份 package.json：按相对路径解析就读得到它
    const outside = tempDir();
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: 'zz-outside', version: '6.6.6' }));
    const lookup = localPackageLookup(project, new Map());
    expect(lookup(`../${basename(outside)}`)).toBeUndefined();
    expect(lookup(`../../${basename(outside)}`)).toBeUndefined();
  });
});
