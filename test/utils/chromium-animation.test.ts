// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PAUSE_AND_PROBE, planFrames, seekScript } from '../../packages/util-chromium/src/animation.js';

it('嵌套 SVG 内的一项动画只应计一次', () => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = '<set></set><svg><animateMotion/><svg><animate/><animateTransform/><set/></svg></svg>';
  Object.assign(doc.querySelector('animate')!, { getStartTime: () => 0, getSimpleDuration: () => 1.5 });
  Object.defineProperty(doc, 'getAnimations', { value: () => [] });
  const probed = runInNewContext(PAUSE_AND_PROBE, { document: doc });
  expect(probed).toMatchObject({ count: 4, durationMs: 1500, inexactCount: 0 });
});

/** 一段 SMIL 动画：属性照写，开始由替身交回，不会自己开始的给 undefined */
const smil = (attrs: string, start?: number, tag = 'animate') => ({ attrs, start, tag });
const infinite = Number.POSITIVE_INFINITY;
/**
 * 探测这份文档的时长。取不到的抛错，同浏览器：没有当前区间时 getStartTime 抛，dur 没写、不认得或是 indefinite 时
 * getSimpleDuration 抛；后者照元素自己的 dur 属性作答，秒数经 seconds 交回
 */
function probe(smils: ReturnType<typeof smil>[], css: object[] = [], seconds = (value: number) => value) {
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = `<svg>${smils.map(a => `<${a.tag} ${a.attrs}></${a.tag}>`).join('')}</svg>`;
  Object.assign(SVGElement.prototype, {
    getSimpleDuration(this: Element) {
      const [, value, unit] = this.getAttribute('dur')?.match(/^([\d.]+)(ms|min|s)$/) ?? [];
      if (!value) throw new Error('No simple duration defined.');
      return seconds(Number(value) * { ms: 0.001, s: 1, min: 60 }[unit as 's']);
    },
  });
  for (const [i, el] of [...doc.querySelectorAll('svg > *')].entries()) {
    Object.assign(el, {
      getStartTime: () => {
        if (smils[i].start === undefined) throw new Error('No current interval.');
        return smils[i].start;
      },
    });
  }
  const animations = css.map(timing => ({ pause() {}, effect: { getComputedTiming: () => timing } }));
  Object.defineProperty(doc, 'getAnimations', { value: () => animations });
  const before = doc.body.innerHTML;
  const probed = runInNewContext(PAUSE_AND_PROBE, { document: doc });
  expect(doc.body.innerHTML, '探测不改动文档').toBe(before);
  return probed;
}

it.each([
  ['晚开始的算到它结束', [smil('dur="1s"', 0), smil('dur="1s"', 1)], 2000],
  ['有限次的乘上次数', [smil('dur="1s" repeatCount="2.5"', 0.5)], 3000],
  ['有限次、开始在零之前的算到它结束', [smil('dur="1s" repeatCount="3"', -0.5)], 2500],
  ['无限循环按一遍算', [smil('dur="1s" repeatCount="indefinite"', 0.25)], 1250],
  ['无限循环、开始在零之前的整遍算上', [smil('dur="1s" repeatCount="indefinite"', -0.5)], 1000],
  ['写了 repeatDur 的按它', [smil('dur="1s" repeatDur="0.1min"', 1)], 7000],
  ['repeatDur 短过一遍的只到它', [smil('dur="2s" repeatDur="1500ms"', 0)], 1500],
  ['repeatDur 与次数都写、次数先到', [smil('dur="1s" repeatCount="2" repeatDur="5s"', 0)], 2000],
  ['repeatDur 与次数都写、repeatDur 先到', [smil('dur="1s" repeatCount="9" repeatDur="5s"', 0)], 5000],
  ['次数无限、写了 repeatDur 的按它', [smil('dur="1s" repeatCount="indefinite" repeatDur="5s"', 0)], 5000],
  ['次数有限、repeatDur 无限的按次数', [smil('dur="1s" repeatCount="2" repeatDur="indefinite"', 0)], 2000],
  ['repeatDur 无限的是无限循环', [smil('dur="1s" repeatDur="indefinite"', -0.5)], 1000],
  ['没有单次时长的，生效之后留 1 秒', [smil('dur="1s"', 0), smil('', 2.5, 'set')], 3500],
  ['到点一下子换上、写成很短的，从开始录满 1 秒', [smil('dur="0.01s" fill="freeze"', 2.5)], 3500],
  ['全是没有单次时长的，留到最后一个生效之后', [1, 5, 3].map(start => smil('', start, 'set')), 6000],
  ['没有单次时长、零之前就生效的', [smil('dur="indefinite"', -2)], 1000],
  ['没有单次时长、写了 repeatDur 的到它结束', [smil('repeatDur="3s"', 1, 'set')], 4000],
  ['不会自己开始的（等点击）不算，也不影响别的', [smil('dur="9s"'), smil('dur="1s"', 0), smil('dur="9s"')], 1000],
])('SMIL 动画的声明时长：%s', (_label, animations, durationMs) => {
  expect(probe(animations)).toMatchObject({ count: animations.length, durationMs, inexactCount: 0 });
});

it.each([
  ['有限次的算到结束', [{ delay: 500, duration: 1000, iterations: 2.5 }], 3000],
  ['有限次、延迟为负的算到结束', [{ delay: -2000, duration: 4000, iterations: 1 }], 2000],
  ['无限循环按一遍算', [{ delay: 250, duration: 1000, iterations: infinite }], 1250],
  ['无限循环、延迟为负的整遍算上', [{ delay: -2000, duration: 4000, iterations: infinite }], 4000],
  ['时长为零（到点才换上）的，生效之后留 1 秒', [{ delay: 2000, duration: 0, iterations: 1 }], 3000],
  ['时长只有 1 毫秒的，从开始录满 1 秒', [{ delay: 2000, duration: 1, iterations: 1 }], 3000],
  ['很短的无限循环照旧录一遍，首尾接得上', [{ delay: 0, duration: 300, iterations: infinite }], 300],
  [
    '不随时间走的（跟着滚动）不影响别的',
    [
      { delay: 0, duration: 'auto', iterations: 1 },
      { delay: 0, duration: 2000, iterations: 1 },
    ],
    2000,
  ],
])('CSS 动画的声明时长：%s', (_label, animations, durationMs) => {
  expect(probe([], animations)).toMatchObject({ count: animations.length, durationMs, inexactCount: 0 });
});

it.each([
  ['写了 end', [smil('dur="1s" repeatCount="indefinite" end="5s"', 0), smil('end="3s"', 0, 'set')], 2],
  ['列了几个开始时刻', [smil('begin="0s;3s" dur="1s"', 0), smil('begin="0s; b.end" dur="1s"', 0)], 2],
  ['写了 min、max', [smil('dur="1s" min="5s"', 0), smil('dur="10s" max="2s"', 0)], 2],
  [
    '接在别的动画的事件后面，事件发出之前没有开始时刻',
    ['a.endEvent', 'a.beginEvent+1s', 'a.repeatEvent', 'a.repeat(2)'].map(begin => smil(`begin="${begin}" dur="1s"`)),
    4,
  ],
  ['只有一个开始时刻、end 是空的，不算', [smil('begin="1s;" end="" dur="1s"', 1)], 0],
  [
    '不会自己开始的（等点击）不算',
    ['click', 'a.click', ''].map(begin => smil(`begin="${begin}" end="5s" dur="1s"`)),
    0,
  ],
])('时长没算上的 SMIL 动画另外数出来：%s', (_label, animations, inexactCount) => {
  expect(probe(animations)).toMatchObject({ count: animations.length, inexactCount });
});

it('SMIL 的时刻是单精度的：停住的结束的时刻比总时长多出的零头不算晚', () => {
  const probed = probe([smil('dur="1.4s" fill="freeze"', 0)], [], Math.fround);
  const plan = planFrames(probed, { fps: 15, maxDurationMs: 8000, maxFrames: 160 });
  expect(plan).toMatchObject({ frameCount: 22, durationMs: 1400 });
  expect(plan.lastMs).toBeCloseTo(1400, 2);
});

it('定格在停住的 SMIL 动画结束那一刻，看到的是结束之后的样子', () => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = '<svg></svg>';
  Object.defineProperty(doc, 'getAnimations', { value: () => [] });
  let micros = 0;
  // 同浏览器：参数是单精度的秒，截成整数微秒，不四舍五入
  Object.assign(doc.querySelector('svg')!, {
    setCurrentTime: (t: number) => (micros = Math.trunc(Math.fround(t) * 1e6)),
  });
  const early = Array.from({ length: 300 }, (_, i) => (i + 1) / 10).filter(end => {
    runInNewContext(seekScript(end), { document: doc });
    return micros < Math.round(end * 1e6);
  });
  expect(early).toEqual([]);
});

it('SMIL 与 CSS 都有时取最晚结束的', () => {
  const css = { delay: 0, duration: 3000, iterations: 1 };
  expect(probe([smil('dur="1s"', 0)], [css])).toMatchObject({ count: 2, durationMs: 3000 });
  expect(probe([smil('dur="4s"', 0)], [css])).toMatchObject({ count: 2, durationMs: 4000 });
});

describe('录几帧，每秒 15 帧', () => {
  const css = (duration: number, iterations = 1, delay = 0, fill = 'forwards') => ({
    delay,
    duration,
    iterations,
    fill,
  });
  const frames = (animations: object[], durationMs?: number, limits: object = {}) =>
    planFrames(probe([], animations), { fps: 15, maxDurationMs: 8000, maxFrames: 160, durationMs, ...limits });

  it.each<[string, object[], number | undefined, number]>([
    ['停在最后样子的多定格一帧在结束那一刻：到结尾才换上的（steps 的最后一格）录得到', [css(2000)], undefined, 31],
    ['fill 写 both 的同样', [css(2000, 1, 0, 'both')], undefined, 31],
    ['停住的有几个，照最晚结束的', [css(2000), css(1000)], undefined, 31],
    [
      '停住的不到 1 秒就结束、录满 1 秒是循环的：不多，多一格循环的就首尾重复',
      [css(300), css(1000, infinite, 0, 'none')],
      undefined,
      15,
    ],
    ['结束后回到原样的不多一帧', [css(2000, 1, 0, 'none')], undefined, 30],
    ['结束那一刻不正好在一帧上的，定格在它后面的一帧', [css(1500, 1, 510)], undefined, 32],
    ['给了时长、正好到它结束的同样', [css(2000)], 2000, 31],
    ['给了时长、正好到时长为零的换上那一刻的同样', [css(0, 1, 2000)], 2000, 31],
    ['时长为零、换上又回到原样的不多一帧', [css(0, 1, 2000, 'none')], 2000, 30],
    ['给的时长不到它结束的照给的', [css(2000)], 1000, 15],
    ['给的时长正好到前一个结束、后一个还没结束的，照前一个', [css(1000), css(2000)], 1000, 16],
    ['给的时长过了它结束的照给的', [css(2000)], 3000, 45],
    ['无限循环的不多一帧，首尾接得上', [css(2000, infinite)], undefined, 30],
    ['停住的先结束、循环的还没录满一遍的，照循环的', [css(1000), css(2000, infinite)], undefined, 30],
    ['到上限还没结束的照上限', [css(9000)], undefined, 120],
    ['上限正好到前一个结束的，照前一个', [css(9000), css(8000)], undefined, 121],
  ])('%s', (_label, animations, durationMs, frameCount) => {
    expect(frames(animations, durationMs).frameCount).toBe(frameCount);
  });

  it('结束那一刻正好在一帧上的不多一帧：2.2 秒、每秒 25 帧', () => {
    expect(frames([css(2200)], undefined, { fps: 25 }).frameCount).toBe(56);
  });

  it('SMIL 停不停住看 fill', () => {
    const limits = { fps: 15, maxDurationMs: 8000, maxFrames: 160 };
    expect(planFrames(probe([smil('dur="2s" fill="freeze"', 0)]), limits).frameCount).toBe(31);
    expect(planFrames(probe([smil('dur="2s"', 0)]), limits).frameCount).toBe(30);
  });

  it('SMIL 没有单次时长的（没写 dur 的 set）换上就不变，给的时长正好到那一刻也录得到；没有尽头的循环不算', () => {
    const limits = { fps: 15, maxDurationMs: 8000, maxFrames: 160, durationMs: 2000 };
    expect(planFrames(probe([smil('', 2, 'set')]), limits).frameCount).toBe(31);
    const loop = smil('dur="1s" repeatCount="indefinite" fill="freeze"', 2);
    expect(planFrames(probe([loop]), limits).frameCount).toBe(30);
  });

  it('帧数受上限收口时按帧数算时长', () => {
    const plan = { frameCount: 30, durationMs: 2000, lastMs: (29 / 15) * 1000 };
    expect(frames([css(2000, infinite)], undefined, { maxFrames: 30 })).toEqual(plan);
    expect(frames([css(4000)], undefined, { maxFrames: 30 })).toEqual({ ...plan, truncatedFrom: 4000 });
  });

  it('停在最后样子的，那个样子要么录得到，要么写明截短：缺省上限下各种帧率与时长都是', () => {
    const missed: string[] = [];
    for (let fps = 1; fps <= 25; fps++)
      for (let ms = 10; ms <= 9000; ms += 10) {
        const plan = planFrames({ durationMs: ms, settledMs: [ms] }, { fps, maxDurationMs: 8000, maxFrames: 160 });
        if (plan.lastMs < ms && plan.truncatedFrom === undefined) missed.push(`每秒 ${fps} 帧、${ms} 毫秒`);
      }
    expect(missed).toEqual([]);
  });

  it('帧数上限去掉的正好是结束那一刻的一帧时，末一帧挪到那一刻，不算截短：8 秒、每秒 20 帧', () => {
    expect(frames([css(8000)], undefined, { fps: 20 })).toEqual({ frameCount: 160, durationMs: 8000, lastMs: 8000 });
  });

  it.each<[string, object[], object, number]>([
    ['结束的时刻不是整毫秒', [css(666.7, 3)], {}, 2000.1],
    ['后一个在时长上限之内、过了帧数上限才结束', [css(6400), css(7000)], { fps: 25 }, 6400],
    ['后一个过了时长上限才结束', [css(6400), css(9000)], { fps: 25 }, 6400],
  ])('末一帧不早于录到的最后一个停住的那一刻：%s', (_label, animations, limits, lastMs) => {
    expect(frames(animations, undefined, limits).lastMs).toBeCloseTo(lastMs, 6);
  });

  it.each<[string, object[], number | undefined, object, number | undefined]>([
    ['声明的超过时长上限', [css(8001)], undefined, {}, 8001],
    ['给的超过时长上限', [css(1000)], 12_000, {}, 12_000],
    ['超过帧数上限', [css(4000)], undefined, { maxFrames: 30 }, 4000],
    ['正好到两个上限的不算', [css(8000, infinite)], undefined, { maxFrames: 120 }, undefined],
    ['没有动画、照缺省时长录的不算', [], undefined, { defaultDurationMs: 9000 }, undefined],
  ])('被上限截短的带上原来的时长：%s', (_label, animations, durationMs, limits, truncatedFrom) => {
    expect(frames(animations, durationMs, limits).truncatedFrom).toBe(truncatedFrom);
  });
});
