// ============================================================
// animation.ts — 逐帧定格：暂停两套动画时钟、探测时长、按帧步进
//
// 双机制必须并用（调研实测 getAnimations() 不暴露 SMIL）：
//   SMIL → svg.pauseAnimations() + svg.setCurrentTime(t)
//   CSS/WAAPI → document.getAnimations() 逐个 pause() + currentTime=t*1000
// 步进与截图之间没有真实时间依赖，帧序列逐字节确定（调研实测）。
// 页面禁用了脚本，这些脚本经 CDP 求值执行，不受影响。
// ============================================================

export interface AnimationOptions {
  fps: number;
  maxFrames: number;
  maxDurationMs: number;
  /** 调用方指定的时长；缺省时取文档声明的时长 */
  durationMs?: number;
  /** 没指定、也没探测到声明时长时用的时长；缺省为 0，即只出两帧 */
  defaultDurationMs?: number;
}

export interface FramesResult {
  frames: Uint8Array[];
  /** 实际覆盖的时长（帧数受 maxFrames 收口时按帧数反推） */
  durationMs: number;
  /** 被 maxDurationMs 或 maxFrames 截短时，截短之前的时长（调用方指定的，或探测到的）；没截短的不给 */
  truncatedFrom?: number;
  /** 探测到的动画数（SMIL 元素与 CSS/WAAPI 动画之和）；0 表示文档是静态的 */
  animationCount: number;
  /** 其中写了 end、min、max、列了几个开始时刻，或接在事件后面的 SMIL 动画数：探测时长时没算上这些，它们演完的时间可能与探测的不同 */
  inexactCount: number;
  /** 截图范围高过限高、被裁掉一截时，裁之前的高（CSS 像素）；没裁的不给 */
  clippedFrom?: number;
  /** 每一帧的内容都伸出截图范围右边时，最窄那一帧的内容的宽（CSS 像素）；有一帧没伸出的不给 */
  clippedFromWidth?: number;
}

/** 在页面里求值，交回内容的宽：文档的滚动宽，至少是视口的宽，自己用 overflow 裁掉的不算 */
export const CONTENT_WIDTH = 'document.documentElement.scrollWidth';

/** 探测交回的：动画数、声明的时长、停在最后样子的（写了 fill，或生效之后不变的）各从几时起是那个样子、时长没算准的动画数 */
export interface Probe {
  count: number;
  durationMs: number;
  settledMs: number[];
  inexactCount: number;
}

/**
 * 暂停两套时钟，顺带数动画数与声明时长：SMIL、CSS、WAAPI 的动画各算各的，取最晚的那个，一个取不到不影响别的。
 * - 有尽头的录到它结束：开始加单次时长乘次数；SMIL 写了 repeatDur 的到它为止，两样都写取先到的。从开始算起不满 1 秒的录满 1 秒：
 *   到点一下子换上的常写成几毫秒，换上之后的样子要留一会。
 * - 没有尽头的从开始录一遍，在零之前就开始的（错开相位的循环）从零录起、录得满一遍。没有单次时长的（<set> 之类，CSS 的时长为零）
 *   生效之后不变，一遍按 1 秒。
 * 不会自己开始的（等点击等，getStartTime 抛错）不算。SMIL 的 end、min、max 不看，列了几个开始时刻的只算当前这一次，接在别的动画的
 * 事件后面的（a.endEvent）事件发出之前没有开始时刻、算不进来，这样写的另外数出来（inexactCount）。
 * 时长由浏览器解析：getSimpleDuration 只认 dur，没写或写成 indefinite 时抛错，repeatDur 换到副本的 dur 上取。
 */
export const PAUSE_AND_PROBE = `(() => {
  let count = 0;
  let max = 0;
  const settled = [];
  let inexactCount = 0;
  const include = (start, once, total, stays) => {
    const end = total < Infinity ? start + Math.max(total, 1000) : Math.max(0, start) + (once < Infinity ? once : 1000);
    max = Math.max(max, end);
    // 没有单次时长的一生效就是最后的样子；循环没有最后的样子，记零等于不记
    if (stays) settled.push(total < Infinity ? start + total : once < Infinity ? 0 : start);
  };
  const simple = el => {
    try { return el.getSimpleDuration() * 1000; } catch { return Infinity; }
  };
  for (const svg of document.querySelectorAll('svg')) {
    try { svg.pauseAnimations(); } catch {}
  }
  for (const el of document.querySelectorAll('svg :is(animate,animateTransform,animateMotion,set)')) {
    count += 1;
    const begin = el.getAttribute('begin');
    try {
      const start = el.getStartTime() * 1000;
      const once = simple(el);
      const repeat = Number(el.getAttribute('repeatCount'));
      const endless = el.hasAttribute('repeatCount') || el.hasAttribute('repeatDur');
      const repeatDur = el.cloneNode();
      repeatDur.setAttribute('dur', el.getAttribute('repeatDur'));
      const total = Math.min(once * (repeat > 0 ? repeat : endless ? Infinity : 1), simple(repeatDur));
      include(start, once, total, el.getAttribute('fill') === 'freeze' || total === Infinity);
      if (['end', 'min', 'max'].some(name => el.getAttribute(name)) || /;\\s*[^\\s;]/.test(begin)) inexactCount += 1;
    } catch {
      if (/(begin|end|repeat)Event|\\.repeat\\(/.test(begin)) inexactCount += 1;
    }
  }
  for (const a of document.getAnimations()) {
    try {
      a.pause();
      count += 1;
      const t = a.effect.getComputedTiming();
      const once = Number(t.duration) || Infinity;
      include(t.delay, once, once * t.iterations, t.fill === 'forwards' || t.fill === 'both');
    } catch {}
  }
  return { count, durationMs: Math.round(max), settledMs: settled, inexactCount };
})()`;

/**
 * 把两套时钟定格到第 t 秒，交回这一刻内容的宽。SMIL 的时刻是单精度的、截成整数微秒，正好在动画结束那一刻的会落到它之前，看到的还是结束之前的样子：多给 1 微秒
 */
export function seekScript(t: number): string {
  return `((t) => {
  for (const svg of document.querySelectorAll('svg')) {
    try { svg.setCurrentTime(t + 1e-6); } catch {}
  }
  for (const a of document.getAnimations()) {
    try { a.pause(); a.currentTime = t * 1000; } catch {}
  }
  return ${CONTENT_WIDTH};
})(${t.toFixed(6)})`;
}

/**
 * 时长：指定 > 探测 > 缺省，受 maxDurationMs 收口；帧数至少 2，受 maxFrames 收口（超出按帧数反推时长）。第 i 帧定格在 i / fps。停在
 * 最后样子的，录到那一刻的各个在那一刻也要有一帧：到结尾才换上的（steps() 的最后一格）只在那时有。别的不多这一帧：循环的会首尾
 * 重复，不停住的会闪回原样。那一刻在末一帧之后的（帧数上限正好去掉那一帧，如 8 秒、每秒 20 帧、上限 160 帧；不是整毫秒的），末一帧
 * 挪到那一刻，lastMs 是末一帧定格的时刻
 */
export function planFrames(
  probe: Pick<Probe, 'durationMs' | 'settledMs'>,
  anim: AnimationOptions,
): { frameCount: number; durationMs: number; lastMs: number; truncatedFrom?: number } {
  if (!(anim.fps > 0)) throw new TypeError(`fps 必须大于 0：${anim.fps}`);
  const wanted = anim.durationMs ?? (probe.durationMs || (anim.defaultDurationMs ?? 0));
  let durationMs = Math.min(wanted, anim.maxDurationMs);
  // 停住的时刻是原样的，比总时长多出不到半毫秒的零头不算晚：总时长取整了，SMIL 的时刻还是单精度的
  const settled = () =>
    probe.settledMs.reduce((last, at) => (Math.round(at) <= durationMs ? Math.max(last, at) : last), 0);
  const ending = Math.ceil((Math.round(settled()) * anim.fps) / 1000) + 1;
  let frameCount = Math.max(2, Math.round((durationMs / 1000) * anim.fps), ending);
  if (frameCount > anim.maxFrames) {
    frameCount = anim.maxFrames;
    durationMs = Math.round((frameCount / anim.fps) * 1000);
  }
  const lastMs = Math.max(((frameCount - 1) / anim.fps) * 1000, settled());
  // 照缺省时长录的没有动画，不算截短
  const cut = durationMs < (anim.durationMs ?? probe.durationMs);
  return { frameCount, durationMs, lastMs, truncatedFrom: cut ? wanted : undefined };
}
