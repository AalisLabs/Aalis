import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  CLIENT_SWITCH_SCRIPT,
  clientSwitchTexts,
  renderClientSwitchPage,
} from '../../packages/plugin-webui-server/src/client-switch-page.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 前端切换「逃生页」：webui-server 直出的恢复页，独立于任何可被切换的前端。
// 页面与脚本分开给出（文档级 CSP 只许同源脚本）——这里锁定它的「契约」：复用既有接口、不自造切换逻辑、切换前校验 res.ok。
// 文字取原文（按全局默认层语言的见 webui-i18n.test.ts）。
// 若将来重命名 /api/services 或 .../prefer 接口，本测试会提醒同步更新本页。
// ════════════════════════════════════════════════════════════

const html = renderClientSwitchPage(toSource(clientSwitchTexts('Aalis')));

describe('renderClientSwitchPage', () => {
  it.each([
    ['offline', 'first', 'second'],
    ['second', 'second', 'first'],
    [null, 'first', 'second'],
  ])('偏好为 %s 时，切换页标出并选中在场的 %s', async (preferred, active, other) => {
    const options: { textContent: string; value: string; selected?: boolean }[] = [];
    const elements: Record<string, unknown> = {
      texts: { textContent: JSON.stringify({ current: '当前 {name}' }) },
      go: { addEventListener() {} },
      msg: {},
      client: { appendChild: (item: (typeof options)[number]) => options.push(item) },
    };
    const providers = [{ contextId: active }, { contextId: other }];
    const services = { 'webui-client': { preferred, providers } };
    runInNewContext(CLIENT_SWITCH_SCRIPT, {
      document: { getElementById: (id: string) => elements[id], createElement: () => ({}) },
      fetch: async () => ({ ok: true, json: async () => ({ services }) }),
    });
    await macrotask();
    expect(options.filter(o => o.selected).map(o => o.value)).toEqual([active]);
    expect(options.map(o => o.textContent)).toEqual(
      providers.map(p => (p.contextId === active ? `当前 ${active}` : p.contextId)),
    );
  });

  it('是一份完整的 HTML 文档', () => {
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('</html>');
  });

  it('含前端选择下拉框与切换按钮；脚本是同源的外部文件，不内联', () => {
    expect(html).toContain('<select id="client"');
    expect(html).toContain('id="go"');
    expect(html).toContain('<script src="/__clients.js"></script>');
    expect(html).not.toMatch(/<script>/);
  });

  it('复用既有服务接口，不自造切换逻辑', () => {
    expect(CLIENT_SWITCH_SCRIPT).toContain('/api/services');
    expect(CLIENT_SWITCH_SCRIPT).toContain("'webui-client'");
    expect(CLIENT_SWITCH_SCRIPT).toContain('/prefer');
    expect(CLIENT_SWITCH_SCRIPT).toContain("method: 'POST'");
  });

  it('切换成功（res.ok）才跳回首页', () => {
    expect(CLIENT_SWITCH_SCRIPT).toContain('r.ok');
    expect(CLIENT_SWITCH_SCRIPT).toContain("location.href = '/'");
  });

  // 原因：JSON 取 error（401 是没登录，认证回的），不是 JSON 的取正文的前 200 个字符（403 是网络服务入站时按来源拒的），
  // 没有正文写状态码。回应同 fetch 的，两种读法都有
  it.each([
    [401, JSON.stringify({ error: '未登录' }), '未登录', true],
    [403, '请求来源与本服务不同源。\n', '请求来源与本服务不同源。', false],
    [502, `<html>${'x'.repeat(300)}</html>`, `<html>${'x'.repeat(194)}`, false],
    [502, '', 'HTTP 502', false],
  ])('切换失败回 %i：写出原因，只有 401 提示需要 owner 权限', async (status, body, detail, hinted) => {
    const texts = toSource(clientSwitchTexts('Aalis')).script;
    let click: (() => void) | undefined;
    const msg: { textContent?: string; className?: string } = {};
    const elements: Record<string, unknown> = {
      texts: { textContent: JSON.stringify(texts) },
      go: {
        addEventListener: (_type: string, handler: () => void) => {
          click = handler;
        },
      },
      msg,
      client: { value: 'second', appendChild() {} },
    };
    const services = { 'webui-client': { providers: [{ contextId: 'first' }, { contextId: 'second' }] } };
    runInNewContext(CLIENT_SWITCH_SCRIPT, {
      document: { getElementById: (id: string) => elements[id], createElement: () => ({}) },
      location: { href: '' },
      fetch: async (_url: string, init?: { method?: string }) =>
        init?.method === 'POST'
          ? { ok: false, status, text: async () => body, json: async () => JSON.parse(body) }
          : { ok: true, json: async () => ({ services }) },
    });
    await macrotask();
    click?.();
    await macrotask();
    expect(msg).toEqual({ className: 'err', textContent: `切换失败：${detail}${hinted ? texts.ownerHint : ''}` });
  });

  it('无可用前端时给出明确提示而非空白', () => {
    expect(CLIENT_SWITCH_SCRIPT).toContain('T.noClients');
    expect(html).toContain('未发现任何前端');
  });
});
