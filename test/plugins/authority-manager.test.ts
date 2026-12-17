import { describe, expect, it } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import { resolveText, type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { identityKey, parseIdentityKey } from '../../packages/schema-message/src/index.js';
import { mkConfig, noFileStorage } from '../fixtures/authority.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// AuthorityManager —— 数字等级加权限组（authorize: deny>owner>封禁>等级够门槛>所属组覆盖；owner 管理 setUserLevel 与 setUserGroups）
// ════════════════════════════════════════════════════════════

const onebot = (id: string) => ({ platform: 'onebot', userId: id });

describe('isOwner', () => {
  it('本机控制台只认 webui 平台的 console；owners 配置命中；其余否', () => {
    const m = new AuthorityManager(
      mkConfig({ owners: [{ platform: 'onebot', userId: 'boss' }] }),
      silentLogger(),
      noFileStorage,
    );
    expect(m.isOwner('webui', 'console')).toBe(true);
    expect(m.isOwner('cli', 'console')).toBe(false);
    expect(m.isOwner('onebot', 'boss')).toBe(true);
    expect(m.isOwner('onebot', 'rando')).toBe(false);
    expect(m.isOwner('onebot')).toBe(false);
  });
});

describe('一轮的人：名单里每个人各自现查，人人都过才放行', () => {
  const GROUPS = { owners: [onebot('boss')], authorityGroups: { ops: ['tool:x'] } };
  const x = { capability: 'tool:x', level: 2 };
  const levelOne = { capability: 'tool:y', level: 1 };

  it('几个人取最低：甲 2 级、乙 0 级时门槛 1 不过，拒绝语的当前写没过的人里最低的；甲 2 级、乙 1 级时过', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('a'), 2);
    expect(toSource(m.authorize([onebot('a'), onebot('b')], levelOne))).toContain('需等级 1（当前 0）');
    m.setUserLevel(onebot('b'), 1);
    expect(m.authorize([onebot('a'), onebot('b')], levelOne)).toBeNull();
    expect(m.authorize([onebot('b'), onebot('a')], levelOne), '不论先后').toBeNull();
    m.setUserLevel(onebot('a'), 1);
    m.setUserLevel(onebot('b'), 0);
    expect(toSource(m.authorize([onebot('a'), onebot('b')], { capability: 'tool:z', level: 2 })), '都没过').toContain(
      '需等级 2（当前 0）',
    );
  });

  it('查不到按 0 级：2 级的甲与用户表里没有记录的人同轮，门槛 1 不过；乙的记录删掉之后，乙所在的一轮按 0 级', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('a'), 2);
    expect(toSource(m.authorize([onebot('a'), onebot('stranger')], levelOne))).toContain('需等级 1（当前 0）');
    m.setUserLevel(onebot('b'), 1);
    expect(m.authorize([onebot('a'), onebot('b')], levelOne)).toBeNull();
    m.removeUser('onebot', 'b');
    expect(toSource(m.authorize([onebot('a'), onebot('b')], levelOne))).toContain('需等级 1（当前 0）');
  });

  it('组按人算：甲、乙都是 0 级、都在放行 x 的组里，同轮调 x 过；只有甲在组里时不过', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    m.setUserGroups(onebot('a'), ['ops']);
    expect(m.authorize([onebot('a')], x)).toBeNull();
    expect(toSource(m.authorize([onebot('a'), onebot('b')], x))).toContain('需等级 2（当前 0）');
    m.setUserGroups(onebot('b'), ['ops']);
    expect(m.authorize([onebot('a'), onebot('b')], x)).toBeNull();
  });

  it('等级与组各自过：3 级、不在组里的甲与 0 级、在组里的乙同轮调 x 过', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('a'), 3);
    m.setUserGroups(onebot('b'), ['ops']);
    expect(m.authorize([onebot('a'), onebot('b')], x)).toBeNull();
  });

  it('owner 恒过，过不过看名单里的别人；名单里有被封禁的人时拒，连门槛 0 也拒', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('a'), 1);
    m.setUserLevel(onebot('banned'), -1);
    expect(m.authorize([onebot('boss'), onebot('a')], levelOne)).toBeNull();
    expect(toSource(m.authorize([onebot('boss'), onebot('stranger')], levelOne))).toContain('需等级 1（当前 0）');
    expect(m.access([onebot('a'), onebot('banned')], 'tool:z', 0)).toHaveProperty('refused');
    expect(m.access([onebot('stranger'), onebot('banned')], 'tool:z', 1), '另一个人只是门槛不够').toHaveProperty(
      'refused',
    );
    expect(m.access([onebot('a'), onebot('stranger')], 'tool:z', 1)).toHaveProperty('below');
  });

  it('空名单按一个查不到记录的人算：0 级、没有组、不是 owner', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    expect(m.authorize([], { capability: 'tool:z', level: 0 })).toBeNull();
    expect(toSource(m.authorize([], levelOne))).toContain('需等级 1（当前 0）');
    expect([m.meetsLevel([], 0), m.meetsLevel([], 1), m.meetsLevel([], 'owner')]).toEqual([true, false, false]);
  });

  it('meetsLevel：名单里每个人都够才够；只有 owner 的门槛要每个人都是 owner 的账号', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('a'), 2);
    m.setUserLevel(onebot('b'), 1);
    const console_ = { platform: 'webui', userId: 'console' };
    expect([m.meetsLevel([onebot('a'), onebot('b')], 1), m.meetsLevel([onebot('a'), onebot('b')], 2)]).toEqual([
      true,
      false,
    ]);
    expect(m.meetsLevel([console_, onebot('boss')], 'owner')).toBe(true);
    expect(m.meetsLevel([console_, onebot('a')], 'owner')).toBe(false);
  });

  it('等级每次判都现查：同一份名单，改了其中一人的等级，下一次就按新的', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    const people = [onebot('a'), onebot('b')];
    m.setUserLevel(onebot('a'), 1);
    m.setUserLevel(onebot('b'), 1);
    expect(m.authorize(people, levelOne)).toBeNull();
    m.setUserLevel(onebot('b'), 0);
    expect(toSource(m.authorize(people, levelOne))).toContain('需等级 1（当前 0）');
  });
});

describe('authorize（deny > owner > 等级够门槛）', () => {
  it('默认等级(0)：门槛 0 放行、门槛 2 拒', () => {
    const m = new AuthorityManager(mkConfig(), silentLogger(), noFileStorage);
    expect(m.authorize([onebot('1')], { capability: 'tool:weather', level: 0 })).toBeNull();
    expect(toSource(m.authorize([onebot('1')], { capability: 'tool:shutdown', level: 2 }))).toContain('权限不足');
  });

  it('设等级达标放行；owner 直接放行；任意整数等级', () => {
    const m = new AuthorityManager(
      mkConfig({ owners: [{ platform: 'onebot', userId: 'boss' }] }),
      silentLogger(),
      noFileStorage,
    );
    m.setUserLevel(onebot('1'), 2);
    expect(m.authorize([onebot('1')], { capability: 'tool:shutdown', level: 2 })).toBeNull();
    expect(m.authorize([onebot('boss')], { capability: 'tool:shutdown', level: 2 })).toBeNull();
    // 任意整数等级都能设：设成 5 级的普通用户（不是 owner）过门槛 0
    m.setUserLevel(onebot('2'), 5);
    expect(m.authorize([onebot('2')], { capability: 'tool:x', level: 0 })).toBeNull();
  });

  it('封禁(-1) 压过门槛 0', () => {
    const m = new AuthorityManager(mkConfig(), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('1'), -1);
    expect(m.authorize([onebot('1')], { capability: 'tool:weather', level: 0 })).not.toBeNull();
  });

  it('authorityOverrides 调单操作门槛为任意整数', () => {
    const m = new AuthorityManager(
      mkConfig({ authorityOverrides: { 'tool:weather': { level: 5 } } }),
      silentLogger(),
      noFileStorage,
    );
    // weather 声明门槛 0，被调到 5：等级 4 拒、5 放行
    m.setUserLevel(onebot('1'), 4);
    expect(m.authorize([onebot('1')], { capability: 'tool:weather', level: 0 })).not.toBeNull();
    m.setUserLevel(onebot('1'), 5);
    expect(m.authorize([onebot('1')], { capability: 'tool:weather', level: 0 })).toBeNull();
  });

  it('authorityOverrides 写成只有 owner：拒绝语点名能力、写只限 owner，不写 Infinity，不露出原文模板的花括号', () => {
    const m = new AuthorityManager(
      mkConfig({ authorityOverrides: { 'tool:weather': { level: 'owner' } } }),
      silentLogger(),
      noFileStorage,
    );
    const denied = m.authorize([onebot('1')], { capability: 'tool:weather', level: 0 }) as TextRef;
    expect(denied.source).toBe('权限不足："tool:weather" 只限 owner');
    expect(resolveText(denied, ['en'])).toBe('Insufficient permission: “tool:weather” is owner-only');
  });

  it('全局 deniedCapabilities 连 owner 都压过', () => {
    const m = new AuthorityManager(
      mkConfig({ owners: [{ platform: 'onebot', userId: 'boss' }], deniedCapabilities: ['tool:forbidden'] }),
      silentLogger(),
      noFileStorage,
    );
    expect(toSource(m.authorize([onebot('boss')], { capability: 'tool:forbidden', level: 0 }))).toContain('系统禁用');
  });
});

describe('权限组（成员存 users.json，组定义存宿主配置 authorityGroups）', () => {
  const GROUPS = { authorityGroups: { search: ['tool:web_search'], ops: ['command:restart', 'tool-group:system'] } };
  const shell = { capability: 'tool:shell_exec', level: 2, toolGroups: ['system'] };

  it('成员指向未定义的组不放行；删组不动成员记录', () => {
    const config = mkConfig(GROUPS);
    const m = new AuthorityManager(config, silentLogger(), noFileStorage);
    const search = { capability: 'tool:web_search', level: 2 };
    m.setUserGroups(onebot('1'), ['search']);
    expect(m.authorize([onebot('1')], search)).toBeNull();
    config.set('authorityGroups', { ops: GROUPS.authorityGroups.ops });
    expect(m.authorize([onebot('1')], search)).not.toBeNull();
    expect(m.listUsers().find(u => u.userId === '1')?.groups).toEqual(['search']);
    // 重建同名组即恢复
    config.set('authorityGroups', GROUPS.authorityGroups);
    expect(m.authorize([onebot('1')], search)).toBeNull();
  });

  it('两个组合起来，各放行一样', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    m.setUserGroups(onebot('1'), ['search', 'ops']);
    expect(m.authorize([onebot('1')], { capability: 'tool:web_search', level: 2 })).toBeNull();
    expect(m.authorize([onebot('1')], { capability: 'command:restart', level: 2 })).toBeNull();
    expect(m.authorize([onebot('1')], shell)).toBeNull();
    expect(m.authorize([onebot('1')], { ...shell, toolGroups: undefined })).not.toBeNull();
    expect(m.authorize([onebot('2')], shell), '不在组里的人照旧按等级').not.toBeNull();
  });

  it('硬禁压过权限组：组里放行了也拒，拒绝语写已被系统禁用', () => {
    const m = new AuthorityManager(
      mkConfig({ ...GROUPS, deniedCapabilities: ['tool:web_search'] }),
      silentLogger(),
      noFileStorage,
    );
    m.setUserGroups(onebot('1'), ['search']);
    expect(toSource((m.access([onebot('1')], 'tool:web_search', 2) as { refused: TextRef }).refused)).toBe(
      '已被系统禁用：tool:web_search',
    );
  });

  it('setUserGroups 拒收未定义的组并列出已有的组；去重', () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    expect(() => m.setUserGroups(onebot('1'), ['search', 'nope'])).toThrow(
      '没有这些权限组：nope；已有的组：search、ops',
    );
    expect(
      m.listUsers().find(u => u.userId === '1'),
      '拒收时不改记录',
    ).toBeUndefined();
    m.setUserGroups(onebot('1'), ['ops', 'search', 'ops']);
    expect(m.listUsers().find(u => u.userId === '1')?.groups).toEqual(['ops', 'search']);
  });

  it('setUserGroups 只拒这次新加的未定义的组：原有的组被删掉之后原样保存照收', () => {
    const config = mkConfig(GROUPS);
    const m = new AuthorityManager(config, silentLogger(), noFileStorage);
    m.setUserGroups(onebot('1'), ['search', 'ops']);
    config.set('authorityGroups', { ops: GROUPS.authorityGroups.ops });
    m.setUserGroups(onebot('1'), ['search', 'ops']);
    expect(m.listUsers().find(u => u.userId === '1')?.groups).toEqual(['search', 'ops']);
    expect(() => m.setUserGroups(onebot('2'), ['ops', 'search'])).toThrow('没有这些权限组：search；已有的组：ops');
    m.setUserGroups(onebot('1'), ['ops']);
    expect(() => m.setUserGroups(onebot('1'), ['ops', 'search']), '去掉之后再加回来算新加').toThrow(
      '没有这些权限组：search；已有的组：ops',
    );
    expect(m.listUsers().find(u => u.userId === '1')?.groups).toEqual(['ops']);
  });

  it('0 级有组的记录降级不删；组也清空之后才删', async () => {
    const m = new AuthorityManager(mkConfig(GROUPS), silentLogger(), noFileStorage);
    await m.init();
    m.setUserLevel(onebot('1'), 3);
    m.setUserGroups(onebot('1'), ['search']);
    m.setUserLevel(onebot('1'), 0);
    expect(m.listUsers().find(u => u.userId === '1')).toMatchObject({ level: 0, groups: ['search'] });
    m.setUserGroups(onebot('1'), []);
    expect(m.listUsers().find(u => u.userId === '1')).toBeUndefined();
  });
});

describe('setUserLevel（owner 管理；覆盖式整数）', () => {
  it('设等级即时生效；改等级替换', () => {
    const m = new AuthorityManager(mkConfig(), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('1'), 5);
    expect(m.listUsers().find(u => u.userId === '1')?.level).toBe(5);
    m.setUserLevel(onebot('1'), 1);
    expect(m.listUsers().find(u => u.userId === '1')?.level).toBe(1);
  });
  it('默认等级(0)清记录', async () => {
    const m = new AuthorityManager(mkConfig(), silentLogger(), noFileStorage);
    await m.init();
    m.setUserLevel(onebot('1'), 5);
    m.setUserLevel(onebot('1'), 0);
    expect(m.listUsers().find(u => u.userId === '1')).toBeUndefined();
  });
});

describe('持久化（v5 save/load 往返）', () => {
  function memStorage() {
    let written = '';
    return {
      written: () => written,
      svc: {
        writeFile: async (_uri: string, payload: string | Uint8Array) => {
          written = payload as string;
        },
        readFile: async () => {
          if (!written) throw Object.assign(new Error('no file'), { code: 'ENOENT' });
          return written;
        },
      } as unknown as StorageService,
    };
  }

  it('等级经 save/init 往返存活，写出 version:5', async () => {
    const s = memStorage();
    const m = new AuthorityManager(mkConfig(), silentLogger(), s.svc);
    await m.init();
    m.setUserLevel({ platform: 'onebot', userId: 'a' }, 3);
    m.save();
    await new Promise(r => setTimeout(r, 0));
    expect(JSON.parse(s.written()).version).toBe(5);

    const m2 = new AuthorityManager(mkConfig(), silentLogger(), s.svc);
    await m2.init();
    expect(m2.listUsers().find(u => u.userId === 'a')?.level).toBe(3);
  });

  it('用户记录的键是身份键「平台:账号」，与原来的拼法逐字相同；账号带冒号的按第一个冒号拆回，读回之后等级与组照查', async () => {
    const s = memStorage();
    const config = mkConfig({ authorityGroups: { search: ['tool:web_search'] } });
    const m = new AuthorityManager(config, silentLogger(), s.svc);
    await m.init();
    const people = [
      { platform: 'onebot', userId: '12345' },
      { platform: 'forum', userId: 'room:alice' },
      { platform: 'zz-platform', userId: 'a:b:c' },
      { platform: 'zz-gone', userId: 'x:y' },
    ];
    for (const [i, who] of people.entries()) m.setUserLevel(who, i + 1);
    m.setUserGroups(people[1], ['search']);
    m.removeUser('zz-gone', 'x:y');
    m.save();
    await new Promise(r => setTimeout(r, 0));

    const keys = ['onebot:12345', 'forum:room:alice', 'zz-platform:a:b:c'];
    expect(Object.keys(JSON.parse(s.written()).users)).toEqual(keys);
    expect(people.slice(0, 3).map(who => identityKey(who.platform, who.userId))).toEqual(keys);
    for (const key of keys) {
      const sep = key.indexOf(':');
      expect(parseIdentityKey(key), key).toEqual({ platform: key.slice(0, sep), userId: key.slice(sep + 1) });
    }

    const m2 = new AuthorityManager(config, silentLogger(), s.svc);
    await m2.init();
    expect(m2.listUsers().map(({ platform, userId, level }) => ({ platform, userId, level }))).toEqual([
      { ...people[0], level: 1 },
      { ...people[1], level: 2 },
      { ...people[2], level: 3 },
    ]);
    expect(m2.meetsLevel([people[2]], 3)).toBe(true);
    expect(m2.meetsLevel([people[2]], 4)).toBe(false);
    expect(m2.authorize([people[1]], { capability: 'tool:web_search', level: 9 })).toBeNull();
  });
});

describe('设置项的门槛（setting: 能力）', () => {
  const owners = [{ platform: 'onebot', userId: 'boss' }];
  const cap = 'setting:zz-agent/groups';

  it('meetsLevel：owner 恒过，封禁恒不过，其余按登记等级；门槛为 owner 时只有 owner', () => {
    const m = new AuthorityManager(mkConfig({ owners }), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('1'), 1);
    m.setUserLevel(onebot('2'), 2);
    m.setUserLevel(onebot('banned'), -1);
    expect(m.meetsLevel([onebot('boss')], 'owner')).toBe(true);
    expect(m.meetsLevel([onebot('2')], 'owner')).toBe(false);
    expect(m.meetsLevel([onebot('1')], 2)).toBe(false);
    expect(m.meetsLevel([onebot('2')], 2)).toBe(true);
    expect(m.meetsLevel([onebot('banned')], -5)).toBe(false);
    expect(m.meetsLevel([onebot('stranger')], 0)).toBe(true);
  });

  it('authorize 的门槛：authorityOverrides › 请求带的门槛；只有 owner 时拒绝文字不写 Infinity', () => {
    const request = { capability: cap, level: 'owner' as const };
    const m = new AuthorityManager(mkConfig({ owners }), silentLogger(), noFileStorage);
    m.setUserLevel(onebot('2'), 2);
    expect(m.authorize([onebot('boss')], request)).toBeNull();
    const refused = m.authorize([onebot('2')], request);
    expect(toSource(refused)).toContain('只限 owner');
    expect(toSource(refused)).not.toContain('Infinity');
    expect(m.authorize([onebot('2')], { ...request, level: 1 })).toBeNull();

    const lowered = new AuthorityManager(
      mkConfig({ owners, authorityOverrides: { [cap]: { level: 0 } } }),
      silentLogger(),
      noFileStorage,
    );
    expect(lowered.authorize([onebot('stranger')], request)).toBeNull();
    const denied = new AuthorityManager(
      mkConfig({ owners, deniedCapabilities: ['setting:*'] }),
      silentLogger(),
      noFileStorage,
    );
    expect(denied.authorize([onebot('boss')], request)).not.toBeNull();
  });
});
