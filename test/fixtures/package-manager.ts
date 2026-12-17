/** 进程替身读文件时按文件系统的错误码区分缺失。 */
export function fileBytes(text: string | undefined): Uint8Array {
  if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return Buffer.from(text);
}

/** 市场取权限位的 stat：macOS 上是系统自带的那个 */
export const isStat = (cmd: string) => cmd === 'stat' || cmd === '/usr/bin/stat';

/** 快照、临时文件与目录锁用的命令；读开机标识的 sysctl 在替身里读不到，锁里不记这一项 */
export function isMarketTempCommand(cmd: string, args: readonly string[]): boolean {
  return (
    isStat(cmd) ||
    ['realpath', 'mktemp', '/usr/sbin/sysctl'].includes(cmd) ||
    args.some(a => a.includes('.aalis-package-manager.lock'))
  );
}

/** 模拟市场的文件命令，未提供内存文件表时只返回命令输出。 */
export function marketFileCommand(
  files: Map<string, string> | undefined,
  cmd: string,
  [source, target]: readonly string[],
  input?: string | Uint8Array,
) {
  if (cmd === 'realpath') return source;
  if (isStat(cmd)) return '644';
  if (!files) return cmd === 'mktemp' ? source : '';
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
