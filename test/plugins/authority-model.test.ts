import { describe, expect, it } from 'vitest';
import { thresholdRank } from '../../packages/api-authority/src/index.js';
import {
  DEFAULT_AUTHORITY,
  isGrantEntry,
  isGroupName,
  isThreshold,
  OWNER_RANK,
  resolveAccess,
} from '../../packages/plugin-authority/src/authority-model.js';

// ════════════════════════════════════════════════════════════
// authority-model 裁决引擎（纯函数）：门槛的写法与高低、deny>owner>封禁>等级>权限组
// 安全相关——deny>owner 不变量、封禁(负数)压过 0 级门槛与权限组必须钉死。
// ════════════════════════════════════════════════════════════

describe('门槛', () => {
  it('门槛是整数或只有 owner；别的写法（小数、数字字符串、无穷、别的字样）不算', () => {
    expect([3, 0, -1, 'owner'].map(isThreshold)).toEqual([true, true, true, true]);
    expect([1.5, '2', Number.POSITIVE_INFINITY, Number.NaN, 'nobody', null, undefined].map(isThreshold)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });
  it('只有 owner 排在任何等级之上，等级按数比', () => {
    expect(thresholdRank('owner')).toBe(Number.POSITIVE_INFINITY);
    expect(thresholdRank(7)).toBe(7);
    expect(thresholdRank(-2)).toBe(-2);
  });
});

describe('resolveAccess（deny > owner > 封禁 > 等级 > 权限组）：放行、拒（硬禁与封禁）或门槛不够', () => {
  const base = {
    level: DEFAULT_AUTHORITY,
    minLevel: DEFAULT_AUTHORITY,
    isOwner: false,
    capability: 'tool:weather',
    granted: [],
  };

  it('等级达标放行；不足是门槛不够（支持任意整数）', () => {
    expect(resolveAccess({ ...base, level: 5, minLevel: 5 })).toBe('allow');
    expect(resolveAccess({ ...base, level: 4, minLevel: 5 })).toBe('below');
  });
  it('owner(∞) 放行（等级无关，永不被有限门槛锁出）', () => {
    expect(resolveAccess({ ...base, isOwner: true, level: OWNER_RANK, minLevel: 999 })).toBe('allow');
  });
  it('全局硬禁 deniedCapabilities 压过 owner（deny>owner 不变量）', () => {
    expect(resolveAccess({ ...base, isOwner: true, level: OWNER_RANK, denied: ['tool:weather'] })).toBe('refuse');
    expect(resolveAccess({ ...base, isOwner: true, level: OWNER_RANK, denied: ['tool:*'] })).toBe('refuse');
  });
  it('封禁(负数) 压过 0 级门槛：连门槛 0 的操作也拒', () => {
    expect(resolveAccess({ ...base, level: -1, minLevel: DEFAULT_AUTHORITY })).toBe('refuse');
  });
  it('封禁(负数) 先拒：负数的门槛也不放行', () => {
    expect(resolveAccess({ ...base, level: -1, minLevel: -5 })).toBe('refuse');
  });

  it('权限组放行门槛之上的操作，条目可写通配', () => {
    const shell = { ...base, capability: 'tool:shell_exec', minLevel: 2 };
    expect(resolveAccess(shell)).toBe('below');
    expect(resolveAccess({ ...shell, granted: ['tool:shell_*'] })).toBe('allow');
    expect(resolveAccess({ ...shell, granted: ['command:shell_exec', 'tool:file_*'] })).toBe('below');
  });

  it('封禁压过权限组', () => {
    expect(resolveAccess({ ...base, level: -1, minLevel: 2, granted: ['tool:*'] })).toBe('refuse');
  });

  it('硬禁压过权限组', () => {
    expect(resolveAccess({ ...base, minLevel: 2, granted: ['tool:*'], denied: ['tool:weather'] })).toBe('refuse');
  });

  it('tool-group: 按工具的分组覆盖，对没有分组的指令不覆盖', () => {
    const granted = ['tool-group:search'];
    expect(resolveAccess({ ...base, minLevel: 1, granted, toolGroups: ['web', 'search'] })).toBe('allow');
    expect(resolveAccess({ ...base, minLevel: 1, granted, toolGroups: ['web'] })).toBe('below');
    expect(resolveAccess({ ...base, capability: 'command:search', minLevel: 1, granted })).toBe('below');
  });

  it('写法不对的条目不放行（否则会放行一切）', () => {
    for (const entry of ['*', 'tool-group:*']) {
      expect(resolveAccess({ ...base, minLevel: 2, granted: [entry], toolGroups: ['*'] }), entry).toBe('below');
    }
  });
});

describe('权限组的写法', () => {
  it('条目：tool:、command:（可带通配）与 tool-group:；裸 *、别的前缀与带空白的不收', () => {
    for (const entry of ['tool:file_read', 'tool:*', 'command:clear.all', 'command:*', 'tool-group:system']) {
      expect(isGrantEntry(entry), entry).toBe(true);
    }
    for (const entry of ['*', 'storage:data', 'tool:', 'tool: x', 'tool-group:*', 'tool-group:', 42]) {
      expect(isGrantEntry(entry), String(entry)).toBe(false);
    }
  });

  it('组名：字母、数字、连字符、下划线与中文，不以连字符开头；空白、尖括号、别的文字与保留名不收', () => {
    for (const name of ['helpers', 'group_1', 'web-team', '群友', 'A2', '_x'])
      expect(isGroupName(name), name).toBe(true);
    for (const name of [
      '',
      'a b',
      '<x>',
      'a:b',
      '-ops',
      'チーム',
      'Привет',
      '①',
      '__proto__',
      'constructor',
      'prototype',
    ])
      expect(isGroupName(name), name).toBe(false);
  });
});
