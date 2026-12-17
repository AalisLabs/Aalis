import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { profileLogger } from '../fixtures/user-profile.js';

// ════════════════════════════════════════════════════════════
// 画像事实超过上限时先淘汰已经过期、不再注入的近况，其余照旧按最久没改写的淘汰；淘汰时记一条日志，只写条数。
// 模型改写一条事实时没写时效的，时效照旧；新事实的编号随机到与已有的不重复为止。提取模型用替身，回一份给定的 JSON
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:g1';
const PROFILE_NS = 'user:profile';
const DAY = 86_400_000;
const SAID = '我在上海上班，最近在搬家';

interface SeedFact {
  id: string;
  text: string;
  temporality: 'permanent' | 'temporary';
  daysAgo: number;
  timeHint?: string;
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 预置 u1 的档案与他的一句话，跑一轮提取（上限 5 条，近况 90 天不改写就不再注入）；返回写下的事实与 info 日志 */
async function extract(facts: SeedFact[], reply: unknown) {
  const infos: string[] = [];
  const app = new App({ logger: profileLogger('info', infos) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, memory });
  const chat = vi.fn(async () => ({ content: JSON.stringify(reply), finishReason: 'stop' as const }));
  host.provide.use(llm, { id: 'stub-model', capabilities: ['chat'], chat } as never);
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(userProfile, {
    extractEveryNMessages: 1,
    relationIncrementWitness: 0,
    maxFactsPerUser: 5,
    temporaryFactMaxAgeDays: 90,
  });
  const now = Date.now();
  await host.memory.use.saveMetadata(PROFILE_NS, 'onebot:u1', {
    facts: facts.map(({ daysAgo, ...f }) => ({
      ...f,
      observedAt: now - daysAgo * DAY,
      updatedAt: now - daysAgo * DAY,
    })),
    updatedAt: now,
  });
  const archivedMessage = {
    role: 'user' as const,
    content: SAID,
    timestamp: now,
    metadata: { userId: 'u1', platform: 'onebot' },
  };
  await host.memory.use.saveMessage(SESSION, archivedMessage);
  await host.events.use.emit('inbound:message:archived', {
    sessionId: SESSION,
    incoming: { sessionId: SESSION, content: SAID, userId: 'u1', platform: 'onebot' },
    archivedMessage,
  });
  await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1));
  const stored = async () =>
    ((await host.memory.use.getMetadata(PROFILE_NS, 'onebot:u1'))?.facts ?? []) as Array<{
      id: string;
      text: string;
      temporality: string;
    }>;
  return { stored, infos };
}

const addsWork = {
  add: [{ text: '在上海上班', category: '职业身份', temporality: 'permanent', sourceQuote: '我在上海上班' }],
  update: [],
  remove: [],
};

function extractWithExpiredFact() {
  return extract(
    [
      { id: 'f0', text: '名叫阿一', temporality: 'permanent', daysAgo: 200 },
      { id: 'f1', text: '最近在备考', temporality: 'temporary', daysAgo: 100 },
      { id: 'f2', text: '喜欢猫', temporality: 'permanent', daysAgo: 30 },
      { id: 'f3', text: '喜欢爵士乐', temporality: 'permanent', daysAgo: 20 },
      { id: 'f4', text: '最近在学吉他', temporality: 'temporary', daysAgo: 10 },
    ],
    addsWork,
  );
}

describe('plugin-user-profile: 新事实的编号', () => {
  it('随机到的编号与已有的重复时接着随机，直到不重复为止', async () => {
    // 0.5 与 0.25 的三十六进制是 0.i 与 0.9：前十次都随机出已有的 fi，第十一次才是 f9
    let draws = 0;
    const random = vi.spyOn(Math, 'random').mockImplementation(() => (draws++ < 10 ? 0.5 : 0.25));
    try {
      const run = await extract([{ id: 'fi', text: '名叫阿一', temporality: 'permanent', daysAgo: 1 }], addsWork);
      await vi.waitFor(async () => expect((await run.stored()).map(f => f.text)).toContain('在上海上班'));
      expect((await run.stored()).map(f => f.id)).toEqual(['fi', 'f9']);
    } finally {
      random.mockRestore();
    }
  });
});

describe('plugin-user-profile: 事实超过上限时先淘汰已不注入的近况', () => {
  it('过期的近况先走：比它更久没改写的长期事实留下', async () => {
    const run = await extractWithExpiredFact();
    await vi.waitFor(async () => expect((await run.stored()).map(f => f.text)).toContain('在上海上班'));
    expect((await run.stored()).map(f => f.text)).toEqual([
      '名叫阿一',
      '喜欢猫',
      '喜欢爵士乐',
      '最近在学吉他',
      '在上海上班',
    ]);
  });

  it('没有过期的近况时照旧淘汰最久没改写的，仍在注入的近况与长期事实一样按改写时间排', async () => {
    const run = await extract(
      [
        { id: 'f0', text: '最近在备考', temporality: 'temporary', daysAgo: 60 },
        { id: 'f1', text: '名叫阿一', temporality: 'permanent', daysAgo: 50 },
        { id: 'f2', text: '喜欢猫', temporality: 'permanent', daysAgo: 30 },
        { id: 'f3', text: '喜欢爵士乐', temporality: 'permanent', daysAgo: 20 },
        { id: 'f4', text: '最近在学吉他', temporality: 'temporary', daysAgo: 10 },
      ],
      addsWork,
    );
    await vi.waitFor(async () => expect((await run.stored()).map(f => f.text)).toContain('在上海上班'));
    expect((await run.stored()).map(f => f.text)).toEqual([
      '名叫阿一',
      '喜欢猫',
      '喜欢爵士乐',
      '最近在学吉他',
      '在上海上班',
    ]);
  });

  it('淘汰时记一条 info：写条数，不写淘汰的事实', async () => {
    const run = await extractWithExpiredFact();
    await vi.waitFor(() => expect(run.infos.some(line => line.includes('淘汰 1 条'))).toBe(true));
    expect(run.infos.some(line => line.includes('最近在备考') || line.includes('onebot:u1'))).toBe(false);
  });
});

it.each(['', '尾'])('新增事实保留明确的短期时效，时间线索按四十个码点截断，后缀为 %j', async tail => {
  const text = `${'甲'.repeat(39)}𠮷`;
  const run = await extract([], { add: [{ ...addsWork.add[0], temporality: 'temporary', timeHint: text + tail }] });
  await vi.waitFor(async () =>
    expect(await run.stored()).toMatchObject([{ timeHint: text, temporality: 'temporary' }]),
  );
});

describe('plugin-user-profile: 改写事实时没写时效', () => {
  it('空白时间线索不覆盖已有线索，保留的文字去掉首尾空白并限制为四十个字符', async () => {
    const run = await extract(
      [{ id: 'f0', text: '最近在找房', temporality: 'temporary', daysAgo: 3, timeHint: `  ${'甲'.repeat(41)}  ` }],
      {
        update: [{ id: 'f0', text: '最近在搬家', sourceQuote: '最近在搬家', timeHint: '  ' }],
      },
    );
    await vi.waitFor(async () =>
      expect(await run.stored()).toMatchObject([{ text: '最近在搬家', timeHint: '甲'.repeat(40) }]),
    );
  });

  it('改写一条近况时没写时效：仍是近况', async () => {
    const run = await extract([{ id: 'f0', text: '最近在找房', temporality: 'temporary', daysAgo: 3 }], {
      add: [],
      update: [{ id: 'f0', text: '最近在搬家', sourceQuote: '最近在搬家' }],
      remove: [],
    });
    await vi.waitFor(async () => expect((await run.stored()).map(f => f.text)).toEqual(['最近在搬家']));
    expect((await run.stored())[0].temporality).toBe('temporary');
  });
});

it.each([
  [undefined, 'temporary'],
  ['permanent', 'permanent'],
])('改写不存在的编号按新增处理，时效为 %j 时只按分类补缺省值', async (temporality, expected) => {
  const run = await extract([], {
    update: [{ id: 'missing', text: '最近在搬家', category: '近期处境', temporality, sourceQuote: '最近在搬家' }],
  });
  await vi.waitFor(async () =>
    expect(await run.stored()).toMatchObject([{ text: '最近在搬家', temporality: expected }]),
  );
});
