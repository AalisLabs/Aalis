import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 报错、生成的文件与 README 里写的文档站地址都指向真有的页面：报错写修法时指向文档站上的完整地址（作者指南「报错与故障说明」），
// 页面改名、挪节会让这些地址悄悄失效。带锚点的要指向页面里显式写的 <a id="…">，改标题的字不会让它失效。
// 地址写成字面量，或写成「站点根常量」接路径（如 `${DOCS}/guide/first-run`）。
// 反过来，README 与文档都不写死仓库的分支：README 指文档站，文档指源码用相对路径，文档站构建时换成那次提交的地址
// ════════════════════════════════════════════════════════════

const ROOT = join(__dirname, '../..');
const DOCS = join(ROOT, 'docs');
const SITE = /https:\/\/aalis\.acenyan\.com((?:\/[\w-]+)*\/?)(#[\w-]+)?/g;

function filesUnder(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : filesUnder(path, ext);
    return ext.test(name) ? [path] : [];
  });
}

const packageDirs = readdirSync(join(ROOT, 'packages')).map(pkg => join(ROOT, 'packages', pkg));
const readmes = [ROOT, ...packageDirs].map(dir => join(dir, 'README.md')).filter(existsSync);
const pages = filesUnder(DOCS, /\.md$/);

/** 一份文件里的文档站地址：站点里的路径加锚点，如 `/guide/first-run#upgrade-node` */
function siteLinks(text: string): string[] {
  const links = [...text.matchAll(SITE)].map(m => m[1] + (m[2] ?? ''));
  for (const [, root] of text.matchAll(/const (\w+) = 'https:\/\/aalis\.acenyan\.com';/g)) {
    for (const m of text.matchAll(new RegExp(`\\$\\{${root}\\}((?:/[\\w-]+)*)(#[\\w-]+)?`, 'g'))) {
      links.push(m[1] + (m[2] ?? ''));
    }
  }
  return links;
}

/** 文档站开着 cleanUrls：`/guide/first-run` 是 docs/guide/first-run.md，站点根与 `/extensions/` 是目录里的 index.md */
function brokenReason(link: string): string | undefined {
  const [path, anchor] = link.split('#');
  const page = join(DOCS, `${(path || '/').replace(/\/$/, '/index')}.md`);
  if (!existsSync(page)) return `没有 ${relative(ROOT, page)}`;
  if (anchor && !readFileSync(page, 'utf-8').includes(`<a id="${anchor}"></a>`)) {
    return `${relative(ROOT, page)} 里没有 <a id="${anchor}"></a>`;
  }
  return undefined;
}

describe('源码与 README 里的文档站地址', () => {
  const found = packageDirs
    .map(dir => join(dir, 'src'))
    .filter(existsSync)
    .flatMap(dir => filesUnder(dir, /\.tsx?$/))
    .concat(readmes)
    .flatMap(file => siteLinks(readFileSync(file, 'utf-8')).map(link => ({ file: relative(ROOT, file), link })));

  it('扫到了报错与脚手架里的地址', () => {
    expect(found.map(f => f.link)).toEqual(
      expect.arrayContaining(['/guide/troubleshooting', '/guide/first-run', '/guide/first-run#upgrade-node']),
    );
  });

  it('都指向 docs/ 里有的页面与显式锚点', () => {
    const broken = found.flatMap(({ file, link }) => {
      const reason = brokenReason(link);
      return reason ? [`${file}: ${link}（${reason}）`] : [];
    });
    expect(broken).toEqual([]);
  });
});

describe('README 与文档里指到仓库文件的地址', () => {
  it('不写死分支', () => {
    const pinned = [...readmes, ...pages].flatMap(file =>
      [...readFileSync(file, 'utf-8').matchAll(/github\.com\/AalisLabs\/Aalis\/(?:blob|tree)\/[^)\s]*/g)].map(
        m => `${relative(ROOT, file)}: ${m[0]}`,
      ),
    );
    expect(pinned).toEqual([]);
  });

  it('文档里指到 docs/ 之外的相对链接都有对应的文件', () => {
    const outside = pages.flatMap(file =>
      [...readFileSync(file, 'utf-8').matchAll(/\]\((\.\.\/[^)\s#]*)/g)]
        .map(m => ({ file: relative(ROOT, file), link: m[1], target: resolve(dirname(file), m[1]) }))
        .filter(({ target }) => relative(DOCS, target).startsWith('..')),
    );
    expect(outside.map(({ link }) => link)).toContain('../../packages/plugin-gateway/package.json');
    expect(outside.filter(({ target }) => !existsSync(target)).map(({ file, link }) => `${file}: ${link}`)).toEqual([]);
  });
});
