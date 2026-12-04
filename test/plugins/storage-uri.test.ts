import { describe, expect, it } from 'vitest';
import {
  canIssueFileHandle,
  isStorageUri,
  isWebUrl,
  storageRootOf,
  toStorageUri,
} from '../../packages/api-storage/src/index.js';
import { resolveText, type TextRef, textOf } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// storage URI 权威文法（isStorageUri / storageRootOf）—— 收口 onebot/media/asr 6 处重抄。
// 关键：data:/（storage 根 data）vs data:<mime>;base64,（标准 data-URI）必须分清，
// 否则真 data:/ 附件被误当 data-URI → 解码失败返回 null（旧 blind-spot）。
// ════════════════════════════════════════════════════════════

describe('isStorageUri', () => {
  it('storage URI（<root>:/path）→ true', () => {
    expect(isStorageUri('data:/images/x.jpg')).toBe(true);
    expect(isStorageUri('workspace:/notes.md')).toBe(true);
    expect(isStorageUri('tmp:/build/out')).toBe(true);
    expect(isStorageUri('pluginData:/file-reader/a.json')).toBe(true);
    expect(isStorageUri('share:/x')).toBe(true); // 任意自定义根名
  });

  it('data: 歧义：data:/（storage）vs data:<mime>;base64,（data-URI）', () => {
    expect(isStorageUri('data:/images/x.jpg')).toBe(true); // 冒号后紧跟 / → storage
    expect(isStorageUri('data:image/png;base64,iVBORw0KGgo=')).toBe(false); // 冒号后 MIME → data-URI
    expect(isStorageUri('data:text/plain;base64,QQ==')).toBe(false);
  });

  it('保留 scheme（http/https/file）→ false', () => {
    expect(isStorageUri('http://h/x')).toBe(false);
    expect(isStorageUri('https://gchat.qpic.cn/x.jpg')).toBe(false);
    expect(isStorageUri('file:///etc/passwd')).toBe(false);
  });

  it('裸路径 / 非 <root>:/ 形态 → false', () => {
    expect(isStorageUri('/abs/path')).toBe(false);
    expect(isStorageUri('relative/path.txt')).toBe(false);
    expect(isStorageUri('data:image/png')).toBe(false); // 无 :/ 也无 base64
    expect(isStorageUri('justtext')).toBe(false);
    expect(isStorageUri('')).toBe(false);
  });
});

describe('isWebUrl', () => {
  it('http://、https:// 开头的是网址，协议名不分大小写', () => {
    for (const url of ['http://h/x', 'https://gchat.qpic.cn/x.jpg', 'HTTPS://h/x', 'Http://h/x']) {
      expect(isWebUrl(url), url).toBe(true);
    }
  });

  it('存储地址、data URI、file://、别的协议与带前导空白的不是', () => {
    for (const s of [
      'data:/images/x.jpg',
      'data:image/png;base64,QQ==',
      'file:///x',
      'ftp://h/x',
      'http:/h',
      ' https://h/x',
      '',
    ]) {
      expect(isWebUrl(s), s).toBe(false);
    }
  });
});

describe('storageRootOf', () => {
  it('取根名：根在固定的根表里', () => {
    expect(storageRootOf('data:/images/x.jpg')).toBe('data');
    expect(storageRootOf('workspace:/a/b')).toBe('workspace');
    expect(storageRootOf('pluginData:/x')).toBe('pluginData');
  });
  it('不是存储地址、形似存储地址而根不在表里的交回 undefined', () => {
    for (const value of [
      '/abs',
      'justtext',
      'https://h/x',
      'data:image/png;base64,AA',
      'aalis-file://abc',
      'host:/etc',
    ]) {
      expect(storageRootOf(value), value).toBeUndefined();
    }
  });
});

describe('canIssueFileHandle', () => {
  it('data、pluginData、logs 里的不签发，其余根里的签发；不是存储地址的不签发', () => {
    for (const uri of [
      'workspace:/a.pdf',
      'tmp:/b.png',
      'cache:/c',
      'places:/d',
      'self:/skills/e.md',
      'attachments:/s/a.0123456789abcdef.pdf',
    ]) {
      expect(canIssueFileHandle(uri), uri).toBe(true);
    }
    for (const uri of [
      'data:/files/a.pdf',
      'pluginData:/x/y',
      'logs:/aalis.log',
      'host:/etc/passwd',
      'https://h/a.pdf',
    ]) {
      expect(canIssueFileHandle(uri), uri).toBe(false);
    }
  });
});

describe('toStorageUri（配置路径归一）', () => {
  it('已是 URI → 原样', () => {
    expect(toStorageUri('data:/x')).toBe('data:/x');
    expect(toStorageUri('workspace:/a/b')).toBe('workspace:/a/b');
    // 两个字符起的根名不当盘符
    expect(toStorageUri('ws:/a')).toBe('ws:/a');
  });
  it('多段 foo/bar → foo:/bar（首段当根）', () => {
    expect(toStorageUri('data/personas')).toBe('data:/personas');
    expect(toStorageUri('logs/x.log')).toBe('logs:/x.log');
  });
  it('单段裸名 → fallbackRoot:/name（默认 data，不把裸名当根名）', () => {
    expect(toStorageUri('aalis.db')).toBe('data:/aalis.db');
    expect(toStorageUri('lancedb')).toBe('data:/lancedb');
    expect(toStorageUri('foo', 'workspace')).toBe('workspace:/foo');
  });
  it('去前导 ./', () => {
    expect(toStorageUri('./data/x')).toBe('data:/x');
  });
  // 本机路径的首段曾被当成根名（/private/tmp/a.db → private:/tmp/a.db，~/a.db → ~:/a.db），激活时报「未知存储根」并带整段堆栈
  it.each([
    ['/private/tmp/x/aalis.db', 'data:/aalis.db'],
    ['/data/x', 'data:/x'],
    ['C:\\Users\\me\\personas\\', 'data:/personas'],
    ['C:/aalis/lancedb', 'data:/lancedb'],
    ['d:/tmp/x', 'data:/x'],
    ['~/aalis.db', 'data:/aalis.db'],
    ['~\\aalis\\lancedb', 'data:/lancedb'],
  ])('本机路径 %s：抛配置错误（不带堆栈），写明要填 storage URI 并以 %s 为例；en 读者读到英文', (input, example) => {
    let thrown: unknown;
    try {
      toStorageUri(input);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.name).toBe('ConfigError');
    expect(error.stack).toBeUndefined();
    expect(error.message).toBe(`这里要写 storage URI（<根名>:/<路径>，如 ${example}），不能写本机路径 "${input}"`);
    expect(resolveText(textOf(error) as TextRef, ['en'])).toBe(
      `Enter a storage URI here (<root>:/<path>, e.g. ${example}), not a local path “${input}”`,
    );
  });
});
