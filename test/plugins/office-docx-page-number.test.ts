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

async function saveWithFooter(meta: Record<string, unknown>): Promise<string> {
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
  await handlers.get('doc_set_header_footer')!({ docId, ...meta }, ctx);
  await handlers.get('doc_save')!({ docId }, ctx);
  if (!written) throw new Error('doc_save 未写盘');
  const footers = readZipEntries(written, /^word\/footer\d*\.xml$/);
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
