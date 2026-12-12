import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { versionLine } from '../../packages/runtime/src/start.js';

// 启动日志的版本行：只采用确属那个包、version 是字符串的 package.json；其余情形只记名字，不把别的包的版本记到它名下。
// 给了 via 时从 via 那个包的位置去找：报的是它实际用的那一份，不是从本包这里找到的同名包。

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function manifest(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-version-line-'));
  dirs.push(dir);
  const file = join(dir, 'package.json');
  writeFileSync(file, JSON.stringify(content));
  return file;
}

describe('versionLine', () => {
  it('是那个包且有版本：名字后接版本', () => {
    const file = manifest({ name: '@aalis/runtime', version: '1.2.3' });
    expect(versionLine('Aalis Runtime', '@aalis/runtime', file)).toBe('Aalis Runtime 1.2.3');
  });

  it('解析到了别的包、没有版本、版本不是字符串、读不到：都只记名字', () => {
    const files = [
      manifest({ name: 'my-bot', version: '9.9.9' }),
      manifest({ name: '@aalis/runtime' }),
      manifest({ name: '@aalis/runtime', version: 1 }),
      join(tmpdir(), 'aalis-version-line-missing', 'package.json'),
    ];
    expect(files.map(file => versionLine('Aalis Runtime', '@aalis/runtime', file))).toEqual(
      files.map(() => 'Aalis Runtime'),
    );
  });

  it('给了 via：从 via 那个包的位置去找，取到的是它自己装着的那一份；via 读不到时只记名字', () => {
    const root = mkdtempSync(join(tmpdir(), 'aalis-version-line-'));
    dirs.push(root);
    const put = (dir: string, content: unknown) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify(content));
    };
    const host = join(root, 'node_modules', 'zz-host');
    put(host, { name: 'zz-host', version: '1.0.0' });
    // 同名的两份：外面一份，zz-host 自己装着一份
    put(join(root, 'node_modules', 'zz-dep'), { name: 'zz-dep', version: '2.0.0' });
    put(join(host, 'node_modules', 'zz-dep'), { name: 'zz-dep', version: '1.5.0' });

    expect(versionLine('Dep', 'zz-dep', 'zz-dep/package.json', join(host, 'package.json'))).toBe('Dep 1.5.0');
    expect(versionLine('Dep', 'zz-dep', 'zz-dep/package.json', join(root, 'missing', 'package.json'))).toBe('Dep');
  });
});
