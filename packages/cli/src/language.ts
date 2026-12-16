// ════════════════════════════════════════════════════════════
// 界面的语言：实例全局层的语言链与服务进程的时区，取自 WebUI 服务的 GET /api/i18n/languages；语言链不空（i18n 在）时另取
// /api/i18n/messages 里语言包给客户端自带的字典补的译文，取舍由 schema-i18n 的 resolveText 做。同 WebUI 前端的取法，不读本机的
// 语言设置。没取到、回应的形状不对时为 undefined，界面照现在的语言显示
// ════════════════════════════════════════════════════════════

import { catalogEntries, localize, type PackIndex, resolveSource, resolveText } from '@aalis/schema-i18n';
import type { RunInfo } from './instance.js';
import type { Localize } from './tui.js';

export interface Language {
  /** 全局层的语言链；空的是 i18n 不在，文字按原文 */
  readonly chain: readonly string[];
  /** 服务进程的时区 */
  readonly timeZone?: string;
  /** 语言包给客户端自带的字典补的译文 */
  readonly packs: PackIndex;
}

/** 还没取到时：原文 */
export const SOURCE_LANGUAGE: Language = { chain: [], packs: new Map() };

/** 按这种语言渲染给人看的值 */
export const localizer =
  ({ chain, timeZone, packs }: Language): Localize =>
  value =>
    localize(value, text =>
      chain.length > 0 ? resolveText(text, chain, { packs, timeZone }) : resolveSource(text, { timeZone }),
    );

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 语言包的补充（ns → 键 → 各包给的译文），形状不对的条目丢掉 */
function parsePacks(body: unknown): PackIndex {
  const entries = isRecord(body) && isRecord(body.entries) ? body.entries : {};
  return new Map(
    Object.entries(entries).map(([ns, keys]) => [
      ns,
      new Map(
        Object.entries(isRecord(keys) ? keys : {}).map(([key, candidates]) => [
          key,
          (Array.isArray(candidates) ? candidates : []).filter(
            (candidate): candidate is { language: string; text: string; from: string } =>
              isRecord(candidate) &&
              typeof candidate.language === 'string' &&
              typeof candidate.text === 'string' &&
              typeof candidate.from === 'string',
          ),
        ]),
      ),
    ]),
  );
}

/** 一次取语言最多等这么久：连上与重连都要等取语言这一步，实例没有回应时不一直等 */
const LANGUAGE_TIMEOUT_MS = 10_000;

/** 从实例的 WebUI 服务取界面的语言 */
export async function fetchLanguage(info: RunInfo): Promise<Language | undefined> {
  const signal = AbortSignal.timeout(LANGUAGE_TIMEOUT_MS);
  const get = async (path: string): Promise<unknown> => {
    const response = await fetch(new URL(path, info.url), { headers: { cookie: info.cookie }, signal });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return response.json();
  };
  try {
    const body = await get('api/i18n/languages');
    if (!isRecord(body) || !Array.isArray(body.chain) || typeof body.timeZone !== 'string') return undefined;
    const chain = body.chain.filter((tag): tag is string => typeof tag === 'string');
    if (chain.length === 0) return { chain, timeZone: body.timeZone, packs: new Map() };
    const ns = catalogEntries().map(entry => entry.ns);
    const packs = parsePacks(await get(`api/i18n/messages?${new URLSearchParams({ ns: ns.join(',') })}`));
    return { chain, timeZone: body.timeZone, packs };
  } catch {
    // 取不到（连接断了、实例正在停下、等满了时限）：照现在的语言显示，下次重连或设置变了再取
    return undefined;
  }
}
