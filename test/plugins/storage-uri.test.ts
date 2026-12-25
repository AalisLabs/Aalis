import { describe, expect, it } from 'vitest';
import {
  canIssueFileHandle,
  isStorageUri,
  isWebUrl,
  storageRootOf,
  toStorageUri,
  withoutLocations,
} from '../../packages/api-storage/src/index.js';
import { defineTexts, resolveText, type TextRef, textOf } from '../../packages/schema-i18n/src/index.js';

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
      'zz-private://abc',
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
    // 一个反斜杠开头的不是共享目录
    expect(toStorageUri('\\foo')).toBe('data:/\\foo');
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
    ['\\\\nas\\share\\personas', 'data:/personas'],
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
    expect(error.message).toBe(`这里要写 storage URI（<根名>:/<路径>，如 ${example}），不能写本机路径「${input}」`);
    expect(resolveText(textOf(error) as TextRef, ['en'])).toBe(
      `Enter a storage URI here (<root>:/<path>, e.g. ${example}), not a local path “${input}”`,
    );
  });
});

describe('withoutLocations', () => {
  it.each([
    // 网址：到空白、引号、尖括号、圆括号、中文标点为止，留主机名
    ['取 https://img.invalid/a/b.png?rkey=SIGNED 没成', '取 img.invalid 没成'],
    ['取 https://img.invalid/a?m=1,2;n:3&rkey=SIGNED 没成', '取 img.invalid 没成'],
    ['includes credentials: http://zz:s3cret@192.0.2.1/a.png', 'includes credentials: 192.0.2.1'],
    ['HTTPS://img.invalid:99999/a?rkey=SIGNED 不是网址', '… 不是网址'],
    ['请求 https://a.invalid/x?q=test，返回 404', '请求 a.invalid，返回 404'],
    ['取 https://a.invalid/x?k=1，https://b.invalid/y?k=2 失败', '取 a.invalid，b.invalid 失败'],
    ['取 https://a.invalid/x?k=1 https://b.invalid/y?k=2 失败', '取 a.invalid b.invalid 失败'],
    ['错误 "https://a.invalid/abc"', '错误 "a.invalid"'],
    ["取 'https://a.invalid/x?k=1' 与 `https://b.invalid/y` 失败", "取 'a.invalid' 与 `b.invalid` 失败"],
    ['<a href=https://a.invalid/x?k=1>(https://b.invalid/y)</a>', '<a href=a.invalid>(b.invalid)</a>'],
    ['<b>https://a.invalid/x?k=1</b>', '<b>a.invalid</b>'],
    ['https://a.invalid/x?k=1（返回 404）与 https://[::1]:80/x?k=1', 'a.invalid（返回 404）与 [::1]'],
    ["https://a.invalid/it's(1).png?rkey=SIGNED 没成", 'a.invalid 没成'],
    ['https://a.invalid/x?k=1(404) 没成', 'a.invalid(404) 没成'],
    // 本机绝对路径：什么文字都认，留末段
    ['spawn /Users/zz/bin/whisper-cli ENOENT', 'spawn whisper-cli ENOENT'],
    ['spawn /模型/小型/whisper-cli ENOENT', 'spawn whisper-cli ENOENT'],
    ['spawn /Users/zz/Library/Application Support/a/b.bin ENOENT', 'spawn b.bin ENOENT'],
    ['C:\\Users\\zz yy\\a.wav 转成 /Users/zz/b.wav 没成，第 1/2 步', 'a.wav 转成 b.wav 没成，第 1/2 步'],
    ['/zz/tmp/audio.bin: Invalid data', 'audio.bin: Invalid data'],
    ['找不到：/zz/资料(1)/b.bin（/zz/c/d.bin）', '找不到：b.bin（d.bin）'],
    ['/zz/资料（1）/【旧】/b.bin 读不到', 'b.bin 读不到'],
    ['/zz/a(1)b/c(1)?/d(1)&/e(1)=/f(1)%/g(1)#/h(1)-/i.bin 读不到', 'i.bin 读不到'],
    ['/zz/a/b.bin(/zz/c/d.bin).', 'b.bin(d.bin).'],
    ['PATH=/usr/bin:/usr/local/bin，--out=/zz/o.wav;/zz/p.wav,/zz/q.wav', 'PATH=bin:bin，--out=o.wav;p.wav,q.wav'],
    ['at load (/srv/zz/app/index.js:12:3)', 'at load (index.js:12:3)'],
    ['拷 attachments:/甲/a.bin,/zz/c/d.bin 没成', '拷 attachments:/甲/a.bin,d.bin 没成'],
    ['建不出 /srv/zz/cache/', '建不出 cache'],
    ['打开 C:\\资料\\日志\\a.txt 失败', '打开 a.txt 失败'],
    ['C:/zz/a.txt 与 D:\\a.txt', 'a.txt 与 a.txt'],
    ['URI file:///D:/private/a.bin 与 file://D:/private/b.bin', 'URI a.bin 与 b.bin'],
    ['file:///Users/zz/c.mp3 不在', 'c.mp3 不在'],
    ['打开file:///Users/zz/c.mp3 与D:\\zz\\b.exe 失败', '打开c.mp3 与b.exe 失败'],
    // 引号里的：到配对的引号，可以有空格与撇号
    ["ENOENT, open '/Users/zz/App Data/a b.mp3'", "ENOENT, open 'a b.mp3'"],
    ["EACCES: permission denied, open '/srv/zz-private/abc.tmp'", "EACCES: permission denied, open 'abc.tmp'"],
    ["EXDEV: rename '/zz/a b/c' -> '/zz/d e/f'", "EXDEV: rename 'c' -> 'f'"],
    ["open '/srv/O'Brien/voice.wav'", "open 'voice.wav'"],
    ['读不到「/zz/a b/c d.bin」与“/zz/e f/g.bin”、`/zz/h i/j.bin`', '读不到「c d.bin」与“g.bin”、`j.bin`'],
    ['读不到『/zz/a b/c d.bin』与‘/zz/e f/g.bin’', '读不到『c d.bin』与‘g.bin’'],
    ["'/zz/a b/c.wav'打不开", "'c.wav'打不开"],
    ['cannot open "/zz/a b/c d.wav": no such file', 'cannot open "c d.wav": no such file'],
    ["open '/srv/zz '90 '_ d'été/a b.wav'", "open 'a b.wav'"],
    ["tried: '/zz/lib/x.dylib' (no such file), '/usr/x.dylib'", "tried: 'x.dylib' (no such file), 'x.dylib'"],
    ["open 'C:\\Program Files\\zz\\a.mp3'，C:\\zz\\b.exe 不在", "open 'a.mp3'，b.exe 不在"],
    ["open 'file:///Users/zz/App Data/a b.mp3'", "open 'a b.mp3'"],
    ["open '/Users/zz/bin/whisp", "open 'whisp"],
    ["读 '/zz/a/b.wav 第 1/2 步没成\n'x' 也没成", "读 'b.wav 第 1/2 步没成\n'x' 也没成"],
    ["open '/srv/O'Brien/whisp", "open 'whisp"],
    // Windows 的共享目录
    ["EACCES, open '\\\\nas\\my share\\a b.tmp'", "EACCES, open 'a b.tmp'"],
    ['读 \\\\nas\\share\\资料(1)\\a.tmp 没成', '读 a.tmp 没成'],
    // 别的分隔后面的，与紧跟着冒号的
    [
      '[/srv/zz/a.js]，{/srv/zz/b.js}，</srv/zz/c.js>/srv/zz/d.js，a|/srv/zz/e.sh',
      '[a.js]，{b.js}，<c.js>d.js，a|e.sh',
    ],
    ['ENOENT:/srv/zz/a.bin，file:/srv/zz/b.bin，\\d=/srv/zz/c.bin', 'ENOENT:a.bin，file:b.bin，\\d=c.bin'],
  ])('网址只留主机名，本机绝对路径只留末段（%s）', (text, shown) => {
    expect(withoutLocations(text)).toBe(shown);
  });

  it.each([
    "存储地址 data:/images/a/b.png 与 'data:/images/a/b.png' 读不到",
    '打开 attachments:/会话/2026/a.bin',
    'workspace:/资料(1)/a/b.txt 与「workspace:/甲/乙.txt」',
    '相对的 ./a/b、a/b/c、../a/b、~/a/b、a_/b/c 与 a\\b/c',
    '相对路径 目录/sub/file.txt、cafe\u0301/a/b、a//b/c 与 a\\/b/c',
    // 相对路径与存储地址里，一层的名字以右括号、符号结尾
    "open '资料(1)/a/b.txt'、资料（1）/a/b、[slug]/a/b、C++/a/b、100%/a/b、😀/a/b、@/a/b 与 a\\\\b\\\\c",
    'workspace:/New Folder (2)/sub/a.mp3',
    '“甲”/a/b、‘乙’/a/b 与 \\w+\\d+',
    // 中文紧挨着的绝对路径与上一行分不开
    '读不到/zz/a/b.bin',
    '别的网址 ws://img.invalid/a/b，注册表 HKLM:\\Software\\zz',
    '日期 12/25/2026，类型 image/png，读/写/执行，甲 / 乙 / 丙',
    "it's /x",
    '指令 /stop、/clear/ 与 C:\\',
  ])('相对路径、存储地址、没有目录的照原样（%s）', text => {
    expect(withoutLocations(text)).toBe(text);
  });

  it.each([
    ['https://bad host.invalid/img?rkey=SIGNED', '… 不是网址，…'],
    ['https://a.invalid/a b（1）.png?rkey=SIGNED', 'a.invalid 不是网址，a.invalid'],
    ['/srv/zz private/a b.wav', 'a b.wav 不是网址，a b.wav'],
    ['C:\\zz private\\a b.wav', 'a b.wav 不是网址，a b.wav'],
    ['attachments:/会话 甲/a b.bin', 'attachments:/会话 甲/a b.bin 不是网址，attachments:/会话 甲/a b.bin'],
    ['workspace:/甲 /乙/丙= /丁/b.mp3', 'workspace:/甲 /乙/丙= /丁/b.mp3 不是网址，workspace:/甲 /乙/丙= /丁/b.mp3'],
    ['\\\\nas\\my share\\a b.wav', 'a b.wav 不是网址，a b.wav'],
    ['/stop', '/stop 不是网址，/stop'],
    ['', ' 不是网址，'],
  ])('手里有原始地址的先整个换掉它，里面有空格、标点的也去得全（%s）', (address, shown) => {
    expect(withoutLocations(`${address} 不是网址，${address}`, address)).toBe(shown);
  });

  it('原始地址是 file:// 的，报错里去掉了协议名也认得；报错里的网址比它长一截的，长出来的也去掉', () => {
    for (const address of ['file:///srv/zz a/b.wav', 'FILE:///srv/zz a/b.wav'])
      expect(withoutLocations('读 /srv/zz a/b.wav 没成', address)).toBe('读 b.wav 没成');
    expect(withoutLocations('跳到 https://a.invalid/x2?rkey=SIGNED 没成', 'https://a.invalid/x')).toBe(
      '跳到 a.invalid 没成',
    );
    expect(withoutLocations('取 https://a.invalid/$&?k=1 与 /zz/a/b.bin 没成', 'https://a.invalid/$&?k=1')).toBe(
      '取 a.invalid 与 b.bin 没成',
    );
    expect(withoutLocations("open 'file:///srv/zz a/b.wav.tmp'，/zz/c/d.bin", '/srv/zz a/b.wav')).toBe(
      "open 'b.wav.tmp'，d.bin",
    );
    expect(withoutLocations('读 file:///srv/zz a/b.wav 没成', '/srv/zz a')).toBe('读 b.wav 没成');
    // 盘符前面的那道斜杠是协议的写法，不是路径里的
    for (const address of ['C:/zz a/b.wav', 'file:///C:/zz a/b.wav'])
      for (const shown of ['C:/zz a/b.wav', 'file:///C:/zz a/b.wav', 'file://C:/zz a/b.wav'])
        expect(withoutLocations(`读 ${shown} 没成`, address), `${address} ${shown}`).toBe('读 b.wav 没成');
    expect(withoutLocations('读 /zz/a/b.bin 没成', '/zz')).toBe('读 b.bin 没成');
    expect(withoutLocations('读不到/zz/a/b.bin', '/zz/a/b.bin')).toBe('读不到b.bin');
    expect(withoutLocations('读 a/b/c 没成', '/')).toBe('读 a/b/c 没成');
    expect(withoutLocations('读 /zz/a/b.bin 没成', `data:image/png;base64,${'/A'.repeat(5_000_000)}`)).toBe(
      '读 b.bin 没成',
    );
  });

  it('手里有几个地址的都认；后面接着的，网址算到空白为止，路径到逗号这类分隔为止', () => {
    const [url, dir] = ['https://a.invalid/x y', '/srv/zz a'];
    expect(withoutLocations(`取 ${url}?m=1,2;n:3 存到 ${dir}/b.wav,${dir}/c.wav: 没成`, url, dir)).toBe(
      '取 a.invalid 存到 b.wav,c.wav: 没成',
    );
  });

  it('文字对象里没有要去的照原样交回，照旧可译；有的交回去掉之后的原文', () => {
    const t = defineTexts({ ns: 'test/without-locations', language: 'zh-CN', source: { failed: '取 {url} 没成' } });
    const plain = t('failed', { url: 'img.invalid' });
    expect(withoutLocations(plain)).toBe(plain);
    expect(withoutLocations(t('failed', { url: 'https://img.invalid/a?rkey=SIGNED' }))).toBe('取 img.invalid 没成');
  });

  // 每一种都是从每个起点往后找、找不到就重来的写法会按长度的平方变慢的：二十万字要几十秒
  it.each([
    ['一长串字母', 'a'],
    ['没配上的引号', "'/zz/a "],
    ['没配上的直角引号', '「/zz/a '],
    ['几种没配上的引号', '\'/zz/a "/zz/b 「/zz/c '],
    ['撇号', "'/zz/a'b"],
    ['一串斜杠', '/'],
    ['一串左括号', '/zz(('],
    ['一串网址', 'https://a.invalid/x?q=test，返回404\n'],
    ['一串盘符', 'c:/'],
    ['一串带空格的路径', ' a=/'],
  ])('二十万字的报错当场处理完（%s）', (_what, unit) => {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    const start = performance.now();
    withoutLocations(text);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
