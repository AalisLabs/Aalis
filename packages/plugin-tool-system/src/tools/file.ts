/**
 * 文件操作工具组
 *
 * 路径是本机的路径：绝对路径，或相对当前目录的路径（当前目录是会话字段，cd 切换，没有时是场所的主目录）。一次调用要碰的全部目标
 * 一起交判定，过了经存储的本机文件视图读写；交回与结果里的路径是真实路径。
 */

import { isUtf8 } from 'node:buffer';
import { basename, relative, sep } from 'node:path';
import { createContext, Script } from 'node:vm';
import type { TurnPeople } from '@aalis/api-authority';
import { attachmentRef, attachmentScopeOf } from '@aalis/api-media';
import type { BoundStorage, LocalFiles } from '@aalis/api-storage';
import { isStorageNotFound, localCall, readLocalFileWithin } from '@aalis/api-storage';
import type { BoundTools } from '@aalis/api-tools';
import { toSource } from '@aalis/schema-i18n';
import type { LocalDeps } from './local.js';

interface FileConfig extends LocalDeps {
  maxReadSize: number;
  maxSearchBytes: number;
  maxWriteSize: number;
}

/**
 * 取文件的依赖：碰本机的那几样，另从存储读会话里收到的文件（看大小、读出），附件判据要的服务（api-media 的 attachmentScopeOf），
 * 与这一轮是不是 owner
 */
interface TakeDeps extends LocalDeps {
  isOwner: (people: TurnPeople) => boolean;
  storage: Pick<BoundStorage, 'local' | 'stat' | 'readFile'>;
  received: Parameters<typeof attachmentScopeOf>[1];
  maxWriteSize: number;
}

/**
 * 编辑、追加要改的原文，按字节交回（不解码：不是 UTF-8 的原文解码再编码会改坏没动的字节）。写回的整份内容受 maxWriteSize 管，
 * 原文超过它时写回必然超过（追加）或只有删掉大段才不超（编辑）：超过的不读，交回 undefined；判过大小之后文件变大的，读到超过
 * 也停下
 */
async function readOriginal(files: LocalFiles, path: string, maxWriteSize: number): Promise<Buffer | undefined> {
  const { size } = await files.stat(path);
  const data = size > maxWriteSize ? size : await readLocalFileWithin(files, path, maxWriteSize);
  return typeof data === 'number' ? undefined : data;
}

function jsonError(err: unknown): string {
  return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 按路径的串行闸。
 *
 * agent 同一轮把所有 tool call 丢进 Promise.all 并行跑，而 file_edit / file_append 是
 * 「读—改—写」：两次改同一文件会各读到同一份原文、后写者盖掉前写者，两边都回「成功」。
 * 所有改动类工具（edit/append/write/take/move/delete）都经此闸，同一路径排队执行。键是接好当前目录的绝对路径：同一批调用改同一个
 * 文件时写法相同，经链接的另一种写法不归同一把锁。
 * 多键（move 的两端）按字典序依次获取，避免两个交叉 move 互等。
 */
const fileLocks = new Map<string, Promise<void>>();

function withFileLock<T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(paths)].sort();
  const acquire = (i: number): Promise<T> => {
    if (i >= keys.length) return fn();
    const key = keys[i];
    const prev = fileLocks.get(key) ?? Promise.resolve();
    const run = prev.then(() => acquire(i + 1));
    // tail 吞掉失败：前一个出错也要放行后来者；只有队尾自己执行完毕才清键，避免 Map 无界增长
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    fileLocks.set(key, tail);
    void tail.then(() => {
      if (fileLocks.get(key) === tail) fileLocks.delete(key);
    });
    return run;
  };
  return acquire(0);
}

/** 一次 file_search 里正则匹配的总时长上限（毫秒）：用完就停下，回说明 */
const MATCH_TIME_MS = 1000;
/** 一批交给匹配的行数：每批进出一次专用的上下文要几十微秒，按批摊开 */
const MATCH_BATCH_LINES = 256;

/** 交给匹配脚本的一批行：从 at 起逐行匹配，命中的下标记进 hits；到时限被打断时 at 停在正在匹配的那一行 */
interface MatchJob {
  readonly regex: RegExp;
  readonly lines: readonly string[];
  at: number;
  readonly hits: number[];
}

/**
 * 正则匹配跑在这个专用的上下文里：V8 的正则同步执行，在主上下文里回溯时超时与中止信号都打不断；vm 的时限管 runInContext 跑的
 * 脚本，到时连正在回溯的匹配一起打断（抛 ERR_SCRIPT_EXECUTION_TIMEOUT）
 */
const matchContext = createContext({ job: undefined as MatchJob | undefined });
const MATCH_SCRIPT = new Script(
  '{ const job = globalThis.job; for (; job.at < job.lines.length; job.at++) if (job.regex.test(job.lines[job.at])) job.hits.push(job.at); }',
);

/** 一次 file_search 的匹配方式：正则、单行只搜开头多少字节（这次调用的 maxSearchBytes），与各文件共用的匹配时长余量（毫秒） */
interface Search {
  readonly regex: RegExp;
  readonly lineBytes: number;
  timeLeft: number;
}

/** 匹配一批行，用掉的时长从余量里扣：交回命中的下标，到时限时另交回停在哪一行（批内下标） */
function matchBatch(search: Search, lines: readonly string[]): { hits: readonly number[]; stuck?: number } {
  if (search.timeLeft <= 0) return { hits: [], stuck: 0 };
  const job: MatchJob = { regex: search.regex, lines, at: 0, hits: [] };
  matchContext.job = job;
  const start = performance.now();
  try {
    MATCH_SCRIPT.runInContext(matchContext, { timeout: Math.ceil(search.timeLeft) });
    return { hits: job.hits };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
    return { hits: job.hits, stuck: job.at };
  } finally {
    search.timeLeft -= performance.now() - start;
    matchContext.job = undefined;
  }
}

/** 匹配用完时限时的说明：at 是停在哪一行（「停在第 3 行」） */
const slowAdvice = (at: string) =>
  `正则匹配用完了 ${MATCH_TIME_MS / 1000} 秒的时限，${at}（这一行没有搜）：这个正则在这一行附近太慢，换简单的写法或用 isRegex:false 再搜；`;

/** 只搜了开头的超长行的说明：line 是哪一行 */
const cutAdvice = (line: string, lineBytes: number) =>
  `${line}超过单行上限 ${lineBytes} 字节，只搜了开头的 ${lineBytes} 字节，后面没有搜，用 exec 或 file_read 查这一行。`;

/** 一个文件搜到哪：没停下时扫完了；停下时 nextStartLine 是接着扫的那一行，slow 为停在匹配的时限上（那一行没有搜） */
type FileSearch = {
  matches: Array<{ line: number; content: string }>;
  scannedBytes: number;
  scannedLines: number;
  /** 超过单行上限、只搜了开头的那一行：它的字节数够上预算，扫到它就停下，一次至多一行 */
  cutLine?: number;
} & ({ truncated: false } | { truncated: true; nextStartLine: number; slow?: true });

/**
 * 逐行搜一个文件，从 startLine 起。命中数到 maxResults、扫过的字节够上 budget（剩余的扫描预算，只决定扫完哪一行之后停下）就停在
 * 那一行之后；正则匹配用完时限就停在正在匹配的那一行。行按批交给匹配，再按序照上面的规则记
 */
async function searchTextStream(
  files: LocalFiles,
  path: string,
  search: Search,
  startLine: number,
  maxResults: number,
  budget: number,
  signal: AbortSignal | undefined,
): Promise<FileSearch> {
  const stream = await files.createReadStream(path);
  const matches: Array<{ line: number; content: string }> = [];
  let lineNumber = 0;
  let scannedBytes = 0;
  let scannedLines = 0;
  let cutLine: number | undefined;
  let batch: Array<{ line: number; text: string; cut: boolean; bytes: number }> = [];
  let batchBytes = 0;
  /** 匹配这一批并按序记，停下时交回接着扫的那一行 */
  const settle = (): { next: number; slow?: true } | undefined => {
    const { hits, stuck } = matchBatch(
      search,
      batch.map(each => each.text),
    );
    const hit = new Set(hits);
    for (const [i, { line, text, cut, bytes }] of batch.entries()) {
      if (i === stuck) return { next: line, slow: true };
      scannedLines++;
      scannedBytes += bytes;
      if (cut) cutLine = line;
      if (hit.has(i)) matches.push({ line, content: text });
      if (matches.length >= maxResults || scannedBytes >= budget) return { next: line + 1 };
    }
    batch = [];
    batchBytes = 0;
    return undefined;
  };

  let stop: { next: number; slow?: true } | undefined;
  for await (const { text, cut } of iterLines(stream, search.lineBytes)) {
    // 一个文件要扫一阵：每一行之前看停下信号，停下即抛中止原因
    signal?.throwIfAborted();
    lineNumber++;
    if (lineNumber < startLine) continue;
    const bytes = Buffer.byteLength(text, 'utf-8') + 1;
    batch.push({ line: lineNumber, text, cut, bytes });
    batchBytes += bytes;
    // 这一批够上预算就不再往下读：停在哪一行之内由 settle 定
    if (batch.length < MATCH_BATCH_LINES && scannedBytes + batchBytes < budget) continue;
    stop = settle();
    if (stop) break;
  }
  if (!stop && batch.length > 0) stop = settle();

  const scanned = { matches, scannedBytes, scannedLines, ...(cutLine !== undefined && { cutLine }) };
  return stop
    ? { ...scanned, truncated: true, nextStartLine: stop.next, ...(stop.slow && { slow: true }) }
    : { ...scanned, truncated: false };
}

/** 把 startLine/endLine 参数解析成行区间；两者都没给（或都不是正数）返回 undefined。 */
function resolveLineRange(
  startArg: number | undefined,
  endArg: number | undefined,
): { start: number; end: number } | undefined {
  const startNum = Math.floor(startArg ?? 0);
  const endNum = Math.floor(endArg ?? 0);
  const hasStart = startNum > 0;
  const hasEnd = endNum > 0;
  if (!hasStart && !hasEnd) return undefined;
  const start = hasStart ? startNum : 1;
  return { start, end: hasEnd ? Math.max(start, endNum) : Number.MAX_SAFE_INTEGER };
}

/**
 * 按行读取，且**单行自带字节上限**。
 *
 * 不用 node:readline：它在见到 \n 之前会把整条行累积成一个 JS 字符串，于是无换行的大文件
 * （单行 JSON、压缩产物）被整体物化——预算判定发生在行已成型之后，maxReadSize /
 * maxSearchBytes 形同虚设。更糟的是超过 V8 单字符串上限时抛的 RangeError 从
 * ReadStream.emit('data') 栈上同步抛出，for-await 的 try/catch 接不住，会一路逃到
 * runtime 的 uncaughtException 处理器把整个进程打掉（实测 640MB 无换行输入即触发）。
 *
 * 这里直接消费 Buffer 分块按 \n 切行：单行累计超过 maxLineBytes 时产出截断前缀并标记
 * cut，随后丢弃直到下一个换行，峰值内存因此有界。`\r\n` 与 readline 的
 * `crlfDelay: Infinity` 同义——按一个换行处理。
 */
async function* iterLines(
  stream: NodeJS.ReadableStream,
  maxLineBytes: number,
): AsyncGenerator<{ text: string; cut: boolean }> {
  const cap = Math.max(1, maxLineBytes);
  let pending: Buffer[] = [];
  let pendingLen = 0;
  /** 当前行已超上限：余下部分整段丢弃，直到下一个换行 */
  let dropping = false;

  const decode = (raw: Buffer): string => {
    const end = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.length - 1 : raw.length;
    return raw.subarray(0, end).toString('utf-8');
  };

  for await (const chunk of stream) {
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    while (buf.length > 0) {
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        if (dropping) break;
        pending.push(buf);
        pendingLen += buf.length;
        if (pendingLen > cap) {
          yield { text: Buffer.concat(pending).subarray(0, cap).toString('utf-8'), cut: true };
          pending = [];
          pendingLen = 0;
          dropping = true;
        }
        break;
      }
      const head = buf.subarray(0, nl);
      buf = buf.subarray(nl + 1);
      if (dropping) {
        dropping = false;
        continue;
      }
      pending.push(head);
      pendingLen += head.length;
      const whole = Buffer.concat(pending);
      yield pendingLen > cap
        ? { text: whole.subarray(0, cap).toString('utf-8'), cut: true }
        : { text: decode(whole), cut: false };
      pending = [];
      pendingLen = 0;
    }
  }
  if (!dropping && pendingLen > 0) {
    const whole = Buffer.concat(pending);
    yield pendingLen > cap
      ? { text: whole.subarray(0, cap).toString('utf-8'), cut: true }
      : { text: decode(whole), cut: false };
  }
}

/**
 * 按行范围流式读取（与 searchTextStream 同一套 createReadStream + iterLines 按行切分）。
 *
 * - 只把 [start, end] 区间的行收进内存，maxBytes 是**返回内容**的上限（不是扫描上限，
 *   否则深处的行范围永远读不到）
 * - 区间读完后只在扫描预算内继续数总行数：小文件能给出准确 totalLines，
 *   大文件则省掉整篇扫描、不返回 totalLines
 */
async function readLineRange(
  files: LocalFiles,
  path: string,
  start: number,
  end: number,
  maxBytes: number,
): Promise<{ lines: string[]; totalLines?: number; truncated: boolean; firstLineCut: boolean }> {
  const stream = await files.createReadStream(path);
  const lines: string[] = [];
  let lineNumber = 0;
  let scannedBytes = 0;
  let collectedBytes = 0;
  let truncated = false;
  let firstLineCut = false;
  let stopped = false;

  for await (const { text: line } of iterLines(stream, maxBytes)) {
    lineNumber++;
    const size = Buffer.byteLength(line, 'utf-8') + 1;
    scannedBytes += size;
    if (lineNumber >= start && lineNumber <= end) {
      collectedBytes += size;
      if (collectedBytes > maxBytes) {
        // 区间首行自身就超预算（单行压缩 js / 超长日志行）：按字节截断放进去，
        // 否则返回空内容再建议「缩小行范围」，模型无路可走
        if (lines.length === 0) {
          lines.push(Buffer.from(line, 'utf-8').subarray(0, maxBytes).toString('utf-8'));
          firstLineCut = true;
        }
        truncated = true;
        stopped = true;
        break;
      }
      lines.push(line);
    } else if (lineNumber > end && scannedBytes > maxBytes) {
      stopped = true;
      break;
    }
  }

  // 循环自然运行结束 = 读到了文件末尾，此时行号即总行数
  return { lines, truncated, firstLineCut, ...(stopped ? {} : { totalLines: lineNumber }) };
}

/**
 * 在原文里定位 oldText，行尾感知：先按原样找，再试 CRLF 写法、LF 写法（去重后逐个尝试）。
 * 返回命中次数、首个命中的位置与长度，以及该处该按哪种行尾写入 newText：
 * 多行匹配看命中文本自己的行尾；单行匹配看命中处所在行的行尾。
 */
function locateEdit(raw: string, oldText: string): { count: number; index: number; length: number; crlf: boolean } {
  const lf = oldText.replace(/\r\n/g, '\n');
  for (const text of new Set([oldText, lf.replace(/\n/g, '\r\n'), lf])) {
    const index = raw.indexOf(text);
    if (index === -1) continue;
    const count = raw.split(text).length - 1;
    let crlf: boolean;
    if (text.includes('\n')) {
      crlf = text.includes('\r\n');
    } else {
      const after = raw.indexOf('\n', index + text.length);
      const probe = after !== -1 ? after : raw.lastIndexOf('\n', index);
      crlf = probe > 0 && raw[probe - 1] === '\r';
    }
    return { count, index, length: text.length, crlf };
  }
  return { count: 0, index: -1, length: 0, crlf: false };
}

/**
 * 默认排除目录：扫描树时几乎从不需要进入的"噪声目录"。
 *
 * 设计动机：file_search/file_tree 走的是字典序深度优先 walk，扫到第一个含
 * node_modules 的子目录就可能把 maxSearchBytes 预算耗光，导致 `truncated: true`
 * 而真正想找的源码一行都没扫到，所以默认排除这些目录。用户传 `exclude: []` 可关闭全部默认。
 */
const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/out/**',
  '**/.git/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/.turbo/**',
  '**/.cache/**',
  '**/coverage/**',
  '**/.venv/**',
  '**/__pycache__/**',
];

/**
 * 路径级 glob，编译成按 `/` 切好的段数组。
 *
 * - `**` 匹配任意多段（含零段），故 `**` + `/node_modules/**` 同时匹配
 *   `node_modules/x` 与 `a/b/node_modules/x`
 * - `*` 单段内任意字符（不跨 `/`）
 * - `?` 单段内一个字符（不跨 `/`）
 *
 * 匹配的是相对扫描根的路径。
 */
type CompiledGlob = readonly string[];

export function compileGlob(pattern: string): CompiledGlob {
  return pattern.split('/');
}

/**
 * 段级双指针：`**` 记回溯点匹配任意多段，其余段交给 `matchGlob`（段内同样无回溯）。
 *
 * **不编译成正则**：`*` 译成 `[^/]*` 后，在无斜杠的单段路径上退化为 `.*`，与 `matchGlob`
 * 同源的灾难性回溯——`*?*?…` 这类 pattern 数十字符即可耗时数秒，而 V8 正则同步执行、
 * 超时打不断。exclude / include 由调用方给定且对每个 entry 各调一次，不能留这个面。
 */
export function matchGlobPath(relPath: string, segs: CompiledGlob): boolean {
  const parts = relPath.split('/');
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < parts.length) {
    if (pi < segs.length && segs[pi] === '**') {
      starPi = pi++;
      starSi = si;
    } else if (pi < segs.length && matchGlob(parts[si], segs[pi])) {
      si++;
      pi++;
    } else if (starPi >= 0) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (pi < segs.length && segs[pi] === '**') pi++;
  return pi === segs.length;
}

function matchAnyGlob(relPath: string, patterns: readonly CompiledGlob[]): boolean {
  for (const g of patterns) if (matchGlobPath(relPath, g)) return true;
  return false;
}

/** 相对扫描根的路径，段间用 `/`（glob 按它切段） */
function relPathFromRoot(root: string, child: string): string {
  return relative(root, child).split(sep).join('/');
}

/**
 * 按遍历序（深度优先、字典序稳定）逐个交出目录下非隐藏的文件路径，边走边交：调用方够了就停，后面的目录不再列。本机文件视图
 * 列目录时已不列读不得的。
 *
 * 用于 file_search 在目录上的批量搜索。失败的子目录会被跳过而不抛出。每进一层目录前看 signal，停下即抛中止原因。同一个目录按
 * 真实路径只走一次：指回上层的链接让遍历成环，指到别处的链接让同一批文件扫两遍。
 *
 * from 是续搜的断点（相对 root 的文件路径按 `/` 切开的各段）：断点路径上的各层只从断点那一项起走，排在它之前的项不列、不走；
 * 断点不在了（或被排除、是目录）时交出的第一个文件就不是它。断点之前走过的目录这一次没有记下，断点之后经链接指到它们的照样走。
 *
 * 关键：**目录级 exclude 在 walk 时早停**，命中的目录及其子树根本不进入，
 * 这才是避免 maxSearchBytes 预算被 node_modules 等噪声目录耗尽的根本手段。
 * 同时对文件维度也应用 exclude/include 做最终过滤。
 */
async function* walkFiles(
  files: LocalFiles,
  root: string,
  exclude: readonly CompiledGlob[],
  include: readonly CompiledGlob[],
  signal: AbortSignal | undefined,
  from: readonly string[],
): AsyncGenerator<string> {
  const walked = new Set<string>();
  async function* walk(dir: string, from: readonly string[]): AsyncGenerator<string> {
    signal?.throwIfAborted();
    const real = (await files.stat(dir).catch(() => null))?.path;
    if (real === undefined || walked.has(real)) return;
    walked.add(real);
    const entries = await files.list(dir).catch(() => null);
    if (!entries) return;
    // 视图交回的已是先目录后文件、各按名字排
    const at = from.length === 0 ? 0 : entries.findIndex(entry => entry.name === from[0]);
    if (at < 0) return;
    for (let i = at; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.name.startsWith('.')) continue;
      const rel = relPathFromRoot(root, entry.path);
      if (matchAnyGlob(rel, exclude)) continue;
      if (entry.isDirectory) {
        yield* walk(entry.path, i === at ? from.slice(1) : []);
      } else if (include.length === 0 || matchAnyGlob(rel, include)) {
        yield entry.path;
      }
    }
  }
  yield* walk(root, from);
}

/** file_tree 至多列这么多项（目录与文件合计）：列满了就停，后面的目录不再列 */
const TREE_ENTRIES = 500;

/** 读写本机：范围内 0 级起可用、不问，范围外只限 owner、一律要确认；在不在范围内由判定给，要问的由守卫出卡 */
const LOCAL_POLICY = { level: 'owner', inScope: 0, confirm: false } as const;

const PATH_HINT = '绝对路径，或相对当前目录的路径';

/** 取文件过不了附件判据时回给模型的话：先判后读，不存在也回这一句 */
const TAKE_OUT_OF_SCOPE =
  '这个引用不在这一轮能取的范围里：只认会话里收到的文件（工具结果或历史里的 ref），认不出是哪个会话的也不能取';
/** 别的会话收到的文件对这一轮的人不在范围内、这一轮也不是 owner：取文件不为它出卡 */
const TAKE_NOT_IN_RANGE = '这个文件是别的会话收到的，不在这个会话能读到的范围里，不能取进本机';

export function registerFileTools(tools: BoundTools, config: FileConfig): void {
  // ==================== file_read ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_read',
        description:
          `读取本机文件。路径用${PATH_HINT}。` +
          '给定 startLine/endLine 时按行流式读取，超过大小限制的文件也可按行范围读取部分内容。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件路径：${PATH_HINT}` },
            startLine: { type: 'number', description: '起始行号（从 1 开始，可选）' },
            endLine: { type: 'number', description: '结束行号（包含，可选）' },
            encoding: { type: 'string', description: '编码方式（可选，默认 utf-8；base64 读取二进制）' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:read'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([{ effect: 'read', path }]);
        const info = await files.stat(path);
        if (info.isDirectory) return JSON.stringify({ error: '路径是一个目录，请使用 file_list' });
        const encoding = args.encoding as string | undefined;
        const range = resolveLineRange(args.startLine as number | undefined, args.endLine as number | undefined);

        // 给了行范围就按行流式读：真正进内存的只有该区间，故不受整篇 maxReadSize 闸限制。
        // （闸若前置且不看行范围，模型照提示补上 startLine/endLine 后仍撞同一个错，无路可走。）
        if (range && encoding !== 'base64') {
          const result = await readLineRange(files, path, range.start, range.end, config.maxReadSize);
          return JSON.stringify({
            path: info.path,
            ...(result.totalLines !== undefined ? { totalLines: result.totalLines } : {}),
            startLine: range.start,
            endLine: range.start + result.lines.length - 1,
            content: result.lines.map((line, i) => `${range.start + i}\t${line}`).join('\n'),
            ...(result.truncated
              ? {
                  truncated: true,
                  advice: result.firstLineCut
                    ? `第 ${range.start} 行本身超过 ${config.maxReadSize} 字节上限，已按字节截断；该行其余内容请用 file_search 或 exec 处理。`
                    : `本次返回已达 ${config.maxReadSize} 字节上限，请缩小行范围继续读取。`,
                }
              : {}),
          });
        }

        // 判过大小之后文件变大的，读到超过上限就停下，同样按过大回，报读到的字节数
        const data =
          info.size > config.maxReadSize ? info.size : await readLocalFileWithin(files, path, config.maxReadSize);
        if (typeof data === 'number') {
          return JSON.stringify({
            error: `文件过大 (${data} 字节)，超过限制 ${config.maxReadSize} 字节。${
              encoding === 'base64'
                ? 'base64 读取不支持行范围，请改用其它方式获取该文件。'
                : '请使用 startLine/endLine 参数读取部分内容。'
            }`,
            size: data,
            path: info.path,
          });
        }

        if (encoding === 'base64') {
          return JSON.stringify({
            path: info.path,
            encoding: 'base64',
            size: info.size,
            content: data.toString('base64'),
          });
        }

        // 与 readLineRange（iterLines）同口径：\n / \r\n 都算换行、行内容不带 \r，结尾换行不算多一行
        const lines = data.toString('utf-8').split(/\r?\n/);
        if (lines[lines.length - 1] === '') lines.pop();
        return JSON.stringify({
          path: info.path,
          totalLines: lines.length,
          startLine: 1,
          endLine: lines.length,
          content: lines.map((line, i) => `${i + 1}\t${line}`).join('\n'),
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_write ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_write',
        description: `创建或覆盖本机文件，自动建上级目录。会完全覆盖已有文件内容。路径用${PATH_HINT}。`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件路径：${PATH_HINT}` },
            content: { type: 'string', description: '要写入的内容' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:write'],
    display: {
      kind: 'file-change',
      fields: { path: 'path', added: 'content' },
      result: { line: 'writtenLines.start' },
    },
    handler: async (args, callCtx) => {
      try {
        const content = args.content as string;
        const size = Buffer.byteLength(content, 'utf-8');
        if (size > config.maxWriteSize) {
          return JSON.stringify({ error: `内容过大，超过限制 ${config.maxWriteSize} 字节` });
        }
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([{ effect: 'write', path }]);
        return await withFileLock([path], async () => {
          const written = await files.writeFile(path, content);
          // 整份内容从第 1 行起；行数的算法同 file_edit 的 editedLines
          const writtenLines = { start: 1, count: content.split(/\r?\n/).length };
          return JSON.stringify({ path: written, size, writtenLines, message: '文件写入成功' });
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_move ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_move',
        description:
          `移动或重命名本机的文件或目录。from 与 to 都用${PATH_HINT}。` +
          '自动创建目标的上级目录；目标已存在则拒绝（不覆盖）。',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string', description: `源路径：${PATH_HINT}` },
            to: { type: 'string', description: `目标路径（含新文件名）：${PATH_HINT}` },
          },
          required: ['from', 'to'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:write'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const from = local.credential.at(args.from as string);
        const to = local.credential.at(args.to as string);
        // 两端一起判，一张卡：移走源与落下目标都是整个换掉那个路径
        const files = await local.open([
          { effect: 'write', path: from, whole: true },
          { effect: 'write', path: to, whole: true },
        ]);
        return await withFileLock([from, to], async () => {
          return JSON.stringify({ ...(await files.move(from, to)), message: '移动成功' });
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_mkdir ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_mkdir',
        description: `创建本机目录（递归，自动建所有缺失的上级目录；已存在则无操作）。路径用${PATH_HINT}。`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `目录路径：${PATH_HINT}` },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:write'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([{ effect: 'write', path }]);
        return JSON.stringify({ path: await files.mkdir(path), message: '目录已创建' });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_edit ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_edit',
        description:
          `通过唯一精确字符串替换编辑本机文件。路径用${PATH_HINT}。` +
          '匹配时容忍 CRLF/LF 差异，并按命中处的行尾写入 newText；只改动命中的那一段，其它内容原样保留。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件路径：${PATH_HINT}` },
            oldText: { type: 'string', description: '要被替换的原始文本（必须唯一精确匹配）' },
            newText: { type: 'string', description: '替换后的新文本' },
          },
          required: ['path', 'oldText', 'newText'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:read', 'local:write'],
    display: {
      kind: 'file-change',
      fields: { path: 'path', removed: 'oldText', added: 'newText' },
      result: { line: 'editedLines.start' },
    },
    handler: async (args, callCtx) => {
      try {
        const oldText = args.oldText as string;
        const newText = args.newText as string;
        if (!oldText) return JSON.stringify({ error: 'oldText 不能为空' });
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([
          { effect: 'read', path },
          { effect: 'write', path },
        ]);

        // 读—改—写全程持路径串行闸：并行的同文件编辑不再各读同一份原文、互相盖掉
        return await withFileLock([path], async () => {
          const original = await readOriginal(files, path, config.maxWriteSize);
          if (original === undefined) {
            return JSON.stringify({ error: `原文过大，超过限制 ${config.maxWriteSize} 字节，不能编辑` });
          }
          // 不是 UTF-8 的原文解码再编码会改坏没动的字节：不改
          if (!isUtf8(original)) {
            return JSON.stringify({ error: '文件不是 UTF-8 编码，不能按文本编辑；整份重写用 file_write' });
          }
          const raw = original.toString('utf-8');
          // 行尾感知定位：只替换命中的那一段，编辑处之外的字节（含混合行尾、孤 \r）原样保留
          const hit = locateEdit(raw, oldText);
          if (hit.count === 0) {
            return JSON.stringify({ error: '在文件中未找到 oldText。请确保文本精确匹配（包括空格和缩进）。' });
          }
          if (hit.count > 1) {
            return JSON.stringify({
              error: 'oldText 在文件中有多处匹配。请提供更多上下文以确保唯一匹配。',
              matchCount: hit.count,
            });
          }
          const insert = hit.crlf ? newText.replace(/\r?\n/g, '\r\n') : newText.replace(/\r\n/g, '\n');
          // 用 slice 拼接而非 String.replace：后者把 newText 当替换模式，
          // 其中的 $$ / $& / $` / $' 会被展开成别的内容，改坏文件。
          const newContent = raw.slice(0, hit.index) + insert + raw.slice(hit.index + hit.length);
          if (Buffer.byteLength(newContent, 'utf-8') > config.maxWriteSize) {
            return JSON.stringify({ error: `编辑后内容过大，超过限制 ${config.maxWriteSize} 字节` });
          }
          const written = await files.writeFile(path, newContent);

          // 行号按命中位置直接算：indexOf(newText) 在 newText 于前文出现过时会偏小
          return JSON.stringify({
            path: written,
            message: '编辑成功',
            editedLines: {
              start: raw.slice(0, hit.index).split(/\r?\n/).length,
              count: insert.split(/\r?\n/).length,
            },
          });
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_append ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_append',
        description: `向本机文件末尾追加内容，文件不存在时创建。路径用${PATH_HINT}。`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件路径：${PATH_HINT}` },
            content: { type: 'string', description: '要追加的内容' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:read', 'local:write'],
    display: { kind: 'file-change', fields: { path: 'path', added: 'content' } },
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([
          { effect: 'read', path },
          { effect: 'write', path },
        ]);
        const appendContent = args.content as string;
        // 读—改—写全程持路径串行闸，理由同 file_edit
        return await withFileLock([path], async () => {
          // 读原文失败不能吞成空串——整篇写回等于把原文静默截断成只剩新增部分。
          // 只有 not-found 才走「创建」；读原文的其余错误（权限/瞬时 IO）一律原样上报，
          // 宁可这次追加失败，也不拿空串当原文。
          let existing: Buffer | undefined;
          try {
            existing = await readOriginal(files, path, config.maxWriteSize);
          } catch (err) {
            if (!isStorageNotFound(err)) return jsonError(err);
            existing = Buffer.alloc(0);
          }
          if (existing === undefined) {
            return JSON.stringify({ error: `原文过大，超过限制 ${config.maxWriteSize} 字节，不能追加` });
          }
          // 按字节接在原文后面：原文是什么编码都原样保留
          const content = Buffer.concat([existing, Buffer.from(appendContent, 'utf-8')]);
          const size = content.length;
          if (size > config.maxWriteSize) {
            return JSON.stringify({ error: `追加后内容过大，超过限制 ${config.maxWriteSize} 字节` });
          }
          const written = await files.writeFile(path, content);
          return JSON.stringify({ path: written, size, message: '内容追加成功' });
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_delete ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_delete',
        description: `删除本机的文件或目录，目录会递归删除。路径用${PATH_HINT}。`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件或目录路径：${PATH_HINT}` },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:write'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([{ effect: 'write', path, whole: true }]);
        return await withFileLock([path], async () => {
          return JSON.stringify({ path: await files.delete(path), message: '删除成功' });
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_list ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_list',
        description:
          '列出本机目录中的文件和子目录，支持关键词过滤、类型过滤与分页。不传 path 默认列出当前目录。' +
          '翻页：下次调用传 offset = 上次 offset + limit，直到 has_more=false。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `目录路径：${PATH_HINT}；不传则列当前目录` },
            showHidden: { type: 'boolean', description: '是否显示隐藏文件（默认 false）' },
            keyword: { type: 'string', description: '按名称子串模糊匹配（不区分大小写）' },
            type: { type: 'string', enum: ['file', 'directory'], description: '只返回指定类型' },
            limit: { type: 'number', description: '本页最多返回条数，默认 50' },
            offset: { type: 'number', description: '跳过前 N 条用于翻页，默认 0' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:read'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string | undefined);
        const files = await local.open([{ effect: 'read', path }]);
        // 结果里的目录与各项一样是真实路径
        const dir = (await files.stat(path)).path;
        const entries = await files.list(dir);
        const showHidden = (args.showHidden as boolean) ?? false;
        const keyword = ((args.keyword as string | undefined) ?? '').trim().toLowerCase();
        const typeFilter = args.type as 'file' | 'directory' | undefined;
        const filtered = entries.filter(entry => {
          if (!showHidden && entry.name.startsWith('.')) return false;
          if (typeFilter === 'file' && entry.isDirectory) return false;
          if (typeFilter === 'directory' && !entry.isDirectory) return false;
          if (keyword && !entry.name.toLowerCase().includes(keyword)) return false;
          return true;
        });
        const limit = Math.max(1, Math.floor((args.limit as number) || 50));
        const offset = Math.max(0, Math.floor((args.offset as number) || 0));
        const pageItems = filtered.slice(offset, offset + limit).map(entry => ({
          name: entry.name,
          path: entry.path,
          type: entry.isDirectory ? 'directory' : 'file',
          size: entry.isDirectory ? undefined : entry.size,
          modified: entry.mtime,
        }));

        return JSON.stringify({
          path: dir,
          total: entries.length,
          matched: filtered.length,
          limit,
          offset,
          returned: pageItems.length,
          has_more: offset + pageItems.length < filtered.length,
          ...(keyword ? { keyword } : {}),
          ...(typeFilter ? { type: typeFilter } : {}),
          entries: pageItems,
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_info ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_info',
        description: `获取本机文件或目录的元信息。路径用${PATH_HINT}。`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `路径：${PATH_HINT}` },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:read'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([{ effect: 'read', path }]);
        const info = await files.stat(path);
        return JSON.stringify({
          path: info.path,
          type: info.isDirectory ? 'directory' : 'file',
          size: info.size,
          created: info.birthtime,
          modified: info.mtime,
          extension: info.ext,
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_search ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_search',
        description:
          '在本机文件中按行搜索匹配文本（内容搜索，非文件名搜索）。path 可为文件，也可为目录（目录将递归搜索所有文件并跨文件累计预算）。支持正则表达式和大小写控制。' +
          '目录搜索默认排除 node_modules / dist / build / .git / coverage / __pycache__ 等噪声目录；传 `exclude` 覆盖默认，或传 `exclude: []` 关闭全部默认。' +
          '结果被预算截断时（truncated: true）会给出 nextStartFile / nextStartLine：传同一个 path 加这两个值即从断点续搜。' +
          '如需按文件名/目录名查找，请使用 file_tree 的 pattern 参数。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `要搜索的文件或目录：${PATH_HINT}` },
            pattern: { type: 'string', description: '搜索模式（纯文本或正则表达式）' },
            isRegex: {
              type: 'boolean',
              description: `模式是否为正则表达式（默认 false）；isRegex:false 走字面量。一次搜索里匹配总共最多 ${MATCH_TIME_MS / 1000} 秒，用完就停下并写明停在哪一行。`,
            },
            ignoreCase: { type: 'boolean', description: '是否忽略大小写（默认 true）' },
            startLine: {
              type: 'number',
              description:
                '从第几行开始搜索（默认 1，用于继续上次截断的搜索）。文件模式=文件内起始行；目录模式须与 startFile 同传，表示在 startFile 内的起始行。',
            },
            startFile: {
              type: 'string',
              description:
                '目录模式续搜：从这个文件开始扫（相对 path 的文件路径，取上次返回的 nextStartFile），排序在它之前的文件整体跳过。仅目录搜索生效。',
            },
            maxResults: { type: 'number', description: '最大返回结果数（默认 50，最多 200）' },
            maxSearchBytes: { type: 'number', description: `单次最多扫描字节数（默认/上限 ${config.maxSearchBytes}）` },
            exclude: {
              type: 'array',
              items: { type: 'string' },
              description:
                '路径级 glob 排除模式（支持 ** / * / ?），仅目录搜索生效。例：["**/node_modules/**","**/dist/**"]。' +
                '不传 → 使用默认排除集；传 [] → 关闭默认全量搜索。',
            },
            include: {
              type: 'array',
              items: { type: 'string' },
              description: '路径级 glob 白名单，仅目录搜索生效。例：["**/*.ts","**/*.md"]。',
            },
          },
          required: ['path', 'pattern'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:read'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string);
        const files = await local.open([{ effect: 'read', path }]);
        const info = await files.stat(path);
        const pattern = args.pattern as string;
        const ignoreCase = (args.ignoreCase as boolean) ?? true;
        const maxResults = Math.min((args.maxResults as number) || 50, 200);
        const startLine = Math.max(1, Math.floor((args.startLine as number) || 1));
        const maxSearchBytes = Math.min(
          Math.max(1024, Math.floor((args.maxSearchBytes as number) || config.maxSearchBytes)),
          config.maxSearchBytes,
        );
        // 纯文本按转义后的字面量走同一条路：匹配都在时限里跑
        const search: Search = {
          regex: new RegExp(
            ((args.isRegex as boolean) ?? false) ? pattern : escapeRegExp(pattern),
            ignoreCase ? 'i' : '',
          ),
          lineBytes: maxSearchBytes,
          timeLeft: MATCH_TIME_MS,
        };
        const excludeProvided = args.exclude !== undefined;
        const excludePatterns = ((args.exclude ?? DEFAULT_EXCLUDE_PATTERNS) as readonly string[]).map(compileGlob);
        const includePatterns = ((args.include ?? []) as string[]).map(compileGlob);

        // 目录：边走边逐个搜索，预算（maxResults / maxSearchBytes）跨文件累加，用完就停，后面的目录不再列。
        //
        // 续搜协议（定死）：截断时返回 nextStartFile（相对本目录的文件路径）+ nextStartLine，
        // 下一次调用传同一个 path 加这两个值，就从断点原地接着走、接着扫，断点之前的目录不再列，不遗漏；
        // 断点之后经链接指到断点之前走过的目录的，那批文件再扫一遍（见 walkFiles）。
        // 断点必落在停下的那个文件里（预算一旦耗尽，searchTextStream 即报 truncated 并带回
        // nextStartLine，循环当场停）：maxResults 耗尽=同文件最后一条命中行 +1；
        // maxSearchBytes 耗尽=同文件最后扫描行 +1。
        if (info.isDirectory) {
          const startFile = ((args.startFile as string | undefined) ?? '').trim();
          const allMatches: Array<{ path: string; line: number; content: string }> = [];
          let totalScannedBytes = 0;
          let totalScannedLines = 0;
          let scannedFiles = 0;
          /** 读不出来而被跳过的文件数（权限、枚举后被删…）：不计入命中也不该无声无息 */
          let skippedFiles = 0;
          let next: { file: string; line: number; slow?: true } | undefined;
          /** 只搜了开头的超长行：它总是停下的那一行，一次至多一行 */
          let cut: { file: string; line: number } | undefined;
          // 续搜时交出的第一个文件就该是断点：不是的（断点不在了、被排除了）报错，不从别处接着扫
          let resumed = !startFile;

          // 以真实目录为根：列出来的各项是真实路径，相对路径要按同一种写法算。遍历序由 walkFiles 定（深度优先、字典序、
          // 稳定），故「跳过 startFile 之前的文件」可复现
          for await (const file of walkFiles(
            files,
            info.path,
            excludePatterns,
            includePatterns,
            callCtx.signal,
            startFile ? startFile.split('/') : [],
          )) {
            callCtx.signal?.throwIfAborted();
            const rel = relPathFromRoot(info.path, file);
            if (!resumed && rel !== startFile) break;
            // 只有续搜的首个文件从 startLine 起；其余文件整篇扫
            const fileStartLine = resumed ? 1 : startLine;
            resumed = true;
            // 走到下一个文件必然是上个文件没耗尽预算（耗尽即 truncated 并 break），故跨文件时两者恒 > 0；
            // 首个文件的余量就是入参本身（maxResults 未钳下界，非法负数会让首文件扫一行即截断，与文件模式一致）
            const remainingResults = maxResults - allMatches.length;
            const remainingBytes = maxSearchBytes - totalScannedBytes;
            scannedFiles++;
            const r = await searchTextStream(
              files,
              file,
              search,
              fileStartLine,
              remainingResults,
              remainingBytes,
              callCtx.signal,
            ).catch(() => {
              // 停下的以中止原因失败，不算读不出的文件
              callCtx.signal?.throwIfAborted();
              return null;
            });
            if (!r) {
              // 读不出的文件计数、写进 advice：它一行没扫，不提示的话返回体照常给 matchCount、truncated 为
              // false，模型会拿这个「非截断」的信号断言「不存在」。
              skippedFiles++;
              continue;
            }
            for (const m of r.matches) allMatches.push({ path: file, ...m });
            totalScannedBytes += r.scannedBytes;
            totalScannedLines += r.scannedLines;
            if (!r.truncated) continue;
            // 文件中途停下：断点落在同一文件。预算恰好在该文件最后一行用完时 nextStartLine
            // 会越过文件末尾，下次从这里续搜只多开一次空文件，不会重复也不会遗漏。
            next = { file: rel, line: r.nextStartLine, ...(r.slow && { slow: true }) };
            if (r.cutLine !== undefined) cut = { file: rel, line: r.cutLine };
            break;
          }
          if (!resumed) {
            return JSON.stringify({
              error:
                `startFile 在该目录下未找到：${startFile}。它须是相对 path 的文件路径（取上次返回的 nextStartFile）；` +
                '续搜须把 exclude / include 原样重传——文件集一变，断点文件可能已被排除在外。',
            });
          }

          const resume =
            next &&
            `继续请传 path=${path}, startFile=${next.file}, startLine=${next.line}，` +
              '并把本次的 pattern / isRegex / ignoreCase / exclude / include 原样重传' +
              '（任一不同则断点失效：文件集或匹配规则一变，断点指向的位置就不再是同一个）';
          const budgetAdvice = !next
            ? undefined
            : next.slow
              ? `${slowAdvice(`停在 ${next.file} 的第 ${next.line} 行`)}同一个正则要接着搜，${resume}。` +
                '**不要根据本次结果断言"找不到"。**'
              : '搜索因预算（maxResults 或 maxSearchBytes）耗尽而中断。请采取以下任一行动再查：' +
                `(1) ${resume}；` +
                '(2) 用更精确的 path 缩小扫描范围；' +
                '(3) 传 exclude 缩小文件集（传了就替换默认集，默认集含 node_modules/dist/.git/build/coverage 等，要留着须一并列上）；' +
                '(4) 用 include 限定文件类型（如 ["**/*.ts","**/*.md"]）；' +
                '(5) 提高 maxResults / maxSearchBytes。' +
                '**不要根据本次结果断言"找不到"——它可能只是被预算截断了。**';
          const cutNote = cut && cutAdvice(`${cut.file} 的第 ${cut.line} 行`, maxSearchBytes);
          const skipAdvice =
            skippedFiles > 0
              ? `有 ${skippedFiles} 个文件未能读取（权限或读取错误）被跳过，其内容未参与匹配。` +
                '**不要根据本次结果断言"找不到"。**'
              : undefined;
          const advice = [budgetAdvice, cutNote, skipAdvice].filter(Boolean).join(' ') || undefined;

          return JSON.stringify({
            path: info.path,
            pattern,
            isDirectory: true,
            scannedFiles,
            ...(skippedFiles > 0 ? { skippedFiles } : {}),
            ...(startFile ? { startFile, startLine } : {}),
            matches: allMatches,
            matchCount: allMatches.length,
            scannedBytes: totalScannedBytes,
            scannedLines: totalScannedLines,
            truncated: next !== undefined,
            excludeApplied: excludeProvided ? '(user)' : '(default)',
            ...(next ? { nextStartFile: next.file, nextStartLine: next.line } : {}),
            ...(cut && { cutFile: cut.file, cutLine: cut.line }),
            ...(advice ? { advice } : {}),
          });
        }

        const result = await searchTextStream(
          files,
          path,
          search,
          startLine,
          maxResults,
          maxSearchBytes,
          callCtx.signal,
        );
        const advice = result.truncated
          ? (result.slow
              ? `${slowAdvice(`停在第 ${result.nextStartLine} 行`)}同一个正则要接着搜，用 nextStartLine 继续。`
              : '文件搜索因预算耗尽而中断。可提高 maxSearchBytes / maxResults，或用 nextStartLine 继续。') +
            (result.cutLine !== undefined ? cutAdvice(`第 ${result.cutLine} 行`, maxSearchBytes) : '') +
            '**不要据此断言"没有更多匹配"。**'
          : undefined;
        return JSON.stringify({
          path: info.path,
          pattern,
          fileSize: info.size,
          startLine,
          maxSearchBytes,
          matches: result.matches,
          matchCount: result.matches.length,
          scannedBytes: result.scannedBytes,
          scannedLines: result.scannedLines,
          truncated: result.truncated,
          ...(result.truncated && { nextStartLine: result.nextStartLine }),
          ...(result.cutLine !== undefined && { cutLine: result.cutLine }),
          ...(advice ? { advice } : {}),
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });

  // ==================== file_tree ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_tree',
        description:
          '递归显示本机目录树。配合 pattern 参数可筛选目录名和文件名（支持 glob: *.ts, *scheduler* 等）。' +
          '默认排除 node_modules / dist / build / .git / coverage 等噪声目录；传 `exclude` 覆盖默认，或传 `exclude: []` 关闭全部默认（如需查看 node_modules 时）。' +
          '注意：pattern 匹配的是文件/目录名，而非文件内容。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `根目录：${PATH_HINT}；不传则以当前目录为根` },
            maxDepth: { type: 'number', description: '最大递归深度（默认 3，最多 10）' },
            showHidden: { type: 'boolean', description: '是否显示隐藏文件（默认 false）' },
            pattern: {
              type: 'string',
              description: '文件与目录名过滤模式（简单 glob: *.ts, *scheduler* 等）。匹配的是文件/目录名，非文件内容。',
            },
            exclude: {
              type: 'array',
              items: { type: 'string' },
              description:
                '路径级 glob 排除模式（支持 ** / * / ?）。例：["**/node_modules/**"]。' +
                '不传 → 使用默认排除集；传 [] → 关闭默认。',
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['local:read'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.path as string | undefined);
        const files = await local.open([{ effect: 'read', path }]);
        // 以真实目录为根：列出来的各项是真实路径，相对路径要按同一种写法算
        const root = (await files.stat(path)).path;
        const maxDepth = Math.min((args.maxDepth as number) || 3, 10);
        const showHidden = (args.showHidden as boolean) ?? false;
        const pattern = args.pattern as string | undefined;
        const excludePatterns = ((args.exclude ?? DEFAULT_EXCLUDE_PATTERNS) as readonly string[]).map(compileGlob);
        const lines: string[] = [basename(root) || root];
        let totalFiles = 0;
        let totalDirs = 0;
        let excluded = 0;
        let truncated = false;
        const walked = new Set<string>();

        // 每列一个目录之前看 signal，停下即抛中止原因（同 file_search 的目录遍历）。同一个目录按真实路径只列一次：指回上层的
        // 链接列出来，不往下展开，不然结果随链接数成指数涨
        async function walk(dir: string, prefix: string, depth: number): Promise<void> {
          if (depth > maxDepth) return;
          callCtx.signal?.throwIfAborted();
          const real = (await files.stat(dir).catch(() => null))?.path;
          if (real === undefined || walked.has(real)) return;
          walked.add(real);
          const listed = await files.list(dir).catch(() => null);
          if (!listed) return;
          // 视图交回的已是先目录后文件、各按名字排
          const entries = listed
            .filter(entry => showHidden || !entry.name.startsWith('.'))
            .filter(entry => {
              const rel = relPathFromRoot(root, entry.path);
              if (entry.isDirectory) {
                if (matchAnyGlob(rel, excludePatterns)) {
                  excluded++;
                  return false;
                }
                return true;
              }
              if (matchAnyGlob(rel, excludePatterns)) return false;
              return !pattern || matchGlob(entry.name, pattern);
            });

          for (let i = 0; i < entries.length; i++) {
            if (totalDirs + totalFiles === TREE_ENTRIES) {
              truncated = true;
              return;
            }
            const entry = entries[i];
            const isLast = i === entries.length - 1;
            const connector = isLast ? '└── ' : '├── ';
            const childPrefix = prefix + (isLast ? '    ' : '│   ');
            if (entry.isDirectory) {
              totalDirs++;
              lines.push(`${prefix}${connector}${entry.name}/`);
              await walk(entry.path, childPrefix, depth + 1);
            } else {
              totalFiles++;
              lines.push(`${prefix}${connector}${entry.name}`);
            }
          }
        }

        await walk(root, '', 1);
        return JSON.stringify({
          path: root,
          tree: lines.join('\n'),
          summary: `${totalDirs} 个目录，${totalFiles} 个文件${excluded ? `（已排除 ${excluded} 个噪声目录）` : ''}`,
          excludedDirs: excluded,
          ...(truncated
            ? {
                truncated: true,
                advice:
                  `目录树超过 ${TREE_ENTRIES} 项，只列了前 ${TREE_ENTRIES} 项，后面的没有列出：` +
                  '用更深一层的 path、更小的 maxDepth，或用 pattern、exclude 缩小范围再看。',
              }
            : {}),
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });
}

/**
 * 单段文件名的 glob 匹配（`*` 任意串、`?` 单字符），大小写不敏感。
 *
 * **不走正则。** 把 glob 翻译成 `.*` / `.` 会引入灾难性回溯：`*?*?*?…*zz` 这类 pattern
 * 与文件名内容无关（`?` 匹配任意字符），几十字符即可让匹配耗时数十秒；而 V8 正则同步执行，
 * 事件循环被整段阻塞、任何超时都打不断，且 `file_tree` 对每个 entry 各调一次。
 *
 * 双指针通配匹配：遇 `*` 记回溯点继续，失配则退回上一个 `*` 让它多匹配一个字符。
 * 最坏 O(name × pattern)，无回溯爆炸，也不需要拍脑袋的长度阈值。
 */
export function matchGlob(name: string, pattern: string): boolean {
  const s = name.toLowerCase();
  const p = pattern.toLowerCase();
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < s.length) {
    // **`*` 必须最先判**：文件名里也可能含 `*`，此时 `p[pi] === s[si]` 会成立，
    // 通配符被当字面量消耗掉、回溯点不记，后续失配就无处可退。
    if (pi < p.length && p[pi] === '*') {
      starPi = pi++;
      starSi = si;
    } else if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      si++;
      pi++;
    } else if (starPi >= 0) {
      // 失配：退回最近的 `*`，让它多匹配一个字符
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

/**
 * 取文件（file_take）：把会话里收到的文件取进本机，目标已存在时不覆盖。按一次写判（判写进去的位置，读的那一头不算）；文件先过
 * 附件判据，本会话树的与调用所在会话历史里记下的照取，别的会话的在范围内或这一轮
 * 是 owner 才取、按普通门槛，别的直接拒、不出卡
 */
export function registerFileTake(tools: BoundTools, deps: TakeDeps): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'file_take',
        description:
          '把会话里收到的文件取进本机，自动建上级目录；目标已存在则拒绝（不覆盖）。ref 写会话里的文件引用（工具结果或历史里的 ref），' +
          `path 写放到哪（含文件名，一般用原文件名）：${PATH_HINT}。别的会话收到的文件要在这个会话能读到的范围内才能取（owner 不限）。`,
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '会话里收到的文件的引用' },
            path: { type: 'string', description: `放到哪（含文件名）：${PATH_HINT}` },
          },
          required: ['ref', 'path'],
          additionalProperties: false,
        },
      },
    },
    policy: LOCAL_POLICY,
    touches: ['session:read', 'local:write'],
    handler: async (args, callCtx) => {
      try {
        // 先过附件判据：只认会话附件目录里的。别的会话的在范围内或这一轮是 owner 才取，取时按普通门槛（不算在范围内），
        // 别的直接拒、不出卡
        const uri = attachmentRef((args.ref as string).trim().replace(/^ref:/, ''));
        if (!uri) return JSON.stringify({ error: TAKE_OUT_OF_SCOPE });
        const sources = await attachmentScopeOf(callCtx, deps.received)(uri);
        if (!sources) return JSON.stringify({ error: TAKE_OUT_OF_SCOPE });
        for (const verdict of sources) {
          if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
          if (!verdict.inRange && !deps.isOwner(callCtx.people)) return JSON.stringify({ error: TAKE_NOT_IN_RANGE });
        }
        const { size } = await deps.storage.stat(uri);
        if (size > deps.maxWriteSize) {
          return JSON.stringify({ error: `文件过大（${size} 字节），超过限制 ${deps.maxWriteSize} 字节` });
        }
        // 按一次写判（判写进去的位置，读的那一头不算）；别的会话的文件与它交在同一张卡上
        const local = await localCall(deps, {
          ...callCtx,
          approveFor: judgments =>
            callCtx.approveFor([...sources.map(() => ({ ok: true as const, inRange: false })), ...judgments]),
        });
        const path = local.credential.at(args.path as string);
        const files = await local.open([{ effect: 'write', path }]);
        const data = await deps.storage.readFile(uri);
        return await withFileLock([path], async () => {
          const written = await files.writeFile(path, data, { exclusive: true });
          return JSON.stringify({ ok: true, path: written, size: data.length });
        });
      } catch (err) {
        return jsonError(err);
      }
    },
  });
}
