import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type AccessVerdict, sessionsToSearch } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, logger } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { startSettings } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 一次搜很多会话的工具（近期消息、长期记忆、关系图）按参数 sessions 定搜哪些：不写与 auto 是范围内的，current 是本会话树，
// 「平台:类型」是这一类，会话 ID 是那一个，* 是全部；点名的各会话的判定交给守卫，写错的回错误。能读到哪几类、哪几类在范围外由
// 会话管理写进提示词，这个会话选了读别的会话的工具时才写。
// ════════════════════════════════════════════════════════════

const SM = '@aalis/plugin-session-manager';
const G1 = 'onebot:10000:group:20001';
const G2 = 'onebot:10000:group:20002';
const PB = 'onebot:10000:private:30002';
const X1 = 'chat2:777:group:40001';
/** G1 所在窗口里的另一段会话 */
const G1B = 'session-g1second';
/** G1、PB 里派出的子会话 */
const CHILD = 'session-child001';
const PB_CHILD = 'session-child002';
const W1 = 'session-web00001';
/** 按 id 兜底建档的空记录：判不出来历 */
const UNFILED = 'session-unfiled1';
const MISSING = 'onebot:10000:group:29999';

const base = { children: [], status: 'waiting', createdAt: 0, updatedAt: 0 };
const STORED: Record<string, Record<string, unknown>> = {
  [G1]: { ...storedRoom(G1), children: [CHILD] },
  [G2]: storedRoom(G2),
  [PB]: { ...storedRoom(PB), children: [PB_CHILD] },
  [X1]: storedRoom(X1),
  [G1B]: { ...storedRoom(G1), id: G1B },
  [CHILD]: { ...base, id: CHILD, parentId: G1 },
  [PB_CHILD]: { ...base, id: PB_CHILD, parentId: PB },
  [W1]: { ...base, id: W1, createdFrom: 'webui' },
  [UNFILED]: { ...base, id: UNFILED },
};

const IN: AccessVerdict = { ok: true, inRange: true, passive: true };
/** 别的场所的私聊与 owner 的面：范围外，被动的照取 */
const OUT: AccessVerdict = { ok: true, inRange: false, passive: true };
const ANYWHERE: AccessVerdict = { ok: true, inRange: false, passive: false };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 读范围是 readScope 时在 current 里搜 sessions：交出的判定与搜得到的会话，或错误 */
async function searched(sessions: string[] | undefined, { current = G1, readScope = ['*'] } = {}) {
  const { app, sm } = await startSettings({
    doc: { plugins: { [SM]: { readScope } } },
    stored: structuredClone(STORED),
  });
  apps.push(app);
  const search = sessionsToSearch(fixedRef(sm), current, sessions);
  if ('error' in search) return search;
  return {
    judgments: search.judgments,
    includes: [...Object.keys(STORED), MISSING].filter(id => search.includes(id)).sort(),
  };
}

describe('sessionsToSearch', () => {
  it('不写、空列表与 auto 一样：能读到的，不点名、不交判定', async () => {
    for (const sessions of [undefined, [], ['auto']]) {
      expect(await searched(sessions)).toEqual({
        judgments: [],
        includes: [G1, G1B, G2, X1, CHILD].sort(),
      });
    }
    expect(await searched(undefined, { readScope: ['onebot:group'] })).toMatchObject({
      includes: [G1, G1B, G2, CHILD].sort(),
    });
    expect(await searched(undefined, { readScope: [] })).toMatchObject({ includes: [G1, G1B, CHILD].sort() });
  });

  it('current：本会话树，在子会话里写也一样；不交判定', async () => {
    for (const current of [G1, CHILD]) {
      const tree = [G1, CHILD].sort();
      expect(await searched(['current'], { current })).toEqual({ judgments: [], includes: tree });
    }
  });

  it('一类会话：连它们派出的子会话，各交一项判定；会话 ID：只有那一个', async () => {
    const privates = [PB, PB_CHILD].sort();
    expect(await searched(['onebot:private'])).toEqual({ judgments: [OUT, OUT], includes: privates });
    expect(await searched(['webui:private'])).toEqual({ judgments: [OUT], includes: [W1] });
    expect(await searched([PB])).toEqual({ judgments: [OUT], includes: [PB] });
    expect(await searched([G2])).toEqual({ judgments: [IN], includes: [G2] });
  });

  it('几项合起来；* 是判得出来历的全部，交一项范围外的判定', async () => {
    expect(await searched(['auto', PB])).toEqual({
      judgments: [OUT],
      includes: [G1, G1B, G2, X1, CHILD, PB].sort(),
    });
    const known = Object.keys(STORED).filter(id => id !== UNFILED);
    for (const sessions of [['*'], ['*', 'auto']]) {
      expect(await searched(sessions)).toEqual({ judgments: [ANYWHERE], includes: known.sort() });
    }
  });

  it('点名判不出来历的会话：交出拒绝的判定', async () => {
    expect(await searched([UNFILED])).toMatchObject({ judgments: [{ ok: false }] });
  });

  it('会话表里没有的会话或类：回错误，写明是哪一项与现有的类', async () => {
    for (const name of [MISSING, 'onebot:friend', 'all']) {
      expect(await searched(['auto', name])).toEqual({
        error: `会话表里没有「${name}」：sessions 写 auto、current、*、会话 ID 或一类会话（现有的类：chat2:group、onebot:group、onebot:private、webui:private）`,
      });
    }
  });

  it('会话管理不在：只搜得到本会话，点它自己也行，点别的回错误', () => {
    for (const sessions of [undefined, ['auto'], ['current'], [G1]]) {
      const search = sessionsToSearch(ref(), G1, sessions);
      if ('error' in search) throw new Error(search.error);
      expect([search.includes(G1), search.includes(G2)]).toEqual([true, false]);
      expect(search.judgments.every(verdict => verdict.ok && verdict.inRange)).toBe(true);
    }
    expect(sessionsToSearch(ref(), G1, [G2])).toHaveProperty('error', expect.stringContaining('现有的类：无'));
  });
});

/** 装上工具插件与两个工具（读别的会话的与别的），本会话选了 groups；回它的提示词里能读到哪些会话的那一段，没有时是 undefined */
async function noted(
  groups: string[],
  { current = G1, readScope = ['*'] as string[], stored = STORED, offered = ['zz_any'] } = {},
) {
  const { app, host } = await startSettings({
    doc: { plugins: { [SM]: { readScope } } },
    stored: structuredClone(stored),
    plugins: [toolsPlugin],
  });
  apps.push(app);
  const caps = app.bind({ tools, contributions, logger, sessionSettings });
  for (const [name, group, touches] of [
    ['zz_read', 'reading', ['session:read']],
    ['zz_other', 'other', undefined],
  ] as const) {
    caps.tools.use.registerGroup({ name: group, label: group });
    caps.tools.use.register({
      definition: {
        type: 'function',
        function: { name, description: '', parameters: { type: 'object', properties: {} } },
      },
      groups: [group],
      ...(touches && { touches: [...touches] }),
      policy: { level: 0, confirm: false },
      handler: async () => '',
    });
  }
  await host.sessionSettings.use.update(
    { sessionId: current },
    { plugin: toolsPlugin.name, key: 'enabledToolGroups', value: groups },
  );
  const messages: Message[] = [{ role: 'system', content: '人设' }];
  await assemblePromptContributions(caps, { messages, sessionId: current, platform: 'onebot', tools: offered }, []);
  return messages.find(m => String(m.metadata?.injector ?? '').endsWith('/read-scope'))?.content;
}

describe('能读到哪些会话写进提示词', () => {
  it('列出别处能读到的几类与范围外的几类', async () => {
    expect(await noted(['reading'])).toBe(
      '能读到的会话：本会话、同一处（同一个聊天窗口或工作区）的会话，与别处的这几类：chat2:group、onebot:group。' +
        '别处的 onebot:private、webui:private 在范围外，读要人批；一次搜很多会话的工具要在 sessions 里点名才搜它们。',
    );
    expect(await noted(['reading'], { readScope: ['chat2:group'], current: CHILD })).toContain(
      '这几类：chat2:group。别处的 onebot:group、onebot:private、webui:private 在范围外',
    );
    expect(await noted(['reading'], { readScope: [] })).toContain('工作区）的会话。别处的 chat2:group、');
  });

  it('只有能读到的几类时不写范围外的一句', async () => {
    const stored = { [G1]: storedRoom(G1), [G2]: storedRoom(G2) };
    expect(await noted(['reading'], { stored })).toBe(
      '能读到的会话：本会话、同一处（同一个聊天窗口或工作区）的会话，与别处的这几类：onebot:group。',
    );
  });

  it('这个会话没选读别的会话的工具、这一次不给工具，或别处没有会话时不写；工具折叠着、这一次没给出来照写', async () => {
    expect(await noted(['other'])).toBeUndefined();
    expect(await noted(['reading'], { offered: [] })).toBeUndefined();
    expect(await noted(['reading'], { stored: { [G1]: storedRoom(G1), [G1B]: STORED[G1B] } })).toBeUndefined();
    expect(await noted(['reading', 'other'], { offered: ['zz_other'] })).toContain('能读到的会话');
  });
});
