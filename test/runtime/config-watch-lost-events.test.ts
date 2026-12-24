import { mkdirSync, mkdtempSync, renameSync, rmSync, stat, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { settle, waitFor } from '../helpers/fs-watch.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 系统的文件事件会漏：macOS 上同一进程别处挂上、撤掉监听的前后几十毫秒里的变化收不到，网络盘与容器挂载的目录里可能一个都没有。
// 这里让它一个都不来
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, watch: () => ({ on() {}, close() {} }), stat: vi.fn(fs.stat) };
});

it.each([
  { how: '文件原先就在', exists: true },
  { how: '文件与它所在的目录后来才建', exists: false },
])('系统的文件事件一个都没来，手改的配置文件照样生效：$how', async ({ exists }) => {
  const root = mkdtempSync(join(tmpdir(), 'aalis-cfg-events-'));
  const dir = join(root, 'data');
  const path = join(dir, 'aalis.config.yaml');
  if (exists) {
    mkdirSync(dir);
    writeFileSync(path, 'logLevel: info\nplugins: {}\n');
  }
  const { provider } = createFsYamlConfigProvider(path, silentLogger());
  const seen: unknown[] = [];
  const stop = provider.watch?.(next => void seen.push(next.logLevel));
  try {
    await settle();
    if (!exists) mkdirSync(dir);
    writeFileSync(path, 'logLevel: debug\nplugins: {}\n');
    expect(await waitFor(() => seen.length > 0, 1500)).toBe(true);
    expect(seen).toEqual(['debug']);
  } finally {
    stop?.();
    rmSync(root, { recursive: true, force: true });
  }
});

/** 每看完一次、交回结果之前与之后各做一件事，按第几次看排 */
async function lookingAt(
  steps: { before?: Record<number, () => void>; after?: Record<number, () => void> },
  run: () => Promise<void>,
): Promise<void> {
  const { stat: real } = await vi.importActual<typeof import('node:fs')>('node:fs');
  const looks = vi.mocked(stat);
  let n = 0;
  looks.mockImplementation(((at: string, options: { bigint: true }, done: (...found: unknown[]) => void) =>
    real(at, options, (...found) => {
      n++;
      steps.before?.[n]?.();
      done(...found);
      steps.after?.[n]?.();
    })) as unknown as typeof stat);
  try {
    await run();
  } finally {
    looks.mockImplementation(real);
  }
}

it('隔一次看还是那样的才读：写到一半、停得不久的那一份不读进来', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-cfg-half-'));
  const path = join(dir, 'aalis.config.yaml');
  const write = (level: string) => writeFileSync(path, `logLevel: ${level}\nplugins: {}\n`);
  write('info');
  const seen: unknown[] = [];
  let stop: (() => void) | undefined;
  // 第 1、2 次看认下原来的那份；第 3 次看到 warn、第 4 次还是它，读进来；debug 只在第 5 次看到
  await lookingAt({ after: { 2: () => write('warn'), 4: () => write('debug'), 5: () => write('error') } }, async () => {
    stop = createFsYamlConfigProvider(path, silentLogger()).provider.watch?.(next => void seen.push(next.logLevel));
    expect(await waitFor(() => seen.includes('error'), 5000)).toBe(true);
  });
  stop?.();
  rmSync(dir, { recursive: true, force: true });
  expect(seen).toEqual(['warn', 'error']);
});

it('看到变了、去读时恰好读不到，之后回来的还是那一份：下一次照样读', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aalis-cfg-gap-'));
  const dir = join(root, 'data');
  const path = join(dir, 'aalis.config.yaml');
  mkdirSync(dir);
  writeFileSync(path, 'logLevel: info\nplugins: {}\n');
  const seen: unknown[] = [];
  let stop: (() => void) | undefined;
  await lookingAt(
    {
      before: { 4: () => renameSync(dir, `${dir}-away`) },
      after: {
        2: () => writeFileSync(path, 'logLevel: warn\nplugins: {}\n'),
        4: () => renameSync(`${dir}-away`, dir),
      },
    },
    async () => {
      stop = createFsYamlConfigProvider(path, silentLogger()).provider.watch?.(next => void seen.push(next.logLevel));
      expect(await waitFor(() => seen.length > 0, 5000)).toBe(true);
    },
  );
  stop?.();
  rmSync(root, { recursive: true, force: true });
  expect(seen).toEqual(['warn']);
});

it('看的那一次还没回来就退订：回来之后不投递', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-cfg-stopped-'));
  const path = join(dir, 'aalis.config.yaml');
  writeFileSync(path, 'logLevel: info\nplugins: {}\n');
  const { provider } = createFsYamlConfigProvider(path, silentLogger());
  writeFileSync(path, 'logLevel: warn\nplugins: {}\n');
  const seen: unknown[] = [];
  let stop: (() => void) | undefined;
  const returned = vi.fn();
  // 第 2 次看到的与第 1 次一样，照常这时就读；在它交回结果之前退订
  await lookingAt({ before: { 2: () => stop?.() }, after: { 2: returned } }, async () => {
    stop = provider.watch?.(next => void seen.push(next.logLevel));
    expect(await waitFor(() => returned.mock.calls.length > 0)).toBe(true);
  });
  rmSync(dir, { recursive: true, force: true });
  expect(seen).toEqual([]);
});

it('看的那一次一直不返回（文件链接到断开的网络盘）：不再看第二次，退出时认得出它还没返回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-cfg-stuck-'));
  const path = join(dir, 'aalis.config.yaml');
  writeFileSync(path, 'logLevel: info\nplugins: {}\n');
  const { stat: real } = await vi.importActual<typeof import('node:fs')>('node:fs');
  const looks = vi.mocked(stat);
  looks.mockClear();
  let listed: string[] = [];
  looks.mockImplementation(((at: string) => {
    real(at, () => {});
    listed = process.getActiveResourcesInfo();
  }) as unknown as typeof stat);
  const stop = createFsYamlConfigProvider(path, silentLogger()).provider.watch?.(() => {});
  try {
    await settle();
    expect(looks).toHaveBeenCalledTimes(1);
    // exitProcess 按这个名字认
    expect(listed).toContain('FSReqCallback');
  } finally {
    stop?.();
    looks.mockImplementation(real);
    rmSync(dir, { recursive: true, force: true });
  }
});
