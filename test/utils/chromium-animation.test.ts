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

/** 一段 SMIL 动画：属性照写，开始与单次时长由替身交回（取不到的抛错，同浏览器） */
const smil = (attrs: string, start: number | undefined, duration: number) => ({ attrs, start, duration });
it.each([
  ['晚开始的算到它结束', [smil('', 0, 1), smil('', 1, 1)], 2000],
  ['有限次的乘上次数', [smil('repeatCount="2.5"', 0.5, 1)], 3000],
  ['无限循环按一遍算', [smil('repeatCount="indefinite"', 0.25, 1)], 1250],
  ['开始在零之前的整遍算上', [smil('repeatCount="indefinite"', -0.5, 1)], 1000],
  ['不会自己开始的（等点击）不算', [smil('', undefined, 9), smil('', 0, 1)], 1000],
])('SMIL 动画的声明时长：%s', (_label, animations, durationMs) => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = `<svg>${animations.map(a => `<animate ${a.attrs}/>`).join('')}</svg>`;
  for (const [i, el] of [...doc.querySelectorAll('animate')].entries()) {
    const { start, duration } = animations[i];
    Object.assign(el, {
      getSimpleDuration: () => duration,
      getStartTime: () => {
        if (start === undefined) throw new Error('No current interval.');
        return start;
      },
    });
  }
  Object.defineProperty(doc, 'getAnimations', { value: () => [] });
  expect(runInNewContext(PAUSE_AND_PROBE, { document: doc })).toEqual({ count: animations.length, durationMs });
});
