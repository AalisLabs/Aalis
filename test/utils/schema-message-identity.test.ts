import { describe, expect, it } from 'vitest';
import { identityKey, parseIdentityKey } from '../../packages/schema-message/src/index.js';

// ════════════════════════════════════════════════════════════
// 身份键 `<平台>:<账号>`：画像、关系图与 maimai 的存储键、查找键由它拼，按第一个冒号拆。存量数据是按各处原先自己的拼法
// 存的，拼出的键要与原先逐字节相同（字符串相等即逐个码元相同，编码成字节也相同），否则旧数据读不到
// ════════════════════════════════════════════════════════════

/** 平台名按约定不含冒号；账号可以含冒号。画像在消息不带平台时补空串作平台段 */
const SAMPLES: Array<[string, string]> = [
  ['onebot', 'u1'],
  ['onebot', '1234567890'],
  ['onebot', 'parent:<父会话>'],
  ['', 'u1'],
  ['webui', 'console'],
  ['<平台>', '<账号>'],
  ['zz-chat', '@<账号>:<服务器>'],
];

/** 原先各处拼键的写法 */
const LEGACY: Array<[string, (platform: string, userId: string) => string]> = [
  ['画像档案与提取进度的键', (platform, userId) => `${platform ?? ''}:${userId}`],
  ['关系图的人物 id 与存储键（人物节点、边的端点、提取与注入的查找）', (platform, userId) => `${platform}:${userId}`],
  ['maimai 绑定的键', (platform, userId) => `${platform}:${userId}`],
];

/** 原先按第一个冒号拆键的写法（画像列档案、关系图按 id 找节点、关系图页面删人物） */
function legacySplit(key: string): { platform: string; userId: string } | undefined {
  const sep = key.indexOf(':');
  return sep < 0 ? undefined : { platform: key.slice(0, sep), userId: key.slice(sep + 1) };
}

describe('schema-message：身份键', () => {
  it('identityKey 拼成 `<平台>:<账号>`', () => {
    expect(identityKey('onebot', 'u1')).toBe('onebot:u1');
  });

  it.each(LEGACY)('与原先的拼法逐字节相同：%s', (_site, legacy) => {
    for (const [platform, userId] of SAMPLES) {
      expect(identityKey(platform, userId)).toBe(legacy(platform, userId));
    }
  });

  it('parseIdentityKey 按第一个冒号拆：账号里的冒号留在账号里', () => {
    expect(parseIdentityKey('onebot:parent:x')).toEqual({ platform: 'onebot', userId: 'parent:x' });
    expect(parseIdentityKey(':u1')).toEqual({ platform: '', userId: 'u1' });
  });

  it('不带冒号的不是身份键', () => {
    expect(parseIdentityKey('u1')).toBeUndefined();
    expect(parseIdentityKey('')).toBeUndefined();
  });

  it('拆开就是拼进去的平台与账号，与原先按第一个冒号拆的结果相同', () => {
    for (const [platform, userId] of SAMPLES) {
      const key = identityKey(platform, userId);
      expect(parseIdentityKey(key)).toEqual({ platform, userId });
      expect(parseIdentityKey(key)).toEqual(legacySplit(key));
    }
    expect(parseIdentityKey('<事件 id>')).toEqual(legacySplit('<事件 id>'));
  });
});
