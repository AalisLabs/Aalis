import { deflateRawSync } from 'node:zlib';

// ════════════════════════════════════════════════════════════
// 按内容判文件类型的用例共用的最小文件字节：按各格式的规范手搓，内容为占位符。
// ════════════════════════════════════════════════════════════

export const ascii = (s: string) => [...s].map(c => c.charCodeAt(0));
export const le16 = (n: number) => [n & 0xff, n >> 8];
export const le32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
export const be32 = (n: number) => [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
export const bytes = (...parts: Array<number[] | string>) =>
  Uint8Array.from(parts.flatMap(p => (typeof p === 'string' ? ascii(p) : p)));

/** GIF：逻辑屏幕带 2 色全局色表，frames 张 1×1 的图像，每张之前一个图形控制扩展；开头另有一个应用扩展（循环次数） */
export function gif(frames: number): Uint8Array {
  const image = [
    [0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00],
    [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00],
    [0x02, 0x02, 0x44, 0x01, 0x00],
  ];
  return bytes(
    'GIF89a',
    [1, 0, 1, 0, 0x80, 0, 0],
    [0, 0, 0, 0xff, 0xff, 0xff],
    [0x21, 0xff, 0x0b],
    'NETSCAPE2.0',
    [0x03, 0x01, 0x00, 0x00, 0x00],
    ...Array.from({ length: frames }, () => image).flat(),
    [0x3b],
  );
}

/** PNG 块：长度、类型、数据、CRC（判定不看 CRC，填 0） */
export const chunk = (type: string, data: number[] = []) => [...be32(data.length), ...ascii(type), ...data, 0, 0, 0, 0];
/** PNG：签名、width×height 的 IHDR、给出的块与 IEND */
export const sizedPng = (width: number, height: number, ...chunks: number[][]) =>
  bytes(
    [0x89],
    'PNG\r\n',
    [0x1a, 0x0a],
    chunk('IHDR', [...be32(width), ...be32(height), 8, 6, 0, 0, 0]),
    ...chunks,
    chunk('IEND'),
  );
/** PNG：签名、1×1 的 IHDR、给出的块与 IEND */
export const png = (...chunks: number[][]) => sizedPng(1, 1, ...chunks);

/** WebP 的 RIFF 块：类型、小端长度、数据（奇数长度补一字节） */
export const riffChunk = (type: string, data: number[]) => [
  ...ascii(type),
  ...le32(data.length),
  ...data,
  ...(data.length & 1 ? [0] : []),
];
/** WebP：RIFF 头（长度按给出的块算）与给出的块 */
export const webp = (...chunks: number[][]) => {
  const body = chunks.flat();
  return bytes('RIFF', le32(4 + body.length), 'WEBP', body);
};

/** JPEG 的段：标记、两字节大端长度（含长度本身）与数据 */
export const segment = (marker: number, data: number[]) => [
  0xff,
  marker,
  (data.length + 2) >> 8,
  (data.length + 2) & 0xff,
  ...data,
];
/** EXIF：TIFF 头与一个目录，目录里一条宽度（0x0100）、一条方向（0x0112）；little 为真时小端 */
export function tiff(orientation: number, little = false): number[] {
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
/** JPEG 装 EXIF 的 APP1 段 */
export const exifSegment = (orientation: number, little = false) =>
  segment(0xe1, [...ascii('Exif'), 0, 0, ...tiff(orientation, little)]);
/** JPEG 的基线帧头（SOF0）：8 位精度、width×height、一个分量 */
export const sof0 = (width: number, height: number) =>
  segment(0xc0, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]);
/** JPEG：SOI、给出的段（缺省是 width×height 的帧头）、一个分量的扫描头、两字节熵编码数据与结束标记 EOI */
export const jpeg = (width = 1, height = 1, ...segments: number[][]) =>
  bytes(
    [0xff, 0xd8],
    ...segments,
    sof0(width, height),
    segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
    [0x12, 0x34],
    [0xff, 0xd9],
  );

/** CRC-32（ZIP 用的多项式 0xEDB88320） */
function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 不压缩的 ZIP：各条目依次是本地文件头与内容，末尾是中央目录（mammoth 按中央目录找条目） */
export function storedZip(entries: Record<string, string | Uint8Array>): Buffer {
  return zip(entries, false, size => size);
}

/** 按 DEFLATE 压缩的 ZIP，写法同 storedZip；declare 给出各条目头里写的解压大小（缺省照实写） */
export function deflatedZip(
  entries: Record<string, string | Uint8Array>,
  declare: (size: number) => number = size => size,
): Buffer {
  return zip(entries, true, declare);
}

function zip(entries: Record<string, string | Uint8Array>, deflate: boolean, declare: (size: number) => number) {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const raw = Buffer.from(content);
    const data = deflate ? deflateRawSync(raw) : raw;
    const fileName = Buffer.from(name);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(declare(raw.length), 22);
    local.writeUInt16LE(fileName.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(deflate ? 8 : 0, 10);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(data.length, 20);
    record.writeUInt32LE(declare(raw.length), 24);
    record.writeUInt16LE(fileName.length, 28);
    record.writeUInt32LE(offset, 42);
    parts.push(local, fileName, data);
    central.push(record, fileName);
    offset += 30 + fileName.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const DOCX_NS = [
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"',
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"',
].join(' ');

/**
 * 最小的 DOCX：段落（空串是空段落）之后按顺序内嵌 images 里的文件（word/media/ 下的文件名对内容）；
 * [Content_Types].xml 按扩展名登记 png 与 emf，mammoth 报的类型取自这里。pack 把各条目打成 ZIP，缺省不压缩
 */
export function minimalDocx(
  paragraphs: string[],
  images: Record<string, Uint8Array> = {},
  pack: (entries: Record<string, string | Uint8Array>) => Buffer = storedZip,
): Buffer {
  const names = Object.keys(images);
  const body = paragraphs.map(text => (text ? `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>` : '<w:p/>')).join('');
  const drawings = names
    .map(
      (_, i) =>
        `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="${i + 1}" name="p${i + 1}"/><a:graphic>` +
        '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill>' +
        `<a:blip r:embed="rId${i + 1}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
    )
    .join('');
  const rels = names
    .map(
      (name, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`,
    )
    .join('');
  return pack({
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="png" ContentType="image/png"/><Default Extension="emf" ContentType="image/x-emf"/></Types>',
    'word/document.xml': `<w:document ${DOCX_NS}><w:body>${body}${drawings}</w:body></w:document>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    ...Object.fromEntries(names.map(name => [`word/media/${name}`, images[name]])),
  });
}

/**
 * 未压缩、纯 ASCII 的 PDF（xref 偏移按实际字节算）：pages 每一项一页，用 Helvetica 写成一行。给了 toUnicode 时字体带上这张
 * ToUnicode 映射：键是页里写的单个字符，值是取文字时它对应的文字（可以是几个字符，如带空格的）
 */
export function textPdf(pages: readonly string[], toUnicode?: Readonly<Record<string, string>>): Buffer {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids: string[] = [];
  for (const text of pages) {
    const stream = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
    kids.push(`${objs.length + 1} 0 R`);
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${objs.length + 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
  if (toUnicode) {
    const hex = (code: number, digits: number) => code.toString(16).padStart(digits, '0');
    const chars = Object.entries(toUnicode).map(
      ([from, to]) => `<${hex(from.charCodeAt(0), 2)}> <${[...to].map(c => hex(c.charCodeAt(0), 4)).join('')}>`,
    );
    const cmap =
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Zz def /CMapType 2 def ' +
      `1 begincodespacerange <00> <FF> endcodespacerange ${chars.length} beginbfchar ${chars.join(' ')} endbfchar ` +
      'endcmap CMapName currentdict /CMap defineresource pop end end';
    objs.push(`<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
    objs[2] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode ${objs.length} 0 R >>`;
  }
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/** 存储根里常见的非媒体文件（内容均为占位符）。 */
export const FAKE_YAML = 'server:\n  token: PLACEHOLDER-TOKEN\n  port: 0\n';
export const FAKE_TOKEN = 'sk-PLACEHOLDER-0000000000000000\n';
export const FAKE_SQLITE = bytes('SQLite format 3', [0], [0x10, 0x00, 0x01, 0x01]);
