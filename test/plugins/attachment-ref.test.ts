import { describe, expect, it } from 'vitest';
import {
  AttachmentRefKind,
  buildAttachmentRefMatcher,
  formatAttachmentRef,
  parseAttachmentRefs,
  refAddress,
} from '../../packages/schema-message/src/attachment-ref.js';
import { outboundMarkerMessage, outboundMediaMessage } from '../../packages/schema-message/src/index.js';

describe('attachment-ref helpers', () => {
  describe('formatAttachmentRef', () => {
    it('包含描述时输出 [kind: desc | ref:xxx]', () => {
      expect(formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: '一只猫', ref: 'data/x.png' })).toBe(
        '[图片: 一只猫 | ref:data/x.png]',
      );
    });

    it('无描述时输出 [kind | ref:xxx]（保持历史 byte-for-byte 兼容）', () => {
      expect(formatAttachmentRef({ kind: AttachmentRefKind.Image, ref: 'data/x.png' })).toBe('[图片 | ref:data/x.png]');
    });

    it('描述为空字符串视同未提供', () => {
      expect(formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: '   ', ref: 'p' })).toBe('[图片 | ref:p]');
    });

    it('支持四种 kind', () => {
      expect(formatAttachmentRef({ kind: AttachmentRefKind.Audio, ref: 'a.mp3' })).toBe('[音频 | ref:a.mp3]');
      expect(formatAttachmentRef({ kind: AttachmentRefKind.Video, ref: 'v.mp4' })).toBe('[视频 | ref:v.mp4]');
      expect(formatAttachmentRef({ kind: AttachmentRefKind.File, desc: '报表', ref: 'r.xlsx' })).toBe(
        '[文件: 报表 | ref:r.xlsx]',
      );
    });
  });

  it('网址里的「]」写成 %5D：解得出整个地址，拿原来的网址也认得出这个占位；存储地址里的原样', () => {
    const url = 'HTTPS://x.invalid/d?id=1&fname=[组][01].mkv';
    const text = formatAttachmentRef({ kind: AttachmentRefKind.File, desc: '[组][01].mkv', ref: url });
    expect(text).toBe('[文件: [组］[01］.mkv | ref:HTTPS://x.invalid/d?id=1&fname=[组%5D[01%5D.mkv]');
    expect(parseAttachmentRefs(text).map(r => r.ref)).toEqual([refAddress(url)]);
    expect(new URL(refAddress(url)).searchParams.get('fname')).toBe('[组][01].mkv');
    for (const ref of [url, refAddress(url)]) {
      expect(text.replace(buildAttachmentRefMatcher(AttachmentRefKind.File, ref), '')).toBe('');
    }
    expect(refAddress('attachments:/s/a]b.png')).toBe('attachments:/s/a]b.png');
  });

  describe('parseAttachmentRefs', () => {
    it('解析单个带描述的占位', () => {
      const refs = parseAttachmentRefs('用户发了 [图片: 一只猫 | ref:data/x.png] 然后……');
      expect(refs).toEqual([{ kind: '图片', desc: '一只猫', ref: 'data/x.png' }]);
    });

    it('解析无描述的占位', () => {
      expect(parseAttachmentRefs('[图片 | ref:p1] [图片 | ref:p2]')).toEqual([
        { kind: '图片', ref: 'p1' },
        { kind: '图片', ref: 'p2' },
      ]);
    });

    it('混合 kind 与混合是否带描述', () => {
      const text = '前缀 [音频: 你好 | ref:a.mp3] 中段 [视频 | ref:v.mp4] [文件: 报告 | ref:r.xlsx]';
      expect(parseAttachmentRefs(text)).toEqual([
        { kind: '音频', desc: '你好', ref: 'a.mp3' },
        { kind: '视频', ref: 'v.mp4' },
        { kind: '文件', desc: '报告', ref: 'r.xlsx' },
      ]);
    });

    it('忽略不含 ref: 的弱占位 [图片]', () => {
      expect(parseAttachmentRefs('开头 [图片] 中段 [图片: 描述] 末尾')).toEqual([]);
    });

    it('format → parse round-trip', () => {
      const inputs = [
        { kind: AttachmentRefKind.Image, desc: '日落', ref: 'data/sunset.jpg' },
        { kind: AttachmentRefKind.Audio, ref: 'voice/a.mp3' },
      ] as const;
      const text = inputs.map(formatAttachmentRef).join('\n');
      expect(parseAttachmentRefs(text)).toEqual([
        { kind: '图片', desc: '日落', ref: 'data/sunset.jpg' },
        { kind: '音频', ref: 'voice/a.mp3' },
      ]);
    });
  });

  describe('buildAttachmentRefMatcher', () => {
    it('匹配同一 ref 的所有变体（带/不带描述）', () => {
      const re = buildAttachmentRefMatcher(AttachmentRefKind.Image, 'data/x.png');
      const text = '[图片 | ref:data/x.png] 文 [图片: desc | ref:data/x.png]';
      const matches = text.match(re);
      expect(matches).toEqual(['[图片 | ref:data/x.png]', '[图片: desc | ref:data/x.png]']);
    });

    it('不匹配其它 ref', () => {
      const re = buildAttachmentRefMatcher(AttachmentRefKind.Image, 'data/x.png');
      expect('[图片 | ref:data/y.png]'.match(re)).toBeNull();
    });

    it('正则元字符在 ref 中被转义', () => {
      const re = buildAttachmentRefMatcher(AttachmentRefKind.Image, 'data/foo+bar.png');
      expect('[图片 | ref:data/foo+bar.png]'.match(re)?.length).toBe(1);
      expect('[图片 | ref:data/fooXbar.png]'.match(re)).toBeNull();
    });
  });

  describe('desc 净化（视觉模型输出带表格/多行时仍可解析）', () => {
    const dirty = '这是一张表格：\n| 列A | 列B |\n| 1 | 2 ]';

    it('format 把换行折成空格、| 与 ] 换成全角', () => {
      const line = formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: dirty, ref: 'data/t.png' });
      expect(line).toBe('[图片: 这是一张表格： 丨 列A 丨 列B 丨 丨 1 丨 2 ］ | ref:data/t.png]');
      expect(line.includes('\n')).toBe(false);
    });

    it('净化后 parseAttachmentRefs 仍认得（不净化则整条引用在历史里永远匹配不到）', () => {
      const line = formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: dirty, ref: 'data/t.png' });
      const refs = parseAttachmentRefs(`用户发了 ${line} 然后……`);
      expect(refs.length).toBe(1);
      expect(refs[0].ref).toBe('data/t.png');
      expect(refs[0].desc).toContain('列A');
    });

    it('净化后 matcher 命中且只匹配整条占位（update_image_description 能改写）', () => {
      const line = formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: dirty, ref: 'data/t.png' });
      const re = buildAttachmentRefMatcher(AttachmentRefKind.Image, 'data/t.png');
      expect(line.replace(re, '<改写>')).toBe('<改写>');
    });

    it('desc 字符类不跨 ]：不会吞掉相邻占位符', () => {
      const text = '[图片 | ref:data/a.png][图片: x | ref:data/t.png]';
      const re = buildAttachmentRefMatcher(AttachmentRefKind.Image, 'data/t.png');
      expect(text.match(re)).toEqual(['[图片: x | ref:data/t.png]']);
    });
  });

  describe('outboundMediaMessage（出站媒体记进会话历史的写法，message-archive 的 recordOutbound 用它）', () => {
    it('图片、音频、视频各对应 outbound-* kind 与同一种占位符；音频写「音频」，客户端回看时才认得出', () => {
      expect(outboundMediaMessage('image', 'data:/images/cat.png', { desc: '一只猫', source: 'agent' })).toEqual({
        role: 'assistant',
        kind: 'outbound-image',
        content: '[图片: 一只猫 | ref:data:/images/cat.png]',
      });
      expect(outboundMediaMessage('audio', 'data:/audio/hello.mp3', { source: 'agent' })).toEqual({
        role: 'assistant',
        kind: 'outbound-audio',
        content: '[音频 | ref:data:/audio/hello.mp3]',
      });
      expect(outboundMediaMessage('video', 'https://example.invalid/v.mp4', { desc: '', source: 'agent' })).toEqual({
        role: 'assistant',
        kind: 'outbound-video',
        content: '[视频 | ref:https://example.invalid/v.mp4]',
      });
    });

    it('出站的 source 不是 agent 的（插件发的、没写来源的）记成 notice，不算她的发言', () => {
      for (const source of ['command', 'system', undefined] as const) {
        expect(outboundMediaMessage('image', 'data:/images/chart.png', { source })).toEqual({
          role: 'notice',
          kind: 'outbound-image',
          content: '[图片 | ref:data:/images/chart.png]',
        });
      }
    });

    it('正文能被 parseAttachmentRefs 解析回同一个 ref', () => {
      const { content } = outboundMediaMessage('audio', 'data:/audio/hello.mp3', { desc: '问好' });
      expect(parseAttachmentRefs(String(content))).toEqual([
        { kind: AttachmentRefKind.Audio, desc: '问好', ref: 'data:/audio/hello.mp3' },
      ]);
    });
  });

  describe('outboundMarkerMessage（不是她回复的出站文字记进会话历史的写法）', () => {
    const text = { i18n: '@zz/marker', key: 'k', source: '指令列表' };

    it('记成事件标记，只带正文与文字对象；来源、回合 id 与调用 id 由记出站的一方给每条记录补上', () => {
      expect(
        outboundMarkerMessage({
          sessionId: 'zz',
          content: '指令列表',
          text,
          source: 'command',
          turnId: 'turn-1',
          callId: 'call-1',
        }),
      ).toEqual({ role: 'system', kind: 'event-marker', content: '指令列表', metadata: { text } });
      expect(outboundMarkerMessage({ sessionId: 'zz', content: '提示', source: 'system' })).toEqual({
        role: 'system',
        kind: 'event-marker',
        content: '提示',
      });
    });

    it('她的回复与空文字不记', () => {
      expect(outboundMarkerMessage({ sessionId: 'zz', content: '她的回复', source: 'agent' })).toBeUndefined();
      expect(outboundMarkerMessage({ sessionId: 'zz', content: '  ', source: 'command' })).toBeUndefined();
    });
  });
});
