import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchLanguage, localizer } from '../../packages/cli/src/language.js';
import { t } from '../../packages/cli/src/texts.js';
import { catalogEntries, fingerprint } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// 界面的语言从实例的 WebUI 服务取：GET api/i18n/languages 给全局层的语言链与时区，链不空时另取 api/i18n/messages 里语言包给
// 客户端字典补的译文（按客户端字典里的各 ns 取，形状不对的条目丢掉）。请求带运行文件里的 Cookie 串，有时限；回应不是 2xx、
// 形状不对、请求出错时交回 undefined。全局的 fetch 换成按地址回应的替身，不建真实连接
// ════════════════════════════════════════════════════════════

const INFO = { url: 'http://127.0.0.1:4321/', cookie: 'aalis_webui_token=placeholder' };

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 按路径回应的 fetch 替身：记下每次请求的地址与 init */
function serve(routes: Record<string, () => Response>) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    calls.push({ url: input, init });
    const route = routes[input.pathname];
    if (!route) throw new TypeError('fetch failed');
    return route();
  });
  return calls;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

describe('取界面的语言', () => {
  it('语言链为空（i18n 不在）：只取语言链与时区，不取语言包', async () => {
    const calls = serve({ '/api/i18n/languages': () => json({ languages: [], chain: [], timeZone: 'Asia/Shanghai' }) });
    expect(await fetchLanguage(INFO)).toEqual({ chain: [], timeZone: 'Asia/Shanghai', packs: new Map() });
    expect(calls.map(c => c.url.pathname)).toEqual(['/api/i18n/languages']);
  });

  it('语言链不空：按客户端字典里的各 ns 取语言包的补充，形状不对的条目丢掉；补上的译文按这条链用上', async () => {
    const from = fingerprint('欢迎使用 {app}。按 {key} 查看快捷键。');
    const calls = serve({
      '/api/i18n/languages': () => json({ languages: ['fr'], chain: ['fr'], timeZone: 'UTC' }),
      '/api/i18n/messages': () =>
        json({
          entries: {
            '@aalis/cli': {
              welcome: [
                { language: 'fr', text: '<bienvenue {app}>', from },
                { language: 'fr', text: 1, from },
              ],
              online: 'pas une liste',
            },
          },
        }),
    });
    const language = await fetchLanguage(INFO);
    expect(language?.chain).toEqual(['fr']);
    expect(language?.packs.get('@aalis/cli')?.get('welcome')).toEqual([
      { language: 'fr', text: '<bienvenue {app}>', from },
    ]);
    expect(language?.packs.get('@aalis/cli')?.get('online')).toEqual([]);
    expect(localizer(language!)(t('welcome', { app: 'Aalis', key: 'Ctrl+G' }))).toBe('<bienvenue Aalis>');
    const asked = calls[1].url.searchParams.get('ns')?.split(',');
    expect(asked).toEqual(catalogEntries().map(entry => entry.ns));
    expect(asked).toContain('@aalis/cli');
  });

  it('每个请求带运行文件里的 Cookie 串与时限', async () => {
    const calls = serve({
      '/api/i18n/languages': () => json({ chain: ['en'], timeZone: 'UTC' }),
      '/api/i18n/messages': () => json({ entries: {} }),
    });
    await fetchLanguage(INFO);
    expect(calls).toHaveLength(2);
    for (const { init } of calls) {
      expect(init.headers).toEqual({ cookie: INFO.cookie });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.signal?.aborted).toBe(false);
    }
  });

  it.each([
    ['回应不是 2xx（Cookie 不对）', { '/api/i18n/languages': () => json({ error: 'unauthorized' }, 401) }],
    ['语言链的回应形状不对', { '/api/i18n/languages': () => json({ chain: 'en', timeZone: 'UTC' }) }],
    ['没有时区', { '/api/i18n/languages': () => json({ chain: [] }) }],
    ['请求出错（实例正在停下）', {}],
    [
      '语言包的请求出错',
      {
        '/api/i18n/languages': () => json({ chain: ['en'], timeZone: 'UTC' }),
        '/api/i18n/messages': () => json({}, 500),
      },
    ],
  ])('%s：交回 undefined', async (_case, routes) => {
    serve(routes);
    expect(await fetchLanguage(INFO)).toBeUndefined();
  });
});
