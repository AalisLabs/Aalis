import { readFileSync } from 'node:fs';
import { expect } from 'vitest';

const DOC = new URL('../../docs/core/kernel-codes.md', import.meta.url);

/**
 * 核对 docs/core/kernel-codes.md 一节（`## 信号`、`## 抛错`）里的各张表：代号一个不多一个不少、不重复，每个代号的数据正好
 * 是 `data` 里的那几个名字。数据那一格用「；」分段，每段以数据名开头，几个并列的用「、」；后面的说明里加了反引号的是取值与
 * 别处的名字。交回各代号末一格写的
 */
export function checkCodesDoc(section: string, data: Record<string, string[]>): Map<string, string> {
  const body =
    readFileSync(DOC, 'utf8')
      .split(/^## /m)
      .find(part => part.startsWith(`${section}\n`)) ?? '';
  const rows = [...body.matchAll(/^\| `([a-z-]+)` \|(.*)\|$/gm)].map(([, code, rest]) => ({
    code,
    cells: rest.split('|').map(cell => cell.trim()),
  }));
  expect(rows.map(row => row.code).sort()).toEqual(Object.keys(data).sort());
  for (const { code, cells } of rows) {
    const segments = cells[0] === '' ? [] : cells[0].split('；');
    const written = segments.flatMap(segment => /^`\w+`(?:、`\w+`)*/.exec(segment)?.[0].match(/\w+/g) ?? segment);
    expect(written.sort(), code).toEqual([...new Set(data[code])].sort());
  }
  return new Map(rows.map(({ code, cells }) => [code, cells.at(-1) ?? '']));
}
