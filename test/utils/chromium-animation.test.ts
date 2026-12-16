// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { PAUSE_AND_PROBE } from '../../packages/util-chromium/src/animation.js';

it('嵌套 SVG 内的一项动画只应计一次', () => {
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = '<set></set><svg><animateMotion/><svg><animate/><animateTransform/><set/></svg></svg>';
  Object.assign(doc.querySelector('animate')!, { getSimpleDuration: () => 1.5 });
  Object.defineProperty(doc, 'getAnimations', { value: () => [] });
  expect(runInNewContext(PAUSE_AND_PROBE, { document: doc })).toEqual({ count: 4, durationMs: 1500 });
});
