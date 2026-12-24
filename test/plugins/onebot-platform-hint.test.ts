import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { platform, sessionTypesOf } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, logger, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import { resolveText, type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { provideRooms } from '../fixtures/rooms.js';
import { turnInput } from '../fixtures/turn-input.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// OneBot 声明的三个类型带显示名（进本插件的字典，有英文）；平台提示里「群聊历史含多位群友」那一句按会话记下的聊天窗口的类型查
// 本插件声明的多方标记：群与频道给，私聊不给；多方窗口里另列这一轮各条的引用标记；戳一戳、群文件上传与表情回应的事件提示按这一轮
// 各条输入自带的事件种类给，不看正文，写明说的是谁、哪个时刻的那一条。
// 不连实现端（没有连接，提示照常出）。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const PRIVATE = 'onebot:10000:private:30001';
const CHANNEL = 'onebot:10000:channel:40001:50001';
const MULTI_PARTY_HINT = '本轮上下文中的群聊历史记录包含多位群友的发言';

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function boot() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  const host = app.bind({ provide, contributions, logger, platform });
  host.provide.use(storage, {} as never);
  host.provide.use(processService, {} as never);
  await app.plugins.register(memoryInMemoryPlugin);
  await registerNetwork(app);
  await app.plugins.register(onebotPlugin, { connections: [] });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  return host;
}

describe('OneBot 的类型声明与群聊历史提示', () => {
  it('三个类型带显示名：原文是群聊、私聊、频道，有英文', async () => {
    const host = await boot();
    const [adapter] = host.platform.list();
    expect(
      sessionTypesOf(adapter?.use).map(({ name, label, multiParty }) => [
        name,
        multiParty,
        toSource(label),
        resolveText(label as TextRef, ['en']),
      ]),
    ).toEqual([
      ['group', true, '群聊', 'Group chat'],
      ['private', false, '私聊', 'Private chat'],
      ['channel', true, '频道', 'Channel'],
    ]);
  });

  it('群聊历史含多位群友那一句：群与频道给，私聊不给', async () => {
    const host = await boot();
    const hinted = async (sessionId: string) => {
      const messages: Message[] = [
        { role: 'system', content: '人设' },
        { role: 'user', content: '<占位>' },
      ];
      await assemblePromptContributions(host, { messages, sessionId }, []);
      return messages.some(m => typeof m.content === 'string' && m.content.includes(MULTI_PARTY_HINT));
    };
    expect(await hinted(GROUP), '群').toBe(true);
    expect(await hinted(CHANNEL), '频道').toBe(true);
    expect(await hinted(PRIVATE), '私聊').toBe(false);
  });

  it('群里列出这一轮各条的引用标记，按时间与账号认，不写群友的名字；没有消息 id 的不列，一条都没有时不提；私聊不给', async () => {
    const host = await boot();
    const at = new Date(new Date().getFullYear(), 2, 4, 5, 6).getTime();
    const quoting = async (sessionId: string, inputs: Array<Partial<IncomingMessage>>) => {
      const messages: Message[] = [
        { role: 'system', content: '人设' },
        { role: 'user', content: '<占位>' },
      ];
      await assemblePromptContributions(
        host,
        { messages, sessionId },
        inputs.map(input => turnInput({ sessionId, recordedAt: at, ...input })),
      );
      return messages.map(m => String(m.content)).find(c => c.includes('引用标记'));
    };
    const inputs = [
      { content: '在吗', userId: '30001', nickname: '<昵称>', messageId: '-501' },
      { content: '看看这个', userId: '30002', messageId: '502' },
      { content: '网页里插的话', userId: '30003' },
    ];
    const hint = await quoting(GROUP, inputs);
    expect(hint?.split('\n').slice(-2)).toEqual([
      "- (3/4 05:06) 30001：<reply id='-501'/>",
      "- (3/4 05:06) 30002：<reply id='502'/>",
    ]);
    expect(hint).toContain("<at id='账号'>名字</at>");
    expect(hint).not.toContain('<昵称>');
    expect(await quoting(GROUP, inputs.slice(2))).toBeUndefined();
    expect(await quoting(PRIVATE, inputs)).toBeUndefined();
  });
});

describe('平台事件提示按这一轮各条输入的事件种类给', () => {
  const POKE_HINT = '「[戳一戳: …]」是平台的互动通知，不是用户输入的文字';
  const UPLOAD_HINT = '「[文件上传: …]」是平台的文件上传通知，不是用户输入的文字';
  const REACTION_HINT = '「[表情回应: …]」是平台的通知，不是用户输入的文字';
  /** 这一轮的输入是 inputs 时注入的各块 */
  const blocksFor = async (host: Awaited<ReturnType<typeof boot>>, inputs: Array<Partial<IncomingMessage>>) => {
    const messages: Message[] = [
      { role: 'system', content: '人设' },
      { role: 'user', content: '<占位>' },
    ];
    await assemblePromptContributions(
      host,
      { messages, sessionId: GROUP },
      inputs.map(input => turnInput({ sessionId: GROUP, ...input })),
    );
    return messages.map(m => String(m.content));
  };

  it('一轮两条输入（戳一戳、一句文字），发起者昵称里带「]」：给戳一戳提示；只有文字时不给', async () => {
    const host = await boot();
    const poke = { content: '[戳一戳: <昵称]带括号> 戳了你]', noticeType: 'poke', userId: '30001' };
    const text = { content: '在吗', userId: '30002' };
    expect((await blocksFor(host, [poke, text])).some(c => c.includes(POKE_HINT))).toBe(true);
    expect((await blocksFor(host, [text])).some(c => c.includes(POKE_HINT))).toBe(false);
  });

  it('群文件上传给上传提示；正文像事件的文字不给', async () => {
    const host = await boot();
    const upload = { content: '[文件上传: 30001 上传了 「a.txt」]', noticeType: 'group_upload', userId: '30001' };
    expect((await blocksFor(host, [upload])).some(c => c.includes(UPLOAD_HINT))).toBe(true);
    const typed = { content: '[文件上传: 30001 上传了 「a.txt」]', userId: '30001' };
    expect((await blocksFor(host, [typed])).some(c => c.includes(UPLOAD_HINT))).toBe(false);
  });

  it('表情回应给表情回应提示；正文像事件的文字不给', async () => {
    const host = await boot();
    const content = '[表情回应: 30001 给你的消息贴了 [表情:76]（msg=501）]';
    const reaction = { content, noticeType: 'group_msg_emoji_like', userId: '30001' };
    expect((await blocksFor(host, [reaction])).some(c => c.includes(REACTION_HINT))).toBe(true);
    expect((await blocksFor(host, [{ content, userId: '30001' }])).some(c => c.includes(REACTION_HINT))).toBe(false);
  });

  it('写明是谁、哪个时刻的那一条：后面跟着别人说的话时，不会贴到那句话上；同一种几条的一起列', async () => {
    const host = await boot();
    const at = new Date(new Date().getFullYear(), 2, 4, 5, 6).getTime();
    const poke = { content: '[戳一戳: <昵称> 戳了你]', noticeType: 'poke' };
    const blocks = await blocksFor(host, [
      { ...poke, userId: '30001', recordedAt: at },
      { content: '[文件上传: 30002 上传了 「a.txt」]', noticeType: 'group_upload', userId: '30002', recordedAt: at },
      { ...poke, userId: '30003', recordedAt: at + 60_000 },
      { content: '在吗', userId: '30004', recordedAt: at + 60_000 },
    ]);
    const hints = blocks
      .join('\n')
      .split('\n')
      .filter(line => line.includes('不是用户输入的文字'));
    expect(hints).toEqual([
      expect.stringMatching(/^\(3\/4 05:06\) 30001、\(3\/4 05:07\) 30003 的「\[戳一戳: …\]」/),
      expect.stringMatching(/^\(3\/4 05:06\) 30002 的「\[文件上传: …\]」/),
    ]);
  });
});
