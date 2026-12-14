/** 进程替身读文件时按文件系统的错误码区分缺失。 */
export function fileBytes(text: string | undefined): Uint8Array {
  if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return Buffer.from(text);
}

export function isMarketTempCommand(cmd: string, args: readonly string[]): boolean {
  return cmd === 'mktemp' || args.some(a => a.includes('.aalis-package-manager.lock'));
}

/** 在内存文件表里模拟市场创建同目录临时文件、独占链接与清理。 */
export function marketFileCommand(
  files: Map<string, string>,
  cmd: string,
  args: readonly string[],
  input?: string | Uint8Array,
) {
  const [source, target] = args;
  if (cmd === 'mktemp') {
    const path = source.replace(/X+$/, crypto.randomUUID());
    files.set(path, '');
    return path;
  }
  if (cmd === 'tee') files.set(source, Buffer.from(input!).toString());
  if (cmd === 'ln') {
    if (files.has(target)) throw new Error('EEXIST');
    files.set(target, files.get(source)!);
  }
  if (cmd === 'rm') files.delete(target);
  return '';
}
