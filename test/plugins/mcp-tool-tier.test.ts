import { describe, expect, it } from 'vitest';
import { deriveMcpToolPolicy } from '../../packages/plugin-mcp-client/src/index.js';

// ════════════════════════════════════════════════════════════
// MCP 桥接工具的门槛：按"是否可能破坏"分档，一律要确认（第三方工具默认要确认，owner 可在权限页逐个关掉）。
//
// 不变量：
//   1. 未知即受限——无注解/有破坏提示 → 门槛 2，失败关闭；
//   2. 自称只读（且无破坏提示）→ 门槛 1，最低也挡 level-0；
//   3. server 显式配置的档次优先于注解：public 0、sensitive 1、restricted 2、auto 按注解。
// ════════════════════════════════════════════════════════════

describe('MCP 工具门槛推导', () => {
  it('无注解 → 门槛 2（未知按可破坏算）', () => {
    expect(deriveMcpToolPolicy(undefined)).toEqual({ level: 2, confirm: true });
    expect(deriveMcpToolPolicy({})).toEqual({ level: 2, confirm: true });
  });

  it('自称只读 → 门槛 1', () => {
    expect(deriveMcpToolPolicy({ readOnlyHint: true })).toEqual({ level: 1, confirm: true });
  });

  it('只读+破坏提示并存 → 破坏优先，门槛 2', () => {
    expect(deriveMcpToolPolicy({ readOnlyHint: true, destructiveHint: true })).toEqual({ level: 2, confirm: true });
  });

  it('明示破坏 → 门槛 2', () => {
    expect(deriveMcpToolPolicy({ destructiveHint: true })).toEqual({ level: 2, confirm: true });
  });

  it('server 显式档次优先于注解', () => {
    expect(deriveMcpToolPolicy({ destructiveHint: true }, 'public')).toEqual({ level: 0, confirm: true });
    expect(deriveMcpToolPolicy({ readOnlyHint: true }, 'restricted')).toEqual({ level: 2, confirm: true });
    expect(deriveMcpToolPolicy(undefined, 'sensitive')).toEqual({ level: 1, confirm: true });
    expect(deriveMcpToolPolicy({ readOnlyHint: true }, 'auto')).toEqual({ level: 1, confirm: true });
  });
});
