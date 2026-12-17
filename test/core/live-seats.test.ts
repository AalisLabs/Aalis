import { describe, expect, it } from 'vitest';
import { liveSeats, type PluginStatusEntry } from '../../packages/core/src/index.js';

// ════════════════════════════════════════════════════════════
// @aalis/core — 服务登记里条目算数的登记方：宿主的根与在运行、在激活的插件实例。
// 启动告警、判缺与卸载前算谁会断服务都按它认提供者。
// ════════════════════════════════════════════════════════════

const STATES: PluginStatusEntry['state'][] = [
  'pending',
  'activating',
  'active',
  'deactivating',
  'disabled',
  'disposed',
  'error',
];

describe('liveSeats', () => {
  it('宿主的根（空串）总在；插件只认在运行与在激活的，别的状态都不算', () => {
    const status = STATES.map(state => ({ instanceId: `p-${state}`, state }));
    expect([...liveSeats(status)].sort()).toEqual(['', 'p-activating', 'p-active']);
  });

  it('没有插件时只有宿主的根', () => {
    expect([...liveSeats([])]).toEqual(['']);
  });
});
