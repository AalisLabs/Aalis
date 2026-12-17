import { getDocumentProxy } from 'unpdf';

// 取 PDF 文字的子进程：每份 PDF 起一个，宿主经 process 服务以 --max-old-space-size 起它，堆撑满时只有它中止。标准输入是
// PDF 的字节，参数是取出的文字合计的上限（字节），结果按 JSON 写到标准输出。只引 unpdf 与 node 内置模块：从源码跑时由
// node 自带的剥类型直接执行本文件，它不把 './x.js' 映射到同名的 .ts，同包的相对引入会找不到。

/** 写到标准输出的：各页的文字按页合起来；取出的文字合计超过上限时不再往下取，交回 tooLarge；解析出错时交回原因 */
export type PdfText = { text: string } | { tooLarge: true } | { error: string };

async function extract(data: Uint8Array, limit: number): Promise<PdfText> {
  try {
    // unpdf：维护中的 pdf.js 封装，自带 serverless 构建；这里只用它开文档，文字逐页取。告警级别调到只报错（verbosity 0）
    const pdf = await getDocumentProxy(data, { verbosity: 0 });
    const pages: string[] = [];
    let bytes = 0;
    for (let i = 1; i <= pdf.numPages; i++) {
      const { items } = await (await pdf.getPage(i)).getTextContent();
      // 页内文字与多页合并的写法同 unpdf 的 extractText（mergePages）
      const page = items.map(item => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
      bytes += Buffer.byteLength(page);
      if (bytes > limit) return { tooLarge: true };
      pages.push(page);
    }
    return { text: pages.join('\n') };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk);
process.stdout.write(JSON.stringify(await extract(new Uint8Array(Buffer.concat(chunks)), Number(process.argv[2]))));
