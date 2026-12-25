// ════════════════════════════════════════════════════════════
// 列本机文件夹（dirs/list）：界面登记工作区时逐层选目录。只交子文件夹的名字，不读文件；结果只回给这条连接的读者
// （owner 的浏览器），不进模型的上下文，所以不按读写都要批的路径筛；登记时的目录校验另把受保护的目录挡在外面。
// ════════════════════════════════════════════════════════════

// biome-ignore lint/style/noRestrictedImports: 界面逐层选的是本机任意文件夹，不在存储根里，要取真实路径、列子文件夹
import { realpath } from 'node:fs/promises';
// biome-ignore lint/style/noRestrictedImports: 不给路径时从操作系统用户的主目录列起
import { homedir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { RPC_ERROR_CODES, type SessionMethodParams, type SessionMethodResult } from '@aalis/api-session-protocol';
import { entriesOf } from '@aalis/util-node-nofollow';
import { ProtocolError } from './connection.js';
import { t } from './texts.js';

/**
 * 列 path（不给时是用户主目录）下的子文件夹：不跟符号链接，不列点开头的，按名字排。名字里带换行的也不列：界面的路径框是
 * 单行的，写不下它（点进去之后框里显示的与要交的就不是同一个路径）
 */
export async function listDirs({
  path = homedir(),
}: SessionMethodParams<'dirs/list'>): Promise<SessionMethodResult<'dirs/list'>> {
  const refuse = (key: 'dirsNotAbsolute' | 'dirsMissing' | 'dirsNotDir' | 'dirsUnreadable') =>
    new ProtocolError(RPC_ERROR_CODES.invalidParams, t(key, { path }));
  if (!isAbsolute(path)) throw refuse('dirsNotAbsolute');
  let real: string;
  let names: string[];
  try {
    real = await realpath(path);
    // 按各项自己算：指向文件夹的符号链接不算文件夹；查不到属性的一项不列，别的照列
    names = (await entriesOf(real, async () => undefined)).flatMap(entry =>
      typeof entry.name === 'string' && entry.isDirectory() && !/^\.|[\r\n]/.test(entry.name) ? [entry.name] : [],
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw refuse(code === 'ENOENT' ? 'dirsMissing' : code === 'ENOTDIR' ? 'dirsNotDir' : 'dirsUnreadable');
  }
  const parent = dirname(real);
  return { path: real, ...(parent === real ? {} : { parent }), dirs: names.sort() };
}
