import { Readable } from 'node:stream';
import { detectMediaFormat, FILE_HEAD_BYTES } from '@aalis/util-file-signature';
import JSZip from 'jszip';
import mammoth from 'mammoth';

// 取 DOCX 正文与内嵌图片的子进程：每份 DOCX 起一个，宿主经 process 服务以 --max-old-space-size 起它，mammoth 建的元素树撑满
// 堆时只有它中止。标准输入是 DOCX 的字节，参数依次是解压后合计的上限（字节）与至多交回几张图片，结果按 JSON 写到标准输出。只引
// mammoth、jszip、@aalis/util-file-signature 与 node 内置模块：从源码跑时由 node 自带的剥类型直接执行本文件，它不把 './x.js'
// 映射到同名的 .ts，同包的相对引入会找不到；@aalis/util-file-signature 按它的 package.json 解析到构建产物，用例从源码起本文件
// 时另把它指到源码。

/**
 * 写到标准输出的：正文与要识别的图片（data URI，按文中先后，至多参数给的张数），取图片的那一遍出错时另带原因（正文照常交回）；
 * 解压后合计超过上限时交回 tooLarge，不交给 mammoth；解析出错时交回原因
 */
export type DocxContent =
  | { text: string; images: string[]; imageError?: string }
  | { tooLarge: true }
  | { error: string };

/**
 * DOCX（ZIP）各条目实际解压出的字节数合计超过 limit 时为真：逐块数解出的字节，超过即停，不整份解压；条目头里写的解压大小
 * 可以伪造，不看。mammoth 读一个条目时整条解压成字节数组，它在堆外，堆上限管不到：这道检查先把各条目解压后的合计挡在读取上限
 * 以内，交回的正文（XML 里的文字）与每张图片也就都不超过它。读条目用 mammoth 所用的同一个 ZIP 库，数到的就是它会解压的那些；
 * 这个库交出的是旧式的流，包一层 Readable 才能逐块迭代
 */
async function unpacksBeyond(buffer: Buffer, limit: number): Promise<boolean> {
  let unpacked = 0;
  for (const entry of Object.values((await JSZip.loadAsync(buffer)).files)) {
    for await (const chunk of new Readable().wrap(entry.nodeStream())) {
      unpacked += chunk.length;
      if (unpacked > limit) return true;
    }
  }
  return false;
}

/**
 * 内嵌的图片，至多 max 张：第二遍 convertToHtml 只为经图片回调拿到图片，HTML 丢弃。类型按文件头认（mammoth 报的是按扩展名
 * 登记的类型）；不是认得出的图片的（EMF、WMF、SVG 等）识别模型读不了，跳过，不占张数。读不出的（关系里指的条目不在等）由
 * mammoth 接住回调的出错、记进它的消息，这一张同样跳过，后面的照常
 */
async function embeddedImages(buffer: Buffer, max: number): Promise<string[]> {
  const uris: string[] = [];
  await mammoth.convertToHtml(
    { buffer },
    {
      convertImage: mammoth.images.imgElement(async image => {
        if (uris.length >= max) return { src: '' };
        const bytes = await image.readAsBuffer();
        const format = detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
        if (format?.kind === 'image') uris.push(`data:${format.mime};base64,${bytes.toString('base64')}`);
        return { src: '' };
      }),
    },
  );
  return uris;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function extract(buffer: Buffer, limit: number, maxImages: number): Promise<DocxContent> {
  try {
    if (await unpacksBeyond(buffer, limit)) return { tooLarge: true };
    const { value: text } = await mammoth.extractRawText({ buffer });
    if (maxImages === 0) return { text, images: [] };
    try {
      return { text, images: await embeddedImages(buffer, maxImages) };
    } catch (err) {
      return { text, images: [], imageError: message(err) };
    }
  } catch (err) {
    return { error: message(err) };
  }
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk);
process.stdout.write(
  JSON.stringify(await extract(Buffer.concat(chunks), Number(process.argv[2]), Number(process.argv[3]))),
);
