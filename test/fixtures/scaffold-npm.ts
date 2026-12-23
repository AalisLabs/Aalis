import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll } from 'vitest';

/**
 * 跑真 create-aalis 的用例拿它当 npm，回带着它的 PATH：装模板包时放进仓库里模板的源码（跑脚手架的进程要带 tsx），别的安装直接成功；
 * template 与 project 各换掉其中一段 sh。这个测试文件跑完后删掉。真 npm 装模板包见 test/integration/template-download.test.ts
 */
export function scaffoldPath({ template, project }: { template?: string; project?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-scaffold-npm-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const source = new URL('../../packages/template/src/index.ts', import.meta.url).href;
  mkdirSync(join(dir, 'template'));
  writeFileSync(join(dir, 'template/package.json'), JSON.stringify({ type: 'module', main: 'index.js' }));
  writeFileSync(join(dir, 'template/index.js'), `export { default } from '${source}';\n`);
  const lines = [
    '#!/bin/sh',
    `if grep -q '"@aalis/template"' package.json; then`,
    template ?? `mkdir -p node_modules/@aalis && cp -R '${join(dir, 'template')}' node_modules/@aalis/template`,
    'else',
    project ?? 'exit 0',
    'fi',
  ];
  writeFileSync(join(dir, 'npm'), `${lines.join('\n')}\n`);
  chmodSync(join(dir, 'npm'), 0o755);
  return `${dir}${delimiter}${process.env.PATH}`;
}
