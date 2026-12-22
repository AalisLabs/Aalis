// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { PAUSE_AND_PROBE } from '../../packages/util-chromium/src/animation.js';

it('嵌套 SVG 内的一项动画只应计一次', () => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = '<set></set><svg><animateMotion/><svg><animate/><animateTransform/><set/></svg></svg>';
  Object.assign(doc.querySelector('animate')!, { getStartTime: () => 0, getSimpleDuration: () => 1.5 });
  Object.defineProperty(doc, 'getAnimations', { value: () => [] });
  expect(runInNewContext(PAUSE_AND_PROBE, { document: doc })).toEqual({ count: 4, durationMs: 1500 });
});

/** 一段 SMIL 动画：属性照写，开始由替身交回，不会自己开始的给 undefined */
const smil = (attrs: string, start?: number, tag = 'animate') => ({ attrs, start, tag });
const infinite = Number.POSITIVE_INFINITY;
/**
 * 探测这份文档的时长。取不到的抛错，同浏览器：没有当前区间时 getStartTime 抛，dur 没写、不认得或是 indefinite 时
 * getSimpleDuration 抛；后者照元素自己的 dur 属性作答
 */
function probe(smils: ReturnType<typeof smil>[], css: object[] = []) {
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = `<svg>${smils.map(a => `<${a.tag} ${a.attrs}></${a.tag}>`).join('')}</svg>`;
  Object.assign(SVGElement.prototype, {
    getSimpleDuration(this: Element) {
      const [, value, unit] = this.getAttribute('dur')?.match(/^([\d.]+)(ms|min|s)$/) ?? [];
      if (!value) throw new Error('No simple duration defined.');
      return Number(value) * { ms: 0.001, s: 1, min: 60 }[unit as 's'];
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
  expect(probe(animations)).toEqual({ count: animations.length, durationMs });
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
  expect(probe([], animations)).toEqual({ count: animations.length, durationMs });
});

it('SMIL 与 CSS 都有时取最晚结束的', () => {
  const css = { delay: 0, duration: 3000, iterations: 1 };
  expect(probe([smil('dur="1s"', 0)], [css])).toEqual({ count: 2, durationMs: 3000 });
  expect(probe([smil('dur="4s"', 0)], [css])).toEqual({ count: 2, durationMs: 4000 });
});
