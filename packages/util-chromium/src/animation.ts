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
  /** 探测到的动画数（SMIL 元素与 CSS/WAAPI 动画之和）；0 表示文档是静态的 */
  animationCount: number;
  /** 截图范围高过限高、被裁掉一截时，裁之前的高（CSS 像素）；没裁的不给 */
  clippedFrom?: number;
}

/**
 * 暂停两套时钟，顺带数动画数与声明时长：SMIL、CSS、WAAPI 的动画各算各的，取最晚的那个，一个取不到不影响别的。
 * - 有尽头的录到它结束：开始加单次时长乘次数；SMIL 写了 repeatDur 的到它为止，两样都写取先到的。从开始算起不满 1 秒的录满 1 秒：
 *   到点一下子换上的常写成几毫秒，只录到结束时最后一帧还在它之前。
 * - 没有尽头的从开始录一遍，在零之前就开始的（错开相位的循环）从零录起、录得满一遍。没有单次时长的（<set> 之类，CSS 的时长为零）
 *   生效之后不变，一遍按 1 秒。
 * 不会自己开始的（等点击等，getStartTime 抛错）不算。时长由浏览器解析：getSimpleDuration 只认 dur，没写或写成 indefinite 时抛错，
 * repeatDur 换到副本的 dur 上取。
 */
export const PAUSE_AND_PROBE = `(() => {
  let count = 0;
  let max = 0;
  const include = (start, once, total) => {
    const end = total < Infinity ? start + Math.max(total, 1000) : Math.max(0, start) + (once < Infinity ? once : 1000);
    max = Math.max(max, end);
  };
  const simple = el => {
    try { return el.getSimpleDuration() * 1000; } catch { return Infinity; }
  };
  for (const svg of document.querySelectorAll('svg')) {
    try { svg.pauseAnimations(); } catch {}
  }
  for (const el of document.querySelectorAll('svg :is(animate,animateTransform,animateMotion,set)')) {
    count += 1;
    try {
      const start = el.getStartTime() * 1000;
      const once = simple(el);
      const repeat = Number(el.getAttribute('repeatCount'));
      const endless = el.hasAttribute('repeatCount') || el.hasAttribute('repeatDur');
      const repeatDur = el.cloneNode();
      repeatDur.setAttribute('dur', el.getAttribute('repeatDur'));
      include(start, once, Math.min(once * (repeat > 0 ? repeat : endless ? Infinity : 1), simple(repeatDur)));
    } catch {}
  }
  for (const a of document.getAnimations()) {
    try {
      a.pause();
      count += 1;
      const t = a.effect.getComputedTiming();
      const once = Number(t.duration) || Infinity;
      include(t.delay, once, once * t.iterations);
    } catch {}
  }
  return { count, durationMs: Math.round(max) };
})()`;

/** 把两套时钟定格到第 t 秒 */
export function seekScript(t: number): string {
  return `((t) => {
  for (const svg of document.querySelectorAll('svg')) {
    try { svg.setCurrentTime(t); } catch {}
  }
  for (const a of document.getAnimations()) {
    try { a.pause(); a.currentTime = t * 1000; } catch {}
  }
})(${t.toFixed(6)})`;
}

/** 时长：指定 > 探测 > 缺省，受 maxDurationMs 收口；帧数至少 2，受 maxFrames 收口（超出按帧数反推时长）。 */
export function planFrames(probedMs: number, anim: AnimationOptions): { frameCount: number; durationMs: number } {
  if (!(anim.fps > 0)) throw new TypeError(`fps 必须大于 0：${anim.fps}`);
  let durationMs = anim.durationMs ?? (probedMs > 0 ? probedMs : (anim.defaultDurationMs ?? 0));
  durationMs = Math.min(durationMs, anim.maxDurationMs);
  let frameCount = Math.max(2, Math.round((durationMs / 1000) * anim.fps));
  if (frameCount > anim.maxFrames) {
    frameCount = anim.maxFrames;
    durationMs = Math.round((frameCount / anim.fps) * 1000);
  }
  return { frameCount, durationMs };
}
