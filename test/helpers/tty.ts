import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

/** 假 TTY：输入是能发按键的流（原始模式的开关什么都不做），输出收下写出的每一段，行列固定 */
export function fakeTerminal(rows: number, columns: number) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
  const writes: string[] = [];
  const output = Object.assign(new EventEmitter(), {
    isTTY: true,
    rows,
    columns,
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
  });
  return { input, output, writes };
}
