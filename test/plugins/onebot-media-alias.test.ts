import { describe, expect, it } from 'vitest';
import type { MediaService } from '../../packages/api-media/src/index.js';
import {
  lookupDescriptionByUrl,
  rememberLandedAlias,
  stripRkey,
} from '../../packages/plugin-adapter-onebot/src/media-alias.js';
import { DescriptionCache } from '../../packages/plugin-media/src/cache.js';
import { describedBy } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// QQ 媒体直链的 rkey 是访问密钥，定期轮换但不改变文件：引用消息经 get_msg 反查拿到的是换过
// rkey 的另一条串，别名按完整串相等就永远不命中，引用里只留图片占位。契约：登记时同时登记剥掉
// rkey 的键，查询时先原串、再剥 rkey 的键。用 plugin-media 真实的描述缓存验证端到端。
// 各用例用不同 fileid，共用一份缓存。
// ════════════════════════════════════════════════════════════

/** 识图模型的条目 id：描述缓存按它分键 */
const M = 'p/eye';
const descriptions = new DescriptionCache(silentLogger());
const { remember, lookup } = describedBy(descriptions);
const rememberDescriptionAlias = (source: string, landed: string) => descriptions.landed(source, landed);
const media = {
  lookupDescription: (key: string) => lookup(M, key),
  rememberDescriptionAlias,
} as unknown as MediaService;

const qq = (fileid: string, rkey: string) =>
  `https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=${fileid}&rkey=${rkey}&spec=0`;

describe('stripRkey', () => {
  it('只剥 rkey，其余参数与顺序不动；无 rkey / 非 URL 原样返回', () => {
    expect(stripRkey(qq('EhQabc', 'CAQSKAB1'))).toBe(
      'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhQabc&spec=0',
    );
    expect(stripRkey(qq('EhQabc', 'CAQSKAB1'))).toBe(stripRkey(qq('EhQabc', 'CAQSKAB2')));
    expect(stripRkey('https://example.invalid/a.jpg?x=1')).toBe('https://example.invalid/a.jpg?x=1');
    expect(stripRkey('attachments:/s/image.0123456789abcdef.jpg')).toBe('attachments:/s/image.0123456789abcdef.jpg');
  });
});

describe('落盘别名跨 rkey 轮换命中', () => {
  it('按 rkey=1 登记、识别写入落盘键，rkey=2 的引用消息查得到同一条描述；不同 fileid 不串', () => {
    const a = qq('EhQcat', 'CAQSKAB1');
    const landed = 'attachments:/onebot_1_group_2/image.0123456789abcdef.jpg';
    rememberLandedAlias(media, a, landed);
    remember(M, a, '一只猫');
    expect(lookup(M, landed)).toBe('一只猫');
    expect(lookupDescriptionByUrl(media, qq('EhQcat', 'CAQSKAB2')), 'rkey 轮换后仍应命中').toBe('一只猫');
    expect(lookupDescriptionByUrl(media, a)).toBe('一只猫');
    expect(
      lookupDescriptionByUrl(media, qq('EhQdog', 'CAQSKAB9')),
      '不同 fileid 不得因剥 rkey 串成同一张图',
    ).toBeNull();
  });

  it('按会话查：两次查询都带上会话，查到的是这个会话的识图模型写的描述', () => {
    const sessions = {
      lookupDescription: (key: string, sessionId?: string) =>
        lookup(sessionId === 'onebot_1_group_3' ? 'p/other' : M, key),
      rememberDescriptionAlias,
    } as unknown as MediaService;
    const a = qq('EhQown', 'CAQSKAB1');
    rememberLandedAlias(sessions, a, 'attachments:/onebot_1_group_3/image.1111111111111111.jpg');
    remember('p/other', a, '这个会话的模型写的');
    expect(lookupDescriptionByUrl(sessions, a, 'onebot_1_group_3')).toBe('这个会话的模型写的');
    expect(lookupDescriptionByUrl(sessions, qq('EhQown', 'CAQSKAB2'), 'onebot_1_group_3')).toBe('这个会话的模型写的');
    expect(lookupDescriptionByUrl(sessions, a)).toBeNull();
    // 没有 rkey 的网址只查原串一次
    const plain = 'https://example.invalid/pic/own.jpg';
    rememberDescriptionAlias(plain, 'attachments:/onebot_1_group_3/image.2222222222222222.jpg');
    remember('p/other', plain, '原串只查一次');
    expect(lookupDescriptionByUrl(sessions, plain, 'onebot_1_group_3')).toBe('原串只查一次');
  });

  it('先查原串：只登记过原串的仍命中；换了 rkey 则不命中', () => {
    const raw = 'https://example.invalid/pic/only-raw.jpg?rkey=k1';
    rememberDescriptionAlias(raw, 'attachments:/onebot_1_group_2/image.3333333333333333.jpg');
    remember(M, raw, '原串条目');
    expect(lookupDescriptionByUrl(media, raw)).toBe('原串条目');
    expect(lookupDescriptionByUrl(media, 'https://example.invalid/pic/only-raw.jpg?rkey=k2')).toBeNull();
  });

  it('会话私有描述（带对话语境）不经 URL 路径复用——rkey 归一不改变这一边界', () => {
    const a = qq('EhQctx', 'CAQSKAB1');
    const landed = 'attachments:/onebot_1_group_2/image.fedcba9876543210.jpg';
    rememberLandedAlias(media, a, landed);
    remember(M, a, '带语境的描述', 'onebot:1:group:2');
    expect(lookupDescriptionByUrl(media, a)).toBeNull();
    expect(lookupDescriptionByUrl(media, qq('EhQctx', 'CAQSKAB2'))).toBeNull();
  });

  it('非 http 来源不登记；无 rkey 的 URL 只登记一条', () => {
    const calls: string[] = [];
    const spy = { rememberDescriptionAlias: (s: string) => calls.push(s) } as unknown as MediaService;
    rememberLandedAlias(spy, 'data:image/png;base64,AAAA', 'attachments:/s/image.0123456789abcdef.png');
    expect(calls).toEqual([]);
    rememberLandedAlias(spy, 'https://example.invalid/p.jpg', 'attachments:/s/image.0123456789abcdef.jpg');
    expect(calls).toEqual(['https://example.invalid/p.jpg']);
    rememberLandedAlias(spy, qq('EhQtwo', 'CAQSKAB1'), 'attachments:/s/image.0123456789abcdef.jpg');
    expect(calls.slice(1)).toEqual([qq('EhQtwo', 'CAQSKAB1'), stripRkey(qq('EhQtwo', 'CAQSKAB1'))]);
  });

  it('media 未装即跳过：不抛（调用点在 try 内，抛出会连带丢掉已落盘的 ref）', () => {
    expect(() =>
      rememberLandedAlias(undefined, qq('EhQnone', 'CAQSKAB1'), 'attachments:/s/image.0123456789abcdef.jpg'),
    ).not.toThrow();
  });
});
