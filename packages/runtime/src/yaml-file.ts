import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  type FSWatcher,
  watch as fsWatch,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import { ConfigSaveRefusedError, describeNonMapping, type Logger } from '@aalis/core';
import { isTextError, resolveText, TextError, type TextRef, toSource, withText } from '@aalis/schema-i18n';
import { isPair, isScalar, isSeq, LineCounter, parseDocument, type Scalar, visit } from 'yaml';
import { t } from './texts.js';

// ============================================================
// yaml-file —— 数据目录里的 YAML 文档文件：同步装载、写前比对、原子写、按目录监听
//
// 主配置 aalis.config.yaml 与密钥文件 secrets.yaml 共用。两者都可能含密钥：报错与日志只写位置，不写内容。
// ============================================================

interface YamlFileOptions<T> {
  /** 对文件的称呼（本包字典的「配置文件」「密钥文件」）：拒写说明按读者语言显示，日志取原文，启动时的报错取英文 */
  label: TextRef;
  logger: Logger;
  /** 文件不存在时的初始值 */
  missing(): T;
  /**
   * 原子写的权限位。给定时临时文件一律以它创建，不沿用原文件的权限（密钥文件用 0o600）；
   * 不给时沿用原文件的权限位，没有原文件时用 0o600
   */
  mode?: number;
  /**
   * 运行中改成空文件（或只剩注释）时按 {@link missing} 的值投递。缺省拒收：主配置变空多是写入出错，
   * 放行会让全部插件按默认值重载；密钥文件清空是合法状态
   */
  emptyAsMissing?: boolean;
}

interface YamlFile<T> {
  /** 装载时读到的内容 */
  initial: T;
  /**
   * 原子写回 `render` 生成的文本，它收到盘上现在的那一份文本（没有文件时为 null）。写前比对盘上内容：有尚未生效的外部修改时
   * 拒写，抛 {@link ConfigSaveRefusedError}（只带路径）。沿用原文件权限位的文件，生成的文本与盘上相同时不重写
   */
  save(render: (previous: string | null) => string): void;
  /** 此刻 {@link save} 会拒写时抛出同样的错误，不写任何东西：与 save 走同一道写前比对 */
  assertSavable(): void;
  /**
   * 监听文件所在目录（按文件名过滤）+ 300ms 去抖，按与上次读入或写出的内容比对去重（自写回不触发）；
   * 拒写之后的下一次变更不去重；武装后立即核对一次。返回退订
   */
  watch(onChange: (next: T) => void): () => void;
}

/**
 * yaml 解析错误的可公开描述：只给错误码与行列。yaml 的报错 message 可能带原文（例如
 * `Unexpected ${token.source} in …`、block scalar 头部的多余字符），配置与密钥文件的原文可能就是密钥，
 * 随日志进 latest.log 与 WebUI 日志页就是泄漏。读入时拒收的写法（见 {@link parseYamlText}）自带说法与行列，原样交出。
 */
function describeYamlError(err: unknown): string | TextRef {
  if (isTextError(err)) return err.text;
  const e = err as { code?: unknown; linePos?: ReadonlyArray<{ line: number; col: number }> } | null;
  const code = typeof e?.code === 'string' ? e.code : t('yamlSyntax');
  const at = e?.linePos?.[0];
  return at ? t('yamlPosition', { code, line: at.line, col: at.col }) : code;
}

/** 启动时的报错由宿主打到终端，这时插件还没加载、没有读者语言：文字对象一律取英文 */
function english(text: string | TextRef): string {
  return typeof text === 'string' ? text : resolveText(text, ['en']);
}

/**
 * 解析 YAML 文本：错误抛出，警告记一行错误码与行列。不用 yaml 的 parse()：它把警告连同原文经 process.emitWarning 打到
 * stderr。toJS() 遇到以集合作键时同样会这样打（不进 doc.warnings），logLevel 设为 error 关掉。
 *
 * 认不出的标签（没加引号、以 `!` 开头的值就是）yaml 只给警告：丢掉标签照读，后面没写值的读成空串。照收的话之后整份落盘
 * 就把原文写没了，同文档收不下的别的标签一样当写坏抛出。
 *
 * 写成整数、超出能精确表示范围的数同样当写坏抛出（说法里点名键路径与行列，不带值）：照双精度数读会被舍入成最接近的那个，
 * 之后整份落盘就把舍入后的数写回文件。整数交给 yaml 按它自己的规则读成 BigInt（各版本的进制、下划线分组这些写法都由它认），
 * 转成双精度数再转回来不相等的就是舍入了；相等的换回双精度数交出，写成 -0 的读成 0。大到转成 Infinity 的照旧交出
 * Infinity，由文档的纯数据检查拒收并点名位置。写成浮点的数（带小数点、指数）yaml 不读成 BigInt，不查
 *
 * 同一个映射里读成对象后同名的两个标量键（`1` 与 `"1"`、`true` 与 `"true"`、`~` 与 `""`）与重复键一样当写坏抛出：
 * yaml 的重复键检查按键的值比，这几组算不同的键，读成对象时后一个盖掉前一个，之后整份落盘就把前一个从文件里写没了。
 * 检查换成按属性名比（{@link propertyName}），值相同的键属性名也相同，原来拦的照旧拦
 */
function parseYamlText(text: string, label: string, logger: Logger): unknown {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, {
    logLevel: 'error',
    lineCounter,
    intAsBigInt: true,
    uniqueKeys: (a, b) => isScalar(a) && isScalar(b) && propertyName(a) === propertyName(b),
  });
  if (doc.errors.length > 0) throw doc.errors[0];
  for (const warning of doc.warnings) {
    if (warning.code === 'TAG_RESOLVE_FAILED') throw warning;
    logger.warn(`${label}有可疑写法：${toSource(describeYamlError(warning))}`);
  }
  visit(doc, {
    Scalar(_key, node, ancestors) {
      const exact = node.value;
      if (typeof exact !== 'bigint') return;
      const read = Number(exact);
      node.value = read;
      if (!Number.isFinite(read) || BigInt(read) === exact) return;
      const { line, col } = lineCounter.linePos(node.range![0]);
      throw new TextError(
        t('yamlPosition', { code: t('yamlInexactInteger', { path: keyPath(ancestors, node) }), line, col }),
      );
    },
  });
  return doc.toJS();
}

/** 标量键读成对象后的属性名，与 yaml 的 toJS() 同一规则：null 是空串，别的取字符串形式 */
const propertyName = (key: Scalar): string => (key.value === null ? '' : String(key.value));

/**
 * 写出一个值之前过的一道，与 {@link parseYamlText} 的整数规则成对：超出安全整数范围的整数换成 BigInt，yaml 逐位写全。
 * 照数写的话是最短的十进制写法（12345678901234567168 写成 12345678901234567000），读入时与它的值不相等、被当成舍入拒收
 */
export const exactInteger = (value: unknown): unknown =>
  typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) ? BigInt(value) : value;

/**
 * 节点在文档里的键路径，写法同配置的拷贝报错：键用点接，下标写成 [i]。节点是映射的键时点名它所在的映射，不带键本身
 */
function keyPath(ancestors: readonly unknown[], node: unknown): string {
  let path = '';
  ancestors.forEach((parent, i) => {
    const child = ancestors[i + 1] ?? node;
    if (isSeq(parent)) path += `[${parent.items.indexOf(child)}]`;
    else if (isPair(parent) && child === parent.value)
      path += `${path ? '.' : ''}${String(isScalar(parent.key) ? parent.key.value : parent.key)}`;
  });
  return path;
}

/**
 * 打开数据目录里的一个 YAML 文档文件。`givenPath` 是符号链接时打开那一刻取一次它指向的真实路径，此后读、写前比对、原子写、
 * 监听与给人看的路径都用它：保存之后链接还在、指向的那份是新内容，别处改了那份热重载收得到。运行中把文件换成链接或改了
 * 链接的指向不跟踪；文件不存在或链接断着时照给的路径
 */
export function openYamlFile<T extends object>(givenPath: string, opts: YamlFileOptions<T>): YamlFile<T> {
  const { label, logger } = opts;
  const absPath = existsSync(givenPath) ? realpathSync(givenPath) : givenPath;
  const fileDir = dirname(absPath);
  let raw: string | null = null;
  // 拒写之后调用方手里的文档（常连同运行态）已领先于文件：下一次文件变更不论内容是否等于 raw 都要投递，
  // 让宿主按文件重新核对。否则把文件原样改回的「修好」会被当成空变更跳过，文档与运行态从此偏离文件，
  // 下一次成功保存还会把被拒的改动写进去。
  let reconcilePending = false;
  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function load(): T {
    if (!existsSync(absPath)) return opts.missing();
    raw = readFileSync(absPath, 'utf-8');
    let parsed: unknown;
    try {
      parsed = parseYamlText(raw, label.source, logger) ?? {};
    } catch (err) {
      // 启动时语法错误与拒收的大整数照样响亮拒启，消息里只有错误码或说法与行列，不带原文（崩溃日志同为暴露面）
      throw new Error(`Could not parse the ${english(label)} ${absPath}: ${english(describeYamlError(err))}`);
    }
    // 「解析成功但不是映射」同样上抛，不能放进下游摊开再写回磁盘。空文件视同空映射（?? {} 已兜）
    const kind = describeNonMapping(parsed);
    if (kind) throw new Error(`The ${english(label)} ${absPath} is not a mapping (got ${kind})`);
    return parsed as T;
  }

  const initial = load();

  /**
   * 写前比对磁盘实况，返回盘上的文本（没有文件时为 null）：盘上内容必须仍是本进程最后读入或写出的那份。不是，就有尚未生效的
   * 外部修改（去抖窗口内、监听未武装、解析失败被搁置、另一个进程写过），整份覆写会把它静默丢弃，所以拒写。
   * 文件不存在时没有可保护的内容，照写。
   */
  function checkSavable(): string | null {
    let onDisk: string | null = null;
    try {
      onDisk = readFileSync(absPath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (onDisk !== null && onDisk !== raw) {
      reconcilePending = true;
      const reason = t('saveRefused', { file: label, path: absPath });
      throw withText(new ConfigSaveRefusedError(reason.source), reason);
    }
    return onDisk;
  }

  return {
    initial,

    assertSavable() {
      checkSavable();
    },

    save(render) {
      const onDisk = checkSavable();
      const text = render(onDisk);
      // 文本与盘上相同：不重写，盘上已是内存里的内容，也不必再按文件核对。固定权限位的文件照写：重写顺带把权限位收回来
      if (text === onDisk && opts.mode === undefined) {
        reconcilePending = false;
        return;
      }
      // 原子写：先写临时文件再 rename（同目录同分区，rename 原子覆盖）。直接 writeFileSync 是 O_CREAT|O_TRUNC，
      // 写中断（磁盘写满、进程被杀）时盘上留下 0 字节或半截 YAML，空文件还会被当成空文档放行。
      // absPath 是链接指向的真实路径：临时文件建在那份旁边，rename 换掉的是那份而不是链接，链接指向别的磁盘时也不跨分区。
      // watch() 守的是那份所在的目录，rename 换 inode 不会打断监听。
      const tmp = `${absPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      // 临时文件建出来就是收紧的权限：按默认 umask 建出再 chmod，其间或进程在 rename 前被杀时，目录里就有一份
      // 权限更宽的副本；rename 让目标继承 tmp 的权限
      let mode = opts.mode ?? 0o600;
      if (opts.mode === undefined) {
        try {
          mode = statSync(absPath).mode & 0o777;
        } catch {
          /* 原文件不存在或取不到权限：按 0o600 建 */
        }
      }
      try {
        writeFileSync(tmp, text, { encoding: 'utf-8', mode });
        // 建文件时的 mode 还会被 umask 收窄；对齐回目标权限位（不会宽于 mode 本身）
        try {
          chmodSync(tmp, mode);
        } catch {
          /* 对不齐就保持建出时更窄的权限，不拖累写入本身 */
        }
        renameSync(tmp, absPath);
      } catch (err) {
        // 临时文件是整份内容（可能含密钥），不能留在目录里
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* 删不掉也要把原始错误传出去 */
        }
        throw err;
      }
      raw = text;
      reconcilePending = false;
    },

    watch(onChange) {
      // 守目录而非文件：文件可能尚未落盘，建出来时也要能接上
      if (!existsSync(fileDir)) return () => {};
      const fileName = basename(absPath);
      try {
        const schedule = () => {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            // 读盘失败与解析失败分开：编辑器先删后建式保存的瞬时 ENOENT 不能报成「YAML 写错了」。
            // 读不到安静返回（下一个事件会来），解析失败才出声
            let current: string;
            try {
              current = readFileSync(absPath, 'utf-8');
            } catch {
              return;
            }
            // raw 在装载、save、本回调三处维护：一并挡掉自写回、目录里无关文件的杂音、touch 与改完又改回来的空变更。
            // 拒写之后的这一次除外（见 reconcilePending）
            if (current === raw && !reconcilePending) return;
            let parsed: unknown;
            try {
              parsed = parseYamlText(current, label.source, logger);
            } catch (err) {
              // raw 只在解析成功后推进：同一份坏内容每次保存都重新告警，直到改对为止
              logger.warn(
                `${label.source}解析失败，本次变更已忽略，仍在使用上一份内容：${toSource(describeYamlError(err))}`,
              );
              return;
            }
            // 空文件、裸标量、数组：一道闸拒收，放行会让下游按空内容重载或写回垃圾
            if (parsed === null && opts.emptyAsMissing) parsed = opts.missing();
            const kind = describeNonMapping(parsed);
            if (kind) {
              logger.warn(`${label.source}不是一个映射（得到 ${kind}），本次变更已忽略`);
              return;
            }
            // 处理器里的保存要看到这次的内容已读入，先推进；处理器拒收（抛错）时退回，与解析失败一样搁置：
            // 之后的保存照样拒写，不把这份手改盖掉
            const before = { raw, reconcilePending };
            raw = current;
            reconcilePending = false;
            try {
              onChange(parsed as T);
            } catch (err) {
              ({ raw, reconcilePending } = before);
              logger.warn(
                `${label.source}变更处理器抛错，本次变更已忽略，仍在使用上一份内容：${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }, 300);
        };
        // 必须监听目录，不能监听文件本身：fs.watch 绑的是那一刻的 inode，编辑器保存与本模块的 save
        // 都是「写临时文件 → rename」，换了 inode 之后绑在旧 inode 上的 watcher 永不触发，也没有任何报错。
        // 监听的是链接指向的那份所在的目录：别处改了那份，链接所在的目录里没有事件
        watcher = fsWatch(fileDir, (_event, filename) => {
          // filename 平台不保证非空；为空时不过滤，交给内容比对兜底
          if (filename && basename(filename.toString()) !== fileName) return;
          schedule();
        });
        // 不接 error 会成为未捕获异常、带倒进程（Windows 上被监听的目录被删或不可访问时会报 EPERM）
        watcher.on('error', err => {
          logger.warn(
            `${label.source}监听出错，已停止监听（${err instanceof Error ? err.message : String(err)}）：手动修改后需重启才生效，重启前的进程保存会被拒绝`,
          );
          watcher?.close();
          watcher = null;
        });
        // 武装即核对一次：武装前（启动期）的外部修改不会再有事件，不补就既不生效、又让 save 一直拒写
        schedule();
      } catch (err) {
        logger.warn(
          `无法监听${label.source}变更（${err instanceof Error ? err.message : String(err)}）：手动修改后需重启才生效，重启前的进程保存会被拒绝`,
        );
      }
      return () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        watcher?.close();
        watcher = null;
      };
    },
  };
}
