import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { runTscProbe } from '../helpers/tsc-probe.js';

// @aalis/core 是通用运行层：不依赖平台，也不带第三方依赖。它能引的只有内核与仓内别的包，用到的宿主全局只有登记过的几个；
// Node 专有的东西在 @aalis/runtime。
const PKG = join(dirname(fileURLToPath(import.meta.url)), '../../packages/core');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** 源码里字面量的模块说明符：import、export-from、动态 import 与 import 类型 */
function specifiers(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map(file => file.fileName);
}

describe('@aalis/core 不依赖平台、不带第三方依赖', () => {
  it('探针认得出各种引入写法', () => {
    expect(
      specifiers(
        "import a from 'node:fs'; export * from 'yaml'; void import('chalk'); type T = import('@aalis/kernel').Logger;",
      ),
    ).toEqual(['node:fs', 'yaml', 'chalk', '@aalis/kernel']);
  });

  it('运行时依赖都是仓内的包', () => {
    const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf-8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const names = [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies].flatMap(deps =>
      Object.keys(deps ?? {}),
    );
    expect(names).toContain('@aalis/kernel');
    expect(names.filter(name => !name.startsWith('@aalis/'))).toEqual([]);
  });

  it('exports 只有包根与 package.json 两项，与内核的同形：深路径不开放', () => {
    const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf-8')) as { exports?: Record<string, object> };
    expect(pkg.exports).toEqual({
      '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      './package.json': './package.json',
    });
    // types 须排在 default 前：条件按书写顺序匹配，default 在前时 TypeScript 走不到 types
    expect(Object.keys(pkg.exports?.['.'] ?? {})).toEqual(['types', 'default']);
  });

  it('源码只引相对路径与仓内的包', () => {
    const files = sources(join(PKG, 'src'));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.flatMap(file =>
      specifiers(readFileSync(file, 'utf-8'))
        .filter(spec => !spec.startsWith('.') && !spec.startsWith('@aalis/'))
        .map(spec => `${relative(PKG, file)} → ${spec}`),
    );
    expect(offenders).toEqual([]);
  });
});

/**
 * 宿主全局白名单：core 的源码用到的、浏览器 / Node / Deno / Bun / Workers 都提供的全局，签名只列用到的形状。
 * core 要用新的宿主全局，先确认各目标运行时都提供，再在这里登记。
 */
const HOST_GLOBALS = `
declare function queueMicrotask(callback: () => void): void;
declare function structuredClone<T>(value: T): T;
declare function setTimeout(handler: () => void, timeout?: number): number;
declare function clearTimeout(id: number | undefined): void;
interface AbortSignal {
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}
interface AbortController {
  readonly signal: AbortSignal;
  abort(): void;
}
declare var AbortController: { prototype: AbortController; new (): AbortController };
`;

/** 探针自检：编译配置漏进 Node 或 DOM 类型时，这些名字会变得可见 */
const HOST_ONLY = ['process', 'Buffer', 'require', '__dirname', 'console', 'window'];

describe('kernel、core、runtime 三层谁引谁', () => {
  const PACKAGES = join(PKG, '..');
  /** file 里的模块说明符 spec 指的是不是 target 这个包：包名、它底下的深路径，或落进它目录的相对路径 */
  const refersTo = (target: string, file: string, spec: string): boolean =>
    spec === target ||
    spec.startsWith(`${target}/`) ||
    (spec.startsWith('.') &&
      resolve(dirname(file), spec).startsWith(join(PACKAGES, target.replace('@aalis/', '')) + sep));
  /** 源码引了给定的包的别的包，给包目录名（那个包自己的文件互相引用不算） */
  const importers = (target: string): string[] =>
    readdirSync(PACKAGES).filter(
      name =>
        name !== target.replace('@aalis/', '') &&
        existsSync(join(PACKAGES, name, 'src')) &&
        sources(join(PACKAGES, name, 'src')).some(file =>
          specifiers(readFileSync(file, 'utf-8')).some(spec => refersTo(target, file, spec)),
        ),
    );
  const coreDeps = Object.keys(
    (JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf-8')) as { dependencies: Record<string, string> })
      .dependencies,
  ).map(name => name.replace('@aalis/', ''));

  it('认一个包不只认包名：它底下的深路径、落进它目录的相对路径也算引了它', () => {
    const from = join(PACKAGES, 'plugin-x', 'src', 'index.ts');
    const refers = (spec: string) => refersTo('@aalis/runtime', from, spec);
    expect(['@aalis/runtime', '@aalis/runtime/src/start.js', '../../runtime/src/start.js'].filter(refers)).toHaveLength(
      3,
    );
    expect(['@aalis/runtime-extra', './runtime.js', '../../runtime-extra/src/x.js'].filter(refers)).toEqual([]);
  });

  it('内核只由 core 直接引；core 不依赖契约包，它依赖的包不引它（引了成环）', () => {
    // 别的包（插件、契约包、schema 与工具包、runtime）一律从 @aalis/core 引：它把内核的导出原样带出。
    // core 自己提供或取用的服务，契约就在 core 里：放进契约包，那个包就得绕过 core 直接引内核
    expect(importers('@aalis/kernel')).toEqual(['core']);
    expect(coreDeps.filter(name => name.startsWith('api-'))).toEqual([]);
    expect(importers('@aalis/core').filter(name => coreDeps.includes(name))).toEqual([]);
  });

  it('插件、契约、schema 与工具包不引 runtime：Node 宿主只由宿主入口引', () => {
    const offenders = importers('@aalis/runtime').filter(name => /^(plugin|api|schema|util)-/.test(name));
    expect(offenders).toEqual([]);
  });
});

describe('@aalis/core 包内的文件之间没有引用环', () => {
  // 文件平铺、不分目录，守的是方向：谁引谁排得成一条线。只引类型的也算，成环就排不出先后。
  // 语言包引回字典的类型（locales/en.ts → texts.ts）是各包文字字典共用的写法，语言包按不引别人算
  it('从任何一个文件出发，沿引用走不回它自己', () => {
    const src = join(PKG, 'src');
    const graph = new Map(
      sources(src).map(file => [
        file,
        file.includes(`${sep}locales${sep}`)
          ? []
          : specifiers(readFileSync(file, 'utf-8'))
              .filter(spec => spec.startsWith('.'))
              .map(spec => resolve(dirname(file), spec.replace(/\.js$/, '.ts'))),
      ]),
    );
    expect(graph.size).toBeGreaterThan(0);
    const reaches = (from: string, to: string, seen: Set<string>): boolean =>
      (graph.get(from) ?? []).some(next => next === to || (!seen.has(next) && reaches(next, to, seen.add(next))));
    const onCycle = [...graph.keys()].filter(file => reaches(file, file, new Set()));
    expect(onCycle.map(file => relative(src, file))).toEqual([]);
  });
});

describe('@aalis/core 的源码只用 ES 标准库与登记的宿主全局', () => {
  // 不加载 @types/node，lib 只留 ES 标准库：process、Buffer 这类宿主专有的全局因此报「找不到名称」并给出位置。
  // core 引的仓内包按源码一同编译，它们自己缺的名字不算在 core 头上，只看落在 core 源码里的错误
  const probeConfig = { compilerOptions: { types: [], lib: ['ES2022'] }, include: [join(PKG, 'src')] };
  const inCore = (errs: string[]) => errs.filter(e => e.startsWith('packages/core/src/'));
  const missingNames = (errs: string[]) => errs.map(e => /Cannot find name '(\w+)'/.exec(e)?.[1] ?? e).sort();

  it('不加载 Node 与 DOM 类型编译 core 的源码，落在 core 里的错误为零', () => {
    const errs = runTscProbe(`${HOST_GLOBALS}${HOST_ONLY.map(name => `void ${name};\n`).join('')}`, probeConfig);
    expect(inCore(errs)).toEqual([]);
    const probe = missingNames(errs.filter(e => e.includes('.aalis-type-probe-')));
    expect(probe, '探针只应在自检名单上报错，编译配置不得漏进 Node 或 DOM 类型').toEqual([...HOST_ONLY].sort());
  });

  it('去掉白名单时 core 缺的恰好是白名单登记的名字', () => {
    // 证明 core 的源码确实在编译范围内（否则上一条无论如何都通过），且白名单没有 core 用不到的多余项
    const registered = [...new Set([...HOST_GLOBALS.matchAll(/(?:function|interface|var) (\w+)/g)].map(m => m[1]))];
    expect([...new Set(missingNames(inCore(runTscProbe('', probeConfig))))]).toEqual(registered.sort());
  });
});
