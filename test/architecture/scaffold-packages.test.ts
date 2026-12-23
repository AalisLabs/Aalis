import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT, sourceFiles } from '../helpers/package-program.js';

// ════════════════════════════════════════════════════════════
// create-aalis 不认识任何插件：装哪些、怎么配、生成什么文件都在它运行时下载的模板包 @aalis/template 里，插件增删或项目布局变了只发
// 模板包。源码（注释也算）里不出现第一方插件的包名（plugin-xxx，带不带 @aalis/ 都算），出现的 @aalis/ 包只有它的依赖与模板包；
// 模板包不随它安装，只在开发时引类型。
// ════════════════════════════════════════════════════════════

const SCAFFOLD = join(ROOT, 'packages/create-aalis');
const plugins = readdirSync(join(ROOT, 'packages')).filter(dir => dir.startsWith('plugin-'));
const PLUGIN = new RegExp(`(?<![\\w-])(?:${plugins.join('|')})(?![\\w-])`, 'g');

describe('create-aalis 不认识任何插件', () => {
  const files = sourceFiles().filter(file => file.startsWith(SCAFFOLD + sep));
  const source = files.map(file => readFileSync(file, 'utf-8')).join('\n');
  const manifest = JSON.parse(readFileSync(join(SCAFFOLD, 'package.json'), 'utf-8'));

  it('源码里没有第一方插件的包名', () => {
    expect(plugins.length, '没有扫到第一方插件').toBeGreaterThan(50);
    expect(files.map(file => file.slice(SCAFFOLD.length + 1).replaceAll(sep, '/')).sort()).toEqual([
      'src/cli.ts',
      'src/locales/en.ts',
      'src/texts.ts',
    ]);
    expect(source.match(PLUGIN) ?? []).toEqual([]);
  });

  it('提到的 @aalis/ 包只有依赖与模板包；模板包是开发依赖，只引类型', () => {
    const dependencies = Object.keys(manifest.dependencies);
    expect(dependencies).not.toContain('@aalis/template');
    expect([...new Set(source.match(/@aalis\/[\w-]+/g))].sort()).toEqual([...dependencies, '@aalis/template'].sort());
    const imports = source.match(/^import [^;]*? from '@aalis\/template';$/gm) ?? [];
    expect(imports.filter(line => !line.startsWith('import type '))).toEqual([]);
    expect(imports).toHaveLength(1);
  });
});
