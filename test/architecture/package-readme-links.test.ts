import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 包的 README 随包发到 npm，包页上没有仓库里的别的文件：指向包外的相对链接在那里是死链，写成主仓 main 上的绝对地址；
// 指向 docs/ 的绝对地址要对得上仓库里有的文件
// ════════════════════════════════════════════════════════════

const ROOT = join(__dirname, '../..');
const DOCS_ON_MAIN = /\]\(https:\/\/github\.com\/AalisLabs\/Aalis\/blob\/main\/(docs\/[^)#\s]+)/g;

const readmes = readdirSync(join(ROOT, 'packages'))
  .map(pkg => ({ pkg, path: join(ROOT, 'packages', pkg, 'README.md') }))
  .filter(({ path }) => existsSync(path))
  .map(({ pkg, path }) => ({ pkg, text: readFileSync(path, 'utf-8') }));

describe('包的 README 里的链接', () => {
  it('没有指向包外的相对链接', () => {
    const outside = readmes.flatMap(({ pkg, text }) =>
      [...text.matchAll(/\]\((\.\.\/[^)\s]*)/g)].map(m => `${pkg}: ${m[1]}`),
    );
    expect(outside).toEqual([]);
  });

  it('指向主仓 docs/ 的地址都有对应的文件', () => {
    const links = readmes.flatMap(({ pkg, text }) => [...text.matchAll(DOCS_ON_MAIN)].map(m => ({ pkg, file: m[1] })));
    expect(links.length).toBeGreaterThan(0);
    expect(links.filter(({ file }) => !existsSync(join(ROOT, file))).map(({ pkg, file }) => `${pkg}: ${file}`)).toEqual(
      [],
    );
  });
});
