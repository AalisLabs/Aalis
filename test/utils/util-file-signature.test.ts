import { describe, expect, it } from 'vitest';
import {
  checkMediaHead,
  completeImageSize,
  decodeUtf8Text,
  detectDocumentFormat,
  detectMediaFormat,
  displayedImageSize,
  isAnimatedImage,
  type MediaKind,
} from '../../packages/util-file-signature/src/index.js';
import {
  ascii,
  be32,
  bytes,
  chunk,
  FAKE_SQLITE,
  FAKE_TOKEN,
  FAKE_YAML,
  gif,
  jpeg,
  le32,
  minimalDocx,
  png,
  riffChunk,
  segment,
  sizedPng,
  sof0,
  storedZip,
  webp,
} from '../fixtures/file-heads.js';

// ════════════════════════════════════════════════════════════
// 按文件内容认定文件类型：媒体看文件头，文档、文本与动图看整份字节。扩展名、Content-Type 与 data URL 里写的类型都不看。
// 全部用手搓的最小字节（test/fixtures/file-heads.ts），内容为占位符。
// ════════════════════════════════════════════════════════════

/** ISO 基础媒体文件的 ftyp 盒：主品牌、次版本 0、兼容品牌表。 */
const ftyp = (major: string, ...compatible: string[]) =>
  bytes(be32(16 + 4 * compatible.length), 'ftyp', major, [0, 0, 0, 0], ...compatible);
/** EBML 头：版本字段后接 DocType（0x4282 + 一字节长度 + 名字）。 */
const ebml = (docType: string) =>
  bytes(
    [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01],
    [0x42, 0x82, 0x80 | docType.length],
    docType,
  );

/** 各格式的最小合法文件头，与判定出的扩展名、MIME。 */
const HEADS: Array<[format: string, kind: MediaKind, ext: string, mime: string, head: Uint8Array]> = [
  ['PNG', 'image', 'png', 'image/png', bytes([0x89], 'PNG\r\n', [0x1a, 0x0a], be32(13), 'IHDR')],
  ['JPEG', 'image', 'jpg', 'image/jpeg', bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF', [0])],
  ['GIF', 'image', 'gif', 'image/gif', bytes('GIF89a', [1, 0, 1, 0, 0])],
  ['GIF', 'image', 'gif', 'image/gif', bytes('GIF87a', [1, 0, 1, 0, 0])],
  ['WebP', 'image', 'webp', 'image/webp', bytes('RIFF', le32(26), 'WEBP', 'VP8 ')],
  ['BMP', 'image', 'bmp', 'image/bmp', bytes('BM', le32(58), [0, 0, 0, 0], le32(54), le32(40))],
  ['AVIF', 'image', 'avif', 'image/avif', ftyp('avif', 'avif', 'mif1', 'miaf', 'MA1B')],
  ['AVIF', 'image', 'avif', 'image/avif', ftyp('mif1', 'mif1', 'avif', 'miaf')],
  ['HEIC', 'image', 'heic', 'image/heic', ftyp('heic', 'mif1', 'heic')],
  ['MP3', 'audio', 'mp3', 'audio/mpeg', bytes('ID3', [4, 0, 0, 0, 0, 0, 0])],
  ['MP3', 'audio', 'mp3', 'audio/mpeg', bytes([0xff, 0xfb, 0x90, 0x64])],
  ['MP3', 'audio', 'mp3', 'audio/mpeg', bytes([0xff, 0xf3, 0x48, 0xc4])],
  ['WAV', 'audio', 'wav', 'audio/wav', bytes('RIFF', le32(36), 'WAVE', 'fmt ')],
  ['OGG', 'audio', 'ogg', 'audio/ogg', bytes('OggS', [0, 2], [0, 0, 0, 0, 0, 0, 0, 0])],
  ['FLAC', 'audio', 'flac', 'audio/flac', bytes('fLaC', [0, 0, 0, 0x22])],
  ['AMR', 'audio', 'amr', 'audio/amr', bytes('#!AMR\n', [0x3c])],
  ['AMR', 'audio', 'amr', 'audio/amr', bytes('#!AMR-WB\n', [0x04])],
  ['SILK', 'audio', 'silk', 'audio/silk', bytes([0x02], '#!SILK_V3', [0x14, 0x00])],
  ['SILK', 'audio', 'silk', 'audio/silk', bytes('#!SILK_V3', [0x14, 0x00])],
  ['M4A', 'audio', 'm4a', 'audio/mp4', ftyp('M4A ', 'M4A ', 'mp42', 'isom')],
  ['MP4', 'video', 'mp4', 'video/mp4', ftyp('isom', 'isom', 'iso2', 'avc1', 'mp41')],
  ['MP4', 'video', 'mp4', 'video/mp4', ftyp('mp42', 'mp42', 'isom')],
  // iTunes 的 M4V 把 'M4A ' 列进兼容品牌：只看主品牌，仍是视频
  ['MP4', 'video', 'mp4', 'video/mp4', ftyp('M4V ', 'M4V ', 'M4A ', 'mp42', 'isom')],
  ['MOV', 'video', 'mov', 'video/quicktime', ftyp('qt  ', 'qt  ')],
  ['WebM', 'video', 'webm', 'video/webm', ebml('webm')],
  ['MKV', 'video', 'mkv', 'video/x-matroska', ebml('matroska')],
  ['AVI', 'video', 'avi', 'video/x-msvideo', bytes('RIFF', le32(4096), 'AVI ', 'LIST')],
];

const OTHER_KIND: Record<MediaKind, MediaKind> = { image: 'audio', audio: 'video', video: 'image' };

describe('detectMediaFormat 与 checkMediaHead：按文件头认媒体', () => {
  it.each(HEADS)('%s 按 %s 放行', (_format, kind, _ext, _mime, head) => {
    expect(checkMediaHead(head, kind)).toBeNull();
  });

  it.each(HEADS)('detectMediaFormat 认出 %s（%s），扩展名 %s、MIME %s', (format, kind, ext, mime, head) => {
    expect(detectMediaFormat(head)).toEqual({ kind, format, ext, mime });
  });

  it.each(HEADS)('%s 按别的 kind 发送：说出检测到的格式并指向正确的 kind', (format, kind, _ext, _mime, head) => {
    const message = checkMediaHead(head, OTHER_KIND[kind]);
    expect(message).toContain(`文件是 ${format} `);
    expect(message).toContain(`kind=${kind}`);
  });

  it.each([
    ['YAML 配置', bytes(FAKE_YAML)],
    ['令牌文本', bytes(FAKE_TOKEN)],
    ['SQLite 库', FAKE_SQLITE],
    ['JSON', bytes('{"users":[]}')],
    ['空文件', new Uint8Array(0)],
    ['以 BM 开头的文本', bytes('BMW owners, placeholder list\n')],
    ['以 ID3 开头的文本', bytes('ID3 tag notes\n')],
    ['以 #!AMR 开头但魔数不全的文本', bytes('#!AMRS notes\n')],
    ['AAC ADTS 帧（Layer 位为 00，不是 MP3）', bytes([0xff, 0xf1, 0x50, 0x80])],
    ['MPEG 帧同步但版本位为保留值', bytes([0xff, 0xeb, 0x90, 0x64])],
    ['MPEG Layer II 帧（不是 MP3）', bytes([0xff, 0xfd, 0x90, 0x64])],
    ['MPEG 帧但码率索引为保留值 1111', bytes([0xff, 0xfb, 0xf0, 0x64])],
    ['MPEG 帧但采样率索引为保留值 11', bytes([0xff, 0xfb, 0x9c, 0x64])],
    ['OggS 但结构版本不为 0', bytes('OggS', [1, 2], [0, 0, 0, 0, 0, 0, 0, 0])],
    ['FFD8 后不是标记', bytes([0xff, 0xd8, 0x00, 0x10])],
    ['PNG 签名不全', bytes([0x89], 'PNG', [0, 0, 0, 0])],
    ['GIF 版本不认识', bytes('GIF88a', [1, 0, 1, 0, 0])],
    ['以 fL 开头的文本', bytes('fLoat notes\n')],
    ['EBML 头但 DocType 不认识', ebml('other')],
    ['RIFF 但形式类型不认识', bytes('RIFF', le32(4), 'XXXX')],
  ])('%s：不是受支持的媒体，三种 kind 都拒', (_label, head) => {
    expect(checkMediaHead(head, 'image')).toBe(
      '文件不是受支持的图片格式（PNG、JPEG、GIF、WebP、BMP、AVIF、HEIC），不能按 image 发送',
    );
    expect(checkMediaHead(head, 'audio')).toBe(
      '文件不是受支持的音频格式（MP3、WAV、OGG、FLAC、AMR、SILK、M4A），不能按 audio 发送',
    );
    expect(checkMediaHead(head, 'video')).toBe(
      '文件不是受支持的视频格式（MP4、MOV、WebM、MKV、AVI），不能按 video 发送',
    );
    expect(detectMediaFormat(head)).toBeNull();
  });
});

describe('detectDocumentFormat：按内容认文档', () => {
  it('%PDF- 开头的是 PDF', () => {
    expect(detectDocumentFormat(bytes('%PDF-1.7\n%占位\n'))).toBe('PDF');
  });

  it('ZIP 里有 word/document.xml 条目的是 DOCX', () => {
    expect(detectDocumentFormat(storedZip({ '[Content_Types].xml': '', 'word/document.xml': '' }))).toBe('DOCX');
  });

  // 有的 Word 网页版与文档库存出来的，主文档带个序号
  it.each(['word/document2.xml', 'word/document12.xml'])('主文档叫 %s 的也是 DOCX', name => {
    expect(detectDocumentFormat(storedZip({ '[Content_Types].xml': '', [name]: '' }))).toBe('DOCX');
  });

  it('复合文档魔数（旧版 doc、xls、ppt）是 OLE', () => {
    expect(detectDocumentFormat(bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], [0, 0, 0, 0]))).toBe('OLE');
  });

  it.each([
    ['没有 word/document.xml 的 ZIP（如 xlsx）', storedZip({ '[Content_Types].xml': '', 'xl/workbook.xml': '' })],
    ['条目名只有开头是 word/document.xml 的 ZIP', storedZip({ 'word/document.xml.bak': '' })],
    ['条目名只有结尾是 word/document.xml 的 ZIP', storedZip({ '备份/word/document.xml': '' })],
    ['只有 word/documentA.xml 的 ZIP', storedZip({ 'word/documentA.xml': '' })],
    ['不是 ZIP、正文里写着 word/document.xml 的文本', bytes('see word/document.xml\n')],
    ['PDF 魔数不全', bytes('%PD')],
    ['空文件', new Uint8Array(0)],
    ['PNG', HEADS[0][4]],
  ])('%s：不是文档', (_label, data) => {
    expect(detectDocumentFormat(data)).toBeNull();
  });
});

/** ZIP64 的目录结束记录与定位记录，另把末尾 22 字节的目录结束记录里的条目数、大小与偏移写成「见 ZIP64」的全 1 */
function zip64(zip: Buffer): Buffer {
  const body = zip.subarray(0, -22);
  const end = Buffer.from(zip.subarray(-22));
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeBigUInt64LE(BigInt(end.readUInt16LE(8)), 24);
  record.writeBigUInt64LE(BigInt(end.readUInt16LE(10)), 32);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(12)), 40);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(16)), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(body.length), 8);
  locator.writeUInt32LE(1, 16);
  end.fill(0xff, 8, 20);
  return Buffer.concat([body, record, locator, end]);
}

/** 整个压缩包的注释：长度记在最后两字节，注释接在后面 */
function commented(zip: Buffer, comment: string): Buffer {
  const out = Buffer.concat([zip, Buffer.from(comment)]);
  out.writeUInt16LE(Buffer.byteLength(comment), zip.length - 2);
  return out;
}

/** 目录的位置：记在末尾 22 字节的目录结束记录里 */
const directoryOf = (zip: Buffer) => zip.readUInt32LE(zip.length - 6);

/** 目录里第一条带 6 字节扩展字段与 2 字节注释 */
function annotatedFirst(zip: Buffer): Buffer {
  const at = directoryOf(zip);
  const nameEnd = at + 46 + zip.readUInt16LE(at + 28);
  const out = Buffer.concat([zip.subarray(0, nameEnd), Buffer.alloc(8), zip.subarray(nameEnd)]);
  out.writeUInt16LE(6, at + 30);
  out.writeUInt16LE(2, at + 32);
  out.writeUInt32LE(zip.readUInt32LE(zip.length - 10) + 8, out.length - 10);
  return out;
}

/** 改写 zip 里 at 处的 4 字节，不动原来的 */
function patched(zip: Buffer, at: number, value: number): Buffer {
  const out = Buffer.from(zip);
  out.writeUInt32LE(value, at);
  return out;
}

describe('ZIP 按末尾的中央目录找条目', () => {
  const docx = minimalDocx(['正文']);

  it('不压缩的压缩包里装着一份 DOCX：不是 DOCX', () => {
    expect(detectDocumentFormat(storedZip({ '说明.txt': '文字', '报告.docx': docx, 'z.txt': '' }))).toBeNull();
    expect(detectDocumentFormat(commented(storedZip({ '报告.docx': docx }), 'word/document.xml'))).toBeNull();
  });

  it('正文在五千个条目之后的 DOCX 认得出', () => {
    const others = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`word/media/${i}.png`, '']));
    expect(detectDocumentFormat(storedZip({ ...others, 'word/document.xml': '' }))).toBe('DOCX');
  });

  it.each([
    ['带注释，注释是最长的 65535 字节', commented(docx, 'x'.repeat(65535))],
    ['目录写成 ZIP64', zip64(docx)],
    ['目录写成 ZIP64 又带注释', commented(zip64(docx), '注释')],
    ['目录里前面的条目带扩展字段与注释', annotatedFirst(docx)],
    ['里面又嵌着一份不压缩的 DOCX', storedZip({ 'word/document.xml': '', 'word/embeddings/内嵌.docx': docx })],
  ])('%s的 DOCX 认得出', (_label, zip) => {
    expect(detectDocumentFormat(zip)).toBe('DOCX');
  });

  // 没有目录结束记录的，不拿别处的字节当目录的位置：第二份在那些字节上恰好写着目录的位置
  it.each([
    ['末尾缺了目录结束记录', docx.subarray(0, -22)],
    ['末尾缺了目录结束记录、开头的字节恰好像目录的位置', patched(docx, 15, directoryOf(docx)).subarray(0, -22)],
    ['只剩开头四字节', docx.subarray(0, 4)],
    ['开头不是本地文件头', patched(docx, 0, 0)],
    ['目录的位置写到文件之外', patched(docx, docx.length - 6, 0xfffffff0)],
  ])('%s：不是 DOCX', (_label, zip) => {
    expect(detectDocumentFormat(zip)).toBeNull();
  });

  it('目录的位置上不是目录的条目：不拿那里的字节当条目，不是 DOCX', () => {
    const lookalike = Buffer.concat([Buffer.alloc(46), Buffer.from('word/document.xml')]);
    lookalike.writeUInt16LE('word/document.xml'.length, 28);
    const zip = storedZip({ 'a.bin': lookalike });
    expect(detectDocumentFormat(patched(zip, zip.length - 6, zip.indexOf(lookalike)))).toBeNull();
  });
});

describe('decodeUtf8Text：只认 UTF-8 文本', () => {
  it('合法的 UTF-8 返回原文，去掉开头的 BOM', () => {
    expect(decodeUtf8Text(bytes('const a = 1;'))).toBe('const a = 1;');
    expect(decodeUtf8Text(new TextEncoder().encode('中文'))).toBe('中文');
    expect(decodeUtf8Text(bytes([0xef, 0xbb, 0xbf], 'a'))).toBe('a');
  });

  it('GBK 编码的中文与含 NUL 的字节不是文本', () => {
    // 「中文」的 GBK 编码
    expect(decodeUtf8Text(bytes([0xd6, 0xd0, 0xce, 0xc4]))).toBeNull();
    expect(decodeUtf8Text(bytes('a', [0], 'b'))).toBeNull();
  });
});

describe('isAnimatedImage：多帧的 GIF、APNG 与动态 WebP', () => {
  it.each([
    ['两帧 GIF', gif(2)],
    ['IDAT 之前有 acTL 的 PNG（APNG）', png(chunk('acTL', [...be32(2), ...be32(0)]), chunk('IDAT', [0]))],
    ['VP8X 带动画位的 WebP', webp(riffChunk('VP8X', [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]))],
    [
      '带 ANIM 块的 WebP',
      webp(riffChunk('VP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), riffChunk('ANIM', [0, 0, 0, 0, 0, 0])),
    ],
  ])('%s 是动图', (_label, data) => {
    expect(isAnimatedImage(data)).toBe(true);
  });

  it.each([
    ['单帧 GIF', gif(1)],
    ['普通 PNG', png(chunk('IDAT', [0]))],
    ['acTL 在 IDAT 之后的 PNG', png(chunk('IDAT', [0]), chunk('acTL', [...be32(2), ...be32(0)]))],
    ['不带动画位的 WebP', webp(riffChunk('VP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), riffChunk('VP8 ', [0, 0]))],
    ['JPEG', HEADS[1][4]],
    ['空文件', new Uint8Array(0)],
  ])('%s 不是动图', (_label, data) => {
    expect(isAnimatedImage(data)).toBe(false);
  });
});

/** 小端 16 位与 24 位 */
const le16 = (n: number) => [n & 0xff, n >> 8];
const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, n >> 16];
/** EXIF 的 APP1：里面带一张 160×120 的缩略图，缩略图自己有帧头与结束标记 */
const EXIF = segment(0xe1, [...ascii('Exif'), 0, 0, ...jpeg(160, 120)]);
/** 熵编码数据里的 FF 都跟着 00 或 RST0 到 RST7，不是标记；结束标记之前有一个填充的 FF */
const STUFFED = bytes(
  [0xff, 0xd8],
  sof0(640, 360),
  segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
  [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd7, 0x78],
  [0xff, 0xff, 0xd9],
);
/** 帧头之后另有编号落在帧头范围里的哈夫曼表（C4）、JPG（C8）与算术编码条件表（CC），宽高不从它们读 */
const NOT_SOF = bytes(
  [0xff, 0xd8],
  sof0(640, 360),
  segment(0xc4, [0, 0x11, 0x22, 0x33, 0x44, 0x55]),
  segment(0xc8, [0, 0x11, 0x22, 0x33, 0x44, 0x55]),
  segment(0xcc, [0, 0x11, 0x22, 0x33, 0x44, 0x55]),
  segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
  [0x12],
  [0xff, 0xd9],
);
/** GIF：没有全局色表，一张 1×1 的图带 2 色的局部色表 */
const LOCAL_TABLE_GIF = bytes(
  'GIF89a',
  [...le16(640), ...le16(360), 0x00, 0, 0],
  [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80],
  [0, 0, 0, 0xff, 0xff, 0xff],
  [0x02, 0x02, 0x44, 0x01, 0x00],
  [0x3b],
);
/** 单帧 GIF，逻辑屏幕写成 width×height */
const sizedGif = (width: number, height: number) => {
  const data = gif(1);
  data.set([...le16(width), ...le16(height)], 6);
  return data;
};
/** 逻辑屏幕写成 width×height 的 GIF，各帧给出左、上、宽、高 */
const framedGif = (width: number, height: number, frames: number[][]) =>
  bytes(
    'GIF89a',
    [...le16(width), ...le16(height), 0x80, 0, 0],
    [0, 0, 0, 0xff, 0xff, 0xff],
    ...frames.map(rect => [0x2c, ...rect.flatMap(le16), 0x00, 0x02, 0x02, 0x44, 0x01, 0x00]),
    [0x3b],
  );
/** 渐进式：两段扫描之间有一个哈夫曼表 */
const PROGRESSIVE = bytes(
  [0xff, 0xd8],
  segment(0xc2, [8, 1, 0x68, 2, 0x80, 1, 1, 0x11, 0]),
  segment(0xda, [1, 1, 0, 0, 0, 0]),
  [0x12],
  segment(0xc4, [0, ...Array(16).fill(0)]),
  segment(0xda, [1, 1, 0, 1, 0x3f, 0]),
  [0x34],
  [0xff, 0xd9],
);

describe('completeImageSize：完整的 PNG、JPEG、GIF、WebP 的宽高', () => {
  it.each([
    ['PNG', sizedPng(640, 360, chunk('IDAT', [0])), 640, 360],
    ['IHDR 写着 12000×12000 的 PNG', sizedPng(12000, 12000), 12000, 12000],
    ['JPEG', jpeg(640, 360), 640, 360],
    ['带 EXIF 的 JPEG：宽高取主图的帧头，不取 APP1 里缩略图的', jpeg(640, 360, EXIF), 640, 360],
    ['熵编码数据里有 FF 00 与 RST、结束标记前有填充的 JPEG', STUFFED, 640, 360],
    ['帧头之后有 DHT、JPG 与 DAC 段的 JPEG', NOT_SOF, 640, 360],
    ['渐进式 JPEG', PROGRESSIVE, 640, 360],
    [
      '扫描之后又有一个帧头的 JPEG：浏览器按第一个画',
      bytes([...jpeg(640, 360).subarray(0, -2)], sof0(1, 1), [0xff, 0xd9]),
      640,
      360,
    ],
    [
      '结束标记之后接着别的数据的 JPEG（动态照片后面的视频）',
      bytes([...jpeg(640, 360)], [...ftyp('mp42', 'isom')]),
      640,
      360,
    ],
    ['GIF', sizedGif(640, 360), 640, 360],
    ['第一帧超出逻辑屏幕的 GIF：浏览器把画布放大到装得下它', framedGif(1, 1, [[40, 10, 600, 350]]), 640, 360],
    ['逻辑屏幕写 0 的 GIF：取第一帧的', framedGif(0, 0, [[0, 0, 640, 360]]), 640, 360],
    [
      '后面的帧超出画布的 GIF：超出的不画，画布不变',
      framedGif(640, 360, [
        [0, 0, 9, 9],
        [0, 0, 700, 700],
      ]),
      640,
      360,
    ],
    ['图像带局部色表的 GIF', LOCAL_TABLE_GIF, 640, 360],
    ['VP8X 的 WebP：取画布的宽高', webp(riffChunk('VP8X', [0, 0, 0, 0, ...le24(69999), ...le24(359)])), 70000, 360],
    [
      'VP8 的 WebP（有损）',
      // 宽高各两字节的高两位是缩放，不算在宽高里
      webp(riffChunk('VP8 ', [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, ...le16(640 | 0x4000), ...le16(360 | 0xc000), 0, 0])),
      640,
      360,
    ],
    // 宽高之后的一位是有没有透明
    ['VP8L 的 WebP（无损）', webp(riffChunk('VP8L', [0x2f, ...le32(639 | (359 << 14) | (1 << 28)), 0, 0])), 640, 360],
  ])('%s：宽高读得出', (_label, data, width, height) => {
    expect(completeImageSize(data)).toEqual({ width, height });
  });

  const fullPng = sizedPng(640, 360, chunk('IDAT', [1, 2, 3, 4]));
  const fullWebp = webp(riffChunk('VP8L', [0x2f, ...le32(639 | (359 << 14)), 0, 0]));
  it.each([
    ['截断的 PNG：没有 IEND', fullPng.subarray(0, -12)],
    ['截断的 PNG：IEND 不全', fullPng.subarray(0, -1)],
    ['截断的 PNG：断在块中间', fullPng.subarray(0, 40)],
    [
      '第一块不是 IHDR 的 PNG',
      bytes([0x89], 'PNG\r\n', [0x1a, 0x0a], chunk('IDAT', [0, 0, 2, 0x80, 0, 0, 1, 0x68]), chunk('IEND')),
    ],
    ['截断的 JPEG：没有结束标记', jpeg(640, 360).subarray(0, -2)],
    ['截断的 JPEG：正好断在 APP1 末尾，里面缩略图的结束标记不算', jpeg(640, 360, EXIF).subarray(0, 2 + EXIF.length)],
    ['截断的 JPEG：断在熵编码数据里', STUFFED.subarray(0, -3)],
    ['没有帧头的 JPEG', bytes([0xff, 0xd8], segment(0xda, [1, 1, 0, 0, 0x3f, 0]), [0x12], [0xff, 0xd9])],
    // APP0 的长度少写了一字节：跳过它之后落在 00 上，不是标记
    ['段长写错、对不上下一个标记的 JPEG', bytes([0xff, 0xd8], sof0(640, 360), [0xff, 0xe0, 0, 3, 0x41, 0x00, 0xd9])],
    ['截断的 GIF：没有结尾字节', gif(1).subarray(0, -1)],
    ['截断的 GIF：断在图像数据里', gif(1).subarray(0, -3)],
    ['比 RIFF 头写的短的 WebP', fullWebp.subarray(0, -1)],
    ['VP8X 块不全的 WebP', webp(riffChunk('VP8X', [0, 0, 0, 0]))],
    ['VP8 块不全的 WebP', webp(riffChunk('VP8 ', [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a]))],
    ['VP8 起始码不对的 WebP', webp(riffChunk('VP8 ', [0x10, 0x02, 0x00, 0, 0, 0, ...le16(640), ...le16(360), 0, 0]))],
    ['VP8L 签名不对的 WebP', webp(riffChunk('VP8L', [0, ...le32(639 | (359 << 14)), 0, 0]))],
    ['VP8L 块不全的 WebP', webp(riffChunk('VP8L', [0x2f]))],
    ['IHDR 里宽写 0 的 PNG', sizedPng(0, 360)],
    ['帧头里高写 0（由 DNL 段补上）的 JPEG', jpeg(640, 0)],
    ['BMP', HEADS[5][4]],
    ['空文件', new Uint8Array(0)],
  ])('%s：null', (_label, data) => {
    expect(completeImageSize(data)).toBeNull();
  });
});

/** TIFF 头与一个目录，目录里一条宽度（0x0100）、一条方向（0x0112）；little 为真时小端 */
function tiff(orientation: number, little: boolean): number[] {
  const u16 = (n: number) => (little ? le16(n) : le16(n).reverse());
  const u32 = (n: number) => (little ? le32(n) : be32(n));
  const entry = (tag: number, value: number) => [...u16(tag), ...u16(3), ...u32(1), ...u16(value), 0, 0];
  // 目录不紧跟在头后面：位置要照头里写的取
  return [...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(12), 0, 0, 0, 0].concat(
    u16(2),
    entry(0x0100, 7),
    entry(0x0112, orientation),
    [0, 0, 0, 0],
  );
}
/** JPEG 的 APP1：EXIF */
const exif = (orientation: number, little = false) =>
  segment(0xe1, [...ascii('Exif'), 0, 0, ...tiff(orientation, little)]);

describe('displayedImageSize：按显示出来的方向的宽高', () => {
  const upright = { width: 640, height: 360 };
  const turned = { width: 360, height: 640 };
  it.each([
    ['没有 EXIF 的 JPEG', jpeg(640, 360), upright],
    ['EXIF 写着转 180 度（3）', jpeg(640, 360, exif(3)), upright],
    ['EXIF 写着上下翻（4）', jpeg(640, 360, exif(4)), upright],
    ['EXIF 写着沿对角线翻（5）', jpeg(640, 360, exif(5)), turned],
    ['EXIF 写着转 90 度（6）', jpeg(640, 360, exif(6)), turned],
    ['EXIF 写着转 270 度（8），小端', jpeg(640, 360, exif(8, true)), turned],
    ['方向写得不对（9）', jpeg(640, 360, exif(9)), upright],
    [
      '别的 APP1（XMP）在 EXIF 前面、段之间有填充的',
      jpeg(640, 360, segment(0xe1, ascii('http://ns.adobe.com/xap/1.0/')), [0xff, ...exif(6)]),
      turned,
    ],
    ['EXIF 里没有方向', jpeg(640, 360, EXIF), upright],
    [
      '方向写在目录写明的条数之外的',
      // 偏移 24 处是目录条数（小端）：两条改成一条
      jpeg(640, 360, exif(6, true)).map((byte, i) => (i === 24 ? 1 : byte)),
      upright,
    ],
    ['EXIF 写在别的段里的', jpeg(640, 360, segment(0xe2, exif(6).slice(4))), upright],
    ['EXIF 在扫描数据之后的', bytes([...jpeg(640, 360).subarray(0, -2)], exif(6), [0xff, 0xd9]), upright],
    [
      'EXIF 在结束标记之后的（没有扫描数据）',
      bytes([0xff, 0xd8], sof0(640, 360), [0xff, 0xd9, 0, 2], exif(6)),
      upright,
    ],
    ['eXIf 块写着转 90 度的 PNG', sizedPng(640, 360, chunk('eXIf', tiff(6, false)), chunk('IDAT', [0])), turned],
    ['没有 eXIf 块的 PNG', sizedPng(640, 360, chunk('IDAT', [0])), upright],
    ['eXIf 块在 IDAT 之后的 PNG', sizedPng(640, 360, chunk('IDAT', [0]), chunk('eXIf', tiff(6, false))), upright],
    ['GIF', sizedGif(640, 360), upright],
  ])('%s', (_label, data, size) => {
    expect(displayedImageSize(data)).toEqual(size);
  });

  it('不完整的：null', () => {
    expect(displayedImageSize(jpeg(640, 360, exif(6)).subarray(0, -2))).toBeNull();
  });
});
