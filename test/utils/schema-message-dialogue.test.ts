import { describe, expect, it } from 'vitest';
import {
  formatTimeLabel,
  isDialogue,
  isPersonSpeech,
  isVisibleReply,
  type Message,
  modelContent,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';

// ════════════════════════════════════════════════════════════
// 会话历史里哪些算真人的发言、她的可见回复与对话：画像与关系图的提取窗口、向量记忆的收录共用这三个判据
// ════════════════════════════════════════════════════════════

const withSource = (message: Message, source: string): Message => ({
  ...message,
  metadata: { ...message.metadata, [WellKnownMetadataKeys.Source]: source },
});

const speech: Message = { role: 'user', content: '<他说的话>', metadata: { userId: 'u1', platform: 'onebot' } };
const poke: Message = { role: 'user', kind: 'poke', content: '<戳一戳>', metadata: { userId: 'u1' } };
const subtaskTask = withSource({ role: 'user', content: '<任务消息>', metadata: { userId: 'parent:s0' } }, 'subtask');
const reply: Message = { role: 'assistant', content: '<她的回复>' };
const blankReply: Message = { role: 'assistant', content: '  ' };
const toolCall: Message = {
  role: 'assistant',
  content: '<边说边调工具>',
  toolCalls: [{ id: 'c1', type: 'function', function: { name: 'zz_probe', arguments: '{}' } }],
};
const toolResult: Message = { role: 'tool', content: 'ok', toolCallId: 'c1' };
const marker: Message = { role: 'system', kind: WellKnownKinds.EventMarker, content: '<指令的回复>' };
const assistantMarker: Message = { role: 'assistant', kind: WellKnownKinds.EventMarker, content: '<标记>' };
const platformNotice: Message = { role: 'notice', kind: 'group_ban', content: '<某人被禁言>' };
const hostNotice = withSource({ role: 'notice', kind: WellKnownKinds.HostNotice, content: '<宿主通知>' }, 'host');
const delegation: Message = { role: 'notice', kind: WellKnownKinds.CrossSessionDelegation, content: '<代发任务>' };
const pluginAttachment = withSource(
  { role: 'notice', kind: WellKnownKinds.OutboundFile, content: '[文件 | ref:data:/files/x]' },
  'command',
);

describe('isPersonSpeech', () => {
  it('入站记成的 user、不带来源的是真人的发言（平台事件合成的入站也是）；带来源的内部注入与别的角色都不是', () => {
    expect([speech, poke].map(isPersonSpeech)).toEqual([true, true]);
    expect([subtaskTask, reply, toolResult, platformNotice, delegation].map(isPersonSpeech)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe('isVisibleReply', () => {
  it('有正文、不带工具调用、不是事件标记的 assistant 是她对外可见的回复', () => {
    expect(isVisibleReply(reply)).toBe(true);
    expect([blankReply, toolCall, assistantMarker, toolResult, speech].map(isVisibleReply)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe('isDialogue', () => {
  it('对话是真人的发言、她的可见回复与平台通知', () => {
    expect([speech, poke, reply, platformNotice].map(isDialogue)).toEqual([true, true, true, true]);
  });

  it('工具记录、事件标记（指令的回复）、指令类通知与带来源的消息（内部注入、插件与指令发的附件）不算对话', () => {
    expect(
      [toolCall, toolResult, marker, assistantMarker, hostNotice, delegation, subtaskTask, pluginAttachment].map(
        isDialogue,
      ),
    ).toEqual([false, false, false, false, false, false, false, false]);
  });
});

describe('formatTimeLabel', () => {
  it('同一天也用绝对日期（相对表述会在零点全体翻转，打穿前缀缓存）', () => {
    const now = new Date('2025-01-15T14:30:00').getTime();
    const ts = new Date('2025-01-15T09:05:00').getTime();
    expect(formatTimeLabel(ts, now)).toBe('1/15 09:05');
  });

  it('跨天同年显示 月/日 HH:mm', () => {
    const now = new Date('2025-01-15T14:30:00').getTime();
    const ts = new Date('2025-01-10T09:05:00').getTime();
    expect(formatTimeLabel(ts, now)).toBe('1/10 09:05');
  });

  it('跨年显示 年/月/日 HH:mm', () => {
    const now = new Date('2025-01-15T14:30:00').getTime();
    const ts = new Date('2024-12-30T09:05:00').getTime();
    expect(formatTimeLabel(ts, now)).toBe('2024/12/30 09:05');
  });
});

describe('modelContent', () => {
  const now = new Date(2025, 11, 8).getTime();
  const message: Message = { role: 'user', content: '在吗', timestamp: new Date(2025, 11, 7, 21, 56).getTime() };
  const backfilled = { ...message, metadata: { [WellKnownMetadataKeys.Backfilled]: true } };

  it('用户消息同年只写月日，跨年写年份，时分补零', () => {
    expect(modelContent(message, now)).toBe('(12/7 21:56) 在吗');
    expect(modelContent({ ...message, timestamp: new Date(2024, 0, 2, 3, 4).getTime() }, now)).toBe(
      '(2024/1/2 03:04) 在吗',
    );
  });

  it('只有 Backfilled 为 true 时才在时间后写漏收', () => {
    expect(modelContent(backfilled, now)).toBe('(12/7 21:56 漏收) 在吗');
    const metadata = { [WellKnownMetadataKeys.Backfilled]: 'true' };
    expect(modelContent({ ...message, metadata }, now)).toBe('(12/7 21:56) 在吗');
  });

  it('开头已有完整标注时不重复加，标注不同或在正文中间时仍加', () => {
    const content = '(12/7 21:56)在吗';
    const missed = '(12/7 21:56 漏收) 在吗';
    expect(modelContent({ ...message, content }, now)).toBe(content);
    expect(modelContent({ ...backfilled, content: missed }, now)).toBe(missed);
    expect(modelContent({ ...backfilled, content }, now)).toBe(`(12/7 21:56 漏收) ${content}`);
    expect(modelContent({ ...message, content: `引用${content}` }, now)).toBe(`(12/7 21:56) 引用${content}`);
  });

  it('非用户消息、没有时间戳或正文时原样返回', () => {
    for (const role of ['assistant', 'tool', 'notice', 'system']) {
      expect(modelContent({ ...backfilled, role }, now)).toBe('在吗');
    }
    expect(modelContent(speech, now)).toBe(speech.content);
    expect(modelContent({ ...message, timestamp: 0 }, now)).toBe('在吗');
    expect(modelContent({ ...message, content: null }, now)).toBeNull();
    expect(modelContent({ ...message, content: '' }, now)).toBe('');
  });
});
