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

// 插件市场的「详情」与装好后的插件详情页显示插件的 README，读的人是使用者：标题用界面上的插件名，长度一屏上下能读完，
// 细节放文档页、末尾链过去
describe('插件的 README', () => {
  const plugins = readdirSync(join(ROOT, 'packages'))
    .filter(pkg => pkg.startsWith('plugin-'))
    .map(pkg => ({ pkg, ...JSON.parse(readFileSync(join(ROOT, 'packages', pkg, 'package.json'), 'utf-8')) }))
    .filter(({ private: unpublished }) => !unpublished)
    .map(({ pkg, displayName }: { pkg: string; displayName: string }) => ({
      pkg,
      displayName,
      text: readmes.find(readme => readme.pkg === pkg)?.text ?? '',
    }));

  it('标题是插件的显示名', () => {
    expect(
      plugins.filter(({ displayName, text }) => !text.startsWith(`# ${displayName}\n`)).map(({ pkg }) => pkg),
    ).toEqual([]);
  });

  it('不超过 1000 字，链接地址不算', () => {
    const lengths = plugins.map(({ pkg, text }) => ({ pkg, length: [...text.replace(/\]\([^)]*\)/g, ']')].length }));
    expect(lengths.filter(({ length }) => length > 1000)).toEqual([]);
  });

  it('链到文档页的前一段写怎么装：在插件市场里搜自己的包名', () => {
    const missing = plugins.filter(
      ({ pkg, text }) =>
        !text
          .trimEnd()
          .split('\n\n')
          .at(-2)
          ?.startsWith(`安装：在 WebUI 的插件市场里搜 \`@aalis/${pkg}\`，点「安装」。`),
    );
    expect(missing.map(({ pkg }) => pkg)).toEqual([]);
  });

  it('最后一行链到文档页', () => {
    const missing = plugins.filter(
      ({ pkg, text }) =>
        text.trimEnd().split('\n').at(-1) !==
        `[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/${pkg}.md)`,
    );
    expect(missing.map(({ pkg }) => pkg)).toEqual([]);
  });
});
