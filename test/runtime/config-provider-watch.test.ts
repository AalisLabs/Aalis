import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { NO_NOTES } from '../fixtures/app.js';
import { atomicWrite, quiet, settle, sleep, waitFor } from '../helpers/fs-watch.js';
import { silentLogger } from '../helpers/silent-logger.js';

const configLogger = silentLogger();

// ════════════════════════════════════════════════════════════
// FsYamlConfigProvider.watch —— 配置文件外部变更监听
//
// 回归焦点：**监听的必须是目录，不是文件**。fs.watch 绑定的是那一刻的 inode，
// 而编辑器保存普遍是「写临时文件 → rename 覆盖」；一旦发生原子替换，绑在旧
// inode 上的 watcher 就永久失聪——无异常、无日志，文件说一套、进程做一套。
// save() 现已同样是 tmp + rename（config-atomic-write.test.ts 钉住 inode 必变），自写回也会踩到。
// ════════════════════════════════════════════════════════════

describe('FsYamlConfigProvider.watch', () => {
  let dir: string;
  let path: string;
  let unwatch: (() => void) | null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aalis-cfg-watch-'));
    path = join(dir, 'aalis.config.yaml');
    unwatch = null;
  });

  afterEach(() => {
    unwatch?.();
    rmSync(dir, { recursive: true, force: true });
  });

  it('原子替换（编辑器保存）之后，后续变更仍然能被监听到', async () => {
    writeFileSync(path, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(path, configLogger);

    const seen: Array<Record<string, unknown>> = [];
    unwatch = provider.watch?.(cfg => seen.push(cfg as unknown as Record<string, unknown>)) ?? null;
    await settle();
    expect(unwatch).not.toBeNull();

    // ① 原地写：监听绑在哪里都收得到（基线）
    writeFileSync(path, 'logLevel: debug\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => seen.length >= 1)).toBe(true);
    expect(seen.at(-1)?.logLevel).toBe('debug');

    // ② 原子替换：inode 变了
    const inodeBefore = statSync(path).ino;
    atomicWrite(path, 'logLevel: warn\nplugins: {}\n');
    expect(statSync(path).ino).not.toBe(inodeBefore);
    expect(await waitFor(() => seen.length >= 2)).toBe(true);
    expect(seen.at(-1)?.logLevel).toBe('warn');

    // ③ 替换之后再改一次：监听绑在旧 inode 上的话，这一次就收不到
    writeFileSync(path, 'logLevel: error\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => seen.length >= 3)).toBe(true);
    expect(seen.at(-1)?.logLevel).toBe('error');

    // ④ 再来一次原子替换 + 原地写，确认不是侥幸活过一轮
    atomicWrite(path, 'logLevel: silent\nplugins: {}\n');
    expect(await waitFor(() => seen.length >= 4)).toBe(true);
    writeFileSync(path, 'logLevel: debug\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => seen.length >= 5)).toBe(true);
    expect(seen.at(-1)?.logLevel).toBe('debug');
  });

  it('save() 自写回不触发 onChange（不自激）', async () => {
    writeFileSync(path, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(path, configLogger);

    let hits = 0;
    unwatch = provider.watch?.(() => hits++) ?? null;
    await settle();

    expect(provider.save).toBeDefined();
    provider.save?.({ logLevel: 'debug', plugins: { p: { a: 1 } } }, NO_NOTES);
    await quiet();
    expect(hits).toBe(0);

    // 自写回之后，外部改动仍然要能触发（抑制不能是单向阀）
    writeFileSync(path, 'logLevel: debug\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => hits >= 1)).toBe(true);
    expect(hits).toBe(1);
  });

  it('内容未变的写入 / touch 不触发 onChange，且改回旧内容仍算真变更', async () => {
    const first = 'logLevel: info\nplugins: {}\n';
    const second = 'logLevel: debug\nplugins: {}\n';
    writeFileSync(path, first, 'utf-8');
    const { provider } = createFsYamlConfigProvider(path, configLogger);

    const seen: Array<Record<string, unknown>> = [];
    unwatch = provider.watch?.(cfg => seen.push(cfg as unknown as Record<string, unknown>)) ?? null;
    await settle();

    // 负向断言**必须**先经过一次真实变更。否则它们全落在「回调从未触发过」的初始态——
    // 那一刻 raw 恰好等于磁盘内容，即便回调内忘了刷新 raw，比对也照样成立，
    // 三条断言全部假通过（删掉 yaml-file.ts 回调里的 `raw = current` 也照样通过）。
    writeFileSync(path, second, 'utf-8');
    expect(await waitFor(() => seen.length >= 1)).toBe(true);
    expect(seen.at(-1)?.logLevel).toBe('debug');

    writeFileSync(path, second, 'utf-8'); // 写入完全相同的内容
    await quiet();
    expect(seen).toHaveLength(1);

    const now = new Date();
    utimesSync(path, now, now); // 纯 touch
    await quiet();
    expect(seen).toHaveLength(1);

    atomicWrite(path, second); // 原子替换但内容不变
    await quiet();
    expect(seen).toHaveLength(1);

    // 改回**先前**的内容：磁盘内容确实变了，必须投递。
    // raw 若停在装载时的旧值，这一次会被误判为「没变」而静默丢弃——
    // 插件继续跑着已经被改掉的配置，正是本次修复要消灭的失败形状。
    writeFileSync(path, first, 'utf-8');
    expect(await waitFor(() => seen.length >= 2)).toBe(true);
    expect(seen.at(-1)?.logLevel).toBe('info');
  });

  it('同目录下其它文件的变动不触发 onChange', async () => {
    writeFileSync(path, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(path, configLogger);

    let hits = 0;
    unwatch = provider.watch?.(() => hits++) ?? null;
    await settle();

    writeFileSync(join(dir, 'package.json'), '{"name":"x"}\n', 'utf-8');
    writeFileSync(join(dir, 'aalis.config.yaml.bak'), 'mark: NOPE\n', 'utf-8');
    writeFileSync(join(dir, '.aalis.config.yaml.swp'), 'mark: NOPE\n', 'utf-8');
    await quiet();
    expect(hits).toBe(0);

    // 正向对照：同一个 watcher 对真正的配置文件必须有反应
    writeFileSync(path, 'mark: REAL\nlogLevel: info\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => hits >= 1)).toBe(true);
  });

  it('配置文件初始不存在时也武装监听，文件建出来即接上', async () => {
    expect(existsSync(path)).toBe(false);
    const { provider, config } = createFsYamlConfigProvider(path, configLogger);
    expect(config).toEqual({});

    const seen: Array<Record<string, unknown>> = [];
    unwatch = provider.watch?.(cfg => seen.push(cfg as unknown as Record<string, unknown>)) ?? null;
    await settle();
    expect(unwatch).not.toBeNull();

    writeFileSync(path, 'mark: Late\nlogLevel: info\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => seen.length >= 1)).toBe(true);
    expect(seen[0]?.mark).toBe('Late');
  });

  it('unwatch 之后不再触发，且可重新武装', async () => {
    writeFileSync(path, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(path, configLogger);

    let hits = 0;
    const stop = provider.watch?.(() => hits++);
    expect(stop).toBeDefined();
    await settle();

    // 先证明它确实在响——否则「停掉后没触发」可能只是它从来没武装成功
    writeFileSync(path, 'mark: A\nlogLevel: info\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => hits >= 1)).toBe(true);

    stop?.();
    writeFileSync(path, 'mark: A2\nlogLevel: info\nplugins: {}\n', 'utf-8');
    await quiet();
    expect(hits).toBe(1);

    // 退订时已经排上的那一次核对也不投递：武装即核对，盘上这时与读入的不同
    provider.watch?.(() => hits++)?.();
    await quiet();
    expect(hits).toBe(1);

    // 退订之后能重新武装
    unwatch = provider.watch?.(() => hits++) ?? null;
    await settle();
    writeFileSync(path, 'mark: B\nlogLevel: info\nplugins: {}\n', 'utf-8');
    expect(await waitFor(() => hits >= 2)).toBe(true);
  });

  it('同级无关文件的持续写入不会饿死真实配置变更', async () => {
    // 文件名过滤不只是省一次读盘：没有它，目录里任何文件的写入都会重置 300ms 去抖，
    // 只要无关写入的间隔小于去抖窗口（pnpm 装包、编辑器落 swap 文件、日志轮转），
    // 真实的配置变更就永远等不到落地——而且照例是静默的。
    writeFileSync(path, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(path, configLogger);

    let hits = 0;
    unwatch = provider.watch?.(() => hits++) ?? null;
    await settle();

    let n = 0;
    const noise = setInterval(() => writeFileSync(join(dir, 'package.json'), `{"n":${n++}}\n`, 'utf-8'), 40);
    try {
      writeFileSync(path, 'logLevel: debug\nplugins: {}\n', 'utf-8');
      expect(await waitFor(() => hits >= 1, 2500)).toBe(true);
    } finally {
      clearInterval(noise);
    }
  });

  it('去抖：连续多次写入只回调一次，且拿到最后一次的内容', async () => {
    writeFileSync(path, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(path, configLogger);

    const seen: Array<Record<string, unknown>> = [];
    unwatch = provider.watch?.(cfg => seen.push(cfg as unknown as Record<string, unknown>)) ?? null;
    await settle();

    for (let i = 1; i <= 5; i++) {
      writeFileSync(path, `logLevel: info\nplugins:\n  p:\n    n: ${i}\n`, 'utf-8');
      await sleep(30);
    }
    expect(await waitFor(() => seen.length >= 1)).toBe(true);
    await quiet();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.plugins).toEqual({ p: { n: 5 } });
  });
});
