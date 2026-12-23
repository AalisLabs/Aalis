import { beforeEach, expect, it, vi } from 'vitest';
import type { SpawnHandle } from '../../packages/api-process/src/index.js';
import { emptied } from '../../packages/plugin-sandbox-os/src/gate.js';

// 等沙箱停干净：看它的 1 号进程在这台机器上的状态。/proc 换成给的内容，各系统都跑

const seen = vi.hoisted(() => ({ states: [] as string[] }));
vi.mock('node:fs/promises', async original => ({
  ...(await original<typeof import('node:fs/promises')>()),
  readFile: async (path: string) => {
    expect(path).toBe('/proc/42/status');
    const state = seen.states.length > 1 ? seen.states.shift() : seen.states[0];
    if (!state) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return `Name:\tbwrap\nState:\t${state}\n`;
  },
}));

const box = { init: 42 } as SpawnHandle & { init: number };
beforeEach(() => {
  vi.useFakeTimers();
  return () => void vi.useRealTimers();
});

it.each([
  ['没了', ''],
  ['成了没人收的僵尸（Aalis 自己是容器的 1 号进程时）', 'Z (zombie)'],
  ['正在消失', 'X (dead)'],
])('等到它%s为止', async (_, last) => {
  seen.states = ['S (sleeping)', 'R (running)', last];
  const from = Date.now();
  const done = emptied(box);
  await vi.runAllTimersAsync();
  await done;
  expect(Date.now() - from).toBe(20);
});

it('停不下来的至多等 3 秒', async () => {
  seen.states = ['D (disk sleep)'];
  const from = Date.now();
  const done = emptied(box);
  await vi.runAllTimersAsync();
  await done;
  expect(Date.now() - from).toBe(3000);
});
