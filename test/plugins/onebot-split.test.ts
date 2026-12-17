import { describe, expect, it } from 'vitest';
import { splitMessageByPunctuation } from '../../packages/plugin-adapter-onebot/src/index.js';

// ════════════════════════════════════════════════════════════
// 出站分条不切碎 XML 标记：<at id=..> 提及（昵称含标点）、<video> 自闭合媒体。
// ════════════════════════════════════════════════════════════

describe('splitMessageByPunctuation 保护 XML 标记', () => {
  it('句号紧挨提及时分条，提及昵称里的逗号不拆', () => {
    const pieces = splitMessageByPunctuation(
      '这是一段足够长的开头文字。<at id="123">张三，李四</at>这是足够长的结尾文字',
      ['。', '，'],
    );
    expect(pieces).toEqual(['这是一段足够长的开头文字', '<at id="123">张三，李四</at>这是足够长的结尾文字']);
  });

  it('不切碎 <at self id=..>', () => {
    const pieces = splitMessageByPunctuation('开头足够长的一段铺垫文字。<at self id="999">机器人</at>收尾文字', ['。']);
    expect(pieces.some(p => p.includes('<at self id="999">机器人</at>'))).toBe(true);
  });

  it.each(['face', 'reply', 'image', 'video', 'record'])('不切碎属性含分隔符的 <%s> 标记', type => {
    const tag = `<${type} ${type === 'face' || type === 'reply' ? 'id' : 'url'}="x，y"/>`;
    expect(splitMessageByPunctuation(`开头，正文${tag}结尾`, ['，'])).toEqual(['开头', `正文${tag}结尾`]);
  });

  it('网址里带撇号的媒体标记照样认出，不在网址里的点处切开', () => {
    const tag = `<image url="https://upload.wikimedia.org/wikipedia/commons/a/ab/Hell's_Kitchen.jpg"/>`;
    expect(splitMessageByPunctuation(`看这张图.${tag}`, ['.'])).toEqual(['看这张图', tag]);
  });

  it('普通文本仍正常分条', () => {
    const pieces = splitMessageByPunctuation('第一句足够长的一段话。第二句也足够长的一段话。', ['。']);
    expect(pieces.length).toBeGreaterThan(1);
  });

  it('短片段独立成条，不粘到上一条', () => {
    const pieces = splitMessageByPunctuation('那你现在是在跟手机壳聊天吗。怎么，问完喜欢的人又要查我户口本了？', [
      '。',
      '，',
    ]);
    expect(pieces).toEqual(['那你现在是在跟手机壳聊天吗', '怎么', '问完喜欢的人又要查我户口本了？']);
  });
});
