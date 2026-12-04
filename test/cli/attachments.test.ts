import { describe, expect, it } from 'vitest';
import type { TimelineItem } from '../../packages/cli/src/session-view.js';
import { scriptedInstance, terminalOn } from '../fixtures/terminal.js';

// ════════════════════════════════════════════════════════════
// 聊天区里的附件：终端显示不了附件本身，正文之后每个附件写一行类别与名字，没有名字的只写类别；只有附件的消息不写空的正文行。
// 她的回复、画出来的通知与说的话一样。owner 说的话标成提示符 You，别人的标他的昵称；会话里的一步（带 step 的通知）不画。
// 终端客户端接在照会话协议回应的替身上：第一句话建会话、订上，快照里是这些条目
// ════════════════════════════════════════════════════════════

const base = { turnId: 't1', at: 0 };
const ITEMS: TimelineItem[] = [
  {
    kind: 'user-message',
    itemId: 'u1',
    ...base,
    speaker: { platform: 'webui', userId: 'console', owner: true },
    text: '<画一只猫>',
    attachments: [{ kind: 'image', name: '草图.png' }],
  },
  {
    kind: 'user-message',
    itemId: 'u2',
    ...base,
    speaker: { platform: 'onebot', userId: '<号码>', nickname: '<群友>', owner: false },
    text: '<我也要>',
    attachments: [],
  },
  {
    kind: 'agent-message',
    itemId: 't1/1',
    ...base,
    text: '<画好了>',
    attachments: [
      { kind: 'image', src: '/files/cat.png', name: '猫.png' },
      { kind: 'file', name: '主页.html' },
      { kind: 'audio', name: '问好.mp3' },
      { kind: 'video', name: '片段.mp4' },
    ],
  },
  { kind: 'agent-message', itemId: 't1/2', ...base, text: '', attachments: [{ kind: 'file' }] },
  {
    kind: 'notice',
    itemId: 'n1',
    at: 0,
    topic: 'command-reply',
    text: '<导出完成>',
    attachments: [{ kind: 'file', name: '导出.zip' }],
  },
  { kind: 'notice', itemId: 'n2', at: 0, topic: 'compress', text: '<正在压缩>', attachments: [], step: 'running' },
];

describe('聊天区里的附件', () => {
  it('正文之后每个附件一行：类别与名字；没有名字的只写类别；只有附件的回复不写空行；说话人按 owner 与昵称标；会话里的一步不画', async () => {
    const instance = scriptedInstance({
      'session/subscribe': () => ({ epoch: 'e1', seq: 0, items: ITEMS, approvals: [] }),
    });
    const term = await terminalOn(async () => instance.endpoint, { rows: 40, columns: 100 });
    await term.say('<建会话>');
    await term.shown('<画好了>');
    const lines = term.lines();
    const row = (text: string) => lines.findIndex(line => line.includes(text));
    const following = (text: string, n: number) =>
      lines.slice(row(text) + 1, row(text) + 1 + n).map(line => line.trim());

    expect(lines[row('<画一只猫>')]).toMatch(/❯ You\s+│ <画一只猫>/);
    expect(following('<画一只猫>', 1)).toEqual(['│ [图片] 草图.png']);
    expect(lines[row('<我也要>')]).toMatch(/❯ <群友> │ <我也要>/);

    expect(lines[row('<画好了>')]).toMatch(/✦ Aalis\s+│ <画好了>/);
    expect(following('<画好了>', 5)).toEqual([
      '│ [图片] 猫.png',
      '│ [文件] 主页.html',
      '│ [音频] 问好.mp3',
      '│ [视频] 片段.mp4',
      // 只有附件的那条：第一行就是附件，带标签
      expect.stringMatching(/^✦ Aalis\s+│ \[文件\]$/),
    ]);
    expect(lines[row('<导出完成>')]).toMatch(/◆ System\s+│ <导出完成>/);
    expect(following('<导出完成>', 1)).toEqual(['│ [文件] 导出.zip']);
    expect(term.frame().split('<画好了>').length - 1, '正文只有一份').toBe(1);
    expect(term.frame()).not.toContain('<正在压缩>');
    await term.exit();
  });
});
