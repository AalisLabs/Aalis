import { describe, expect, it } from 'vitest';
import { DocSessionManager } from '../../packages/plugin-office/src/session.js';
import { registerDocxTools } from '../../packages/plugin-office/src/tools/docx.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';
import { toolContext } from '../fixtures/tool-call.js';
import { readZipEntries } from '../fixtures/zip-entries.js';

// ════════════════════════════════════════════════════════════
// doc_set_header_footer 的 showPageNumber：页脚写入 PAGE 域；
// 与页脚文字同在时以分隔符隔开。
// ════════════════════════════════════════════════════════════

/** 依次按 settings 调 doc_set_header_footer 后保存，交回写出的页眉与页脚 */
async function save(...settings: Record<string, unknown>[]): Promise<{ headers: string[]; footers: string[] }> {
  const { handlers, service } = recordTools();
  let written: Buffer | undefined;
  const files = {
    writeFile: async (path: string, data: string | Buffer) => {
      written = data as Buffer;
      return path;
    },
  };
  registerDocxTools(service, new DocSessionManager(), localDeps('/w', files), {} as never, 'Aalis');
  const ctx = toolContext({ sessionId: 's', selection: undefined });
  const { docId } = JSON.parse(await handlers.get('doc_create')!({ filename: 'a.docx' }, ctx));
  await handlers.get('doc_add_paragraph')!({ docId, text: '正文' }, ctx);
  for (const meta of settings) await handlers.get('doc_set_header_footer')!({ docId, ...meta }, ctx);
  await handlers.get('doc_save')!({ docId }, ctx);
  if (!written) throw new Error('doc_save 未写盘');
  return {
    headers: readZipEntries(written, /^word\/header\d*\.xml$/),
    footers: readZipEntries(written, /^word\/footer\d*\.xml$/),
  };
}

async function saveWithFooter(meta: Record<string, unknown>): Promise<string> {
  const { footers } = await save(meta);
  expect(footers).toHaveLength(1);
  return footers[0];
}

describe('doc_set_header_footer 页码', () => {
  it('只开页码时页脚写入 PAGE 域，不附加文字', async () => {
    const xml = await saveWithFooter({ showPageNumber: true });
    expect(xml).toMatch(/<w:instrText[^>]*>PAGE<\/w:instrText>/);
    expect(xml).not.toMatch(/<w:t\b/);
  });

  it('页脚文字与页码同在：文字、分隔符、PAGE 域依次出现', async () => {
    const xml = await saveWithFooter({ footer: '机密文件', showPageNumber: true });
    const text = xml.indexOf('机密文件');
    const sep = xml.indexOf(' | ');
    const page = xml.search(/<w:instrText[^>]*>PAGE<\/w:instrText>/);
    expect(text).toBeGreaterThan(-1);
    expect(sep).toBeGreaterThan(text);
    expect(page).toBeGreaterThan(sep);
  });

  it('不开 showPageNumber：页脚只有文字，没有页码域', async () => {
    const xml = await saveWithFooter({ footer: '机密文件' });
    expect(xml).toContain('机密文件');
    expect(xml).not.toContain('PAGE');
  });
});

describe('doc_set_header_footer 只改给了的项', () => {
  it('先设页眉，再开页码，再设页脚文字：前面设的都留着', async () => {
    const { headers, footers } = await save({ header: '机密' }, { showPageNumber: true }, { footer: '第一版' });
    expect(headers.join('')).toContain('机密');
    expect(footers).toHaveLength(1);
    expect(footers[0]).toContain('第一版');
    expect(footers[0]).toMatch(/<w:instrText[^>]*>PAGE<\/w:instrText>/);
  });

  it('只改页眉文字时对齐方式照旧；页脚文字给空串、showPageNumber 给 false 时页脚去掉，页眉留着', async () => {
    const { headers, footers } = await save(
      { header: '甲', headerAlignment: 'right', footer: '页脚', showPageNumber: true },
      { header: '乙' },
      { footer: '', showPageNumber: false },
    );
    expect(headers.join('')).toContain('乙');
    expect(headers.join('')).not.toContain('甲');
    expect(headers.join('')).toContain('<w:jc w:val="right"/>');
    expect(footers).toEqual([]);
  });
});
