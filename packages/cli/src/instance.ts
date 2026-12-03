import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientArgs } from './args.js';
import { ClientArgsError } from './args.js';

// ════════════════════════════════════════════════════════════
// 找实例：数据目录按宿主的规则定，取 runtime 的解析（--data、环境变量 <前缀>DATA、profile、部署目录下的 data/），
// 不另写一份。runtime 在判完参数之后才加载，`--help` 与参数报错用不到它。
// 实例的 WebUI 服务开始监听后在数据目录的 run/webui.json 写下地址与 Cookie 串，停下时删掉。
// ════════════════════════════════════════════════════════════

/** 运行文件里的连接信息 */
export interface RunInfo {
  /** WebUI 服务的访问地址 */
  readonly url: string;
  /** Cookie 请求头的值：带着它的 /session 升级算已登录 */
  readonly cookie: string;
}

/** 运行文件的内容不对 */
export class RunFileError extends Error {
  override name = 'RunFileError';
}

/**
 * 数据目录与它的运行文件的路径。参数与环境变量有误时抛 {@link ClientArgsError}，说明取宿主的原文。
 * cwd 是解析相对路径的基准，取不到（启动目录已被删除）时不给
 */
export async function locateInstance(input: {
  name: string;
  /** 部署目录，绝对路径 */
  appDir: string;
  args: Pick<ClientArgs, 'data' | 'profile'>;
  env: Readonly<Record<string, string | undefined>>;
  cwd?: string;
}): Promise<{ data: string; runFile: string }> {
  const { derivePaths, HostArgsError, resolveDataDir } = await import('@aalis/runtime');
  const { name, appDir } = input;
  try {
    const { dir, profile } = resolveDataDir(input);
    const paths = derivePaths(dir, appDir, { name, profile });
    return { data: paths.data, runFile: join(paths.run, 'webui.json') };
  } catch (err) {
    if (err instanceof HostArgsError) throw new ClientArgsError(err.message);
    throw err;
  }
}

/** 读运行文件：没有这个文件时是实例没在运行，为 undefined；内容不对时抛 {@link RunFileError} */
export async function readRunFile(file: string): Promise<RunInfo | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RunFileError(`The run file is not JSON: ${file}`);
  }
  const { url, cookie } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof url !== 'string' || !URL.canParse(url) || new URL(url).protocol !== 'http:') {
    throw new RunFileError(`The run file has no http url: ${file}`);
  }
  if (typeof cookie !== 'string' || cookie === '') throw new RunFileError(`The run file has no cookie: ${file}`);
  return { url, cookie };
}
