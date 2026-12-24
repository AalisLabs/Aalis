import { describe, expect, it } from 'vitest';
import {
  buildShell,
  classifySource,
  DRAW_ENTRY,
  type DrawCaps,
  parseSvgCanvas,
  renderRequest,
  resolveCanvas,
} from '../../packages/plugin-draw/src/plan.js';

// ════════════════════════════════════════════════════════════
// 绘图渲染计划（纯函数层）——源分类 / 画布定界 / 渲染请求。
// 画布定界是实测坑的解：内联 SVG 不定死宽高会随视口伸缩。
// 请求放行不在这里：离线渲染库只响应渲染请求里列出的网址（外壳文档，与引用的会话里的图，见 draw-images.test.ts），其余一律中止。
// ════════════════════════════════════════════════════════════

const caps: DrawCaps = { defaultWidth: 800, maxWidth: 1600, maxPixels: 4_000_000, maxSourceBytes: 262144, scale: 2 };

describe('classifySource', () => {
  it('SVG 文档（含 XML 序言/注释/DOCTYPE 前导）→ svg', () => {
    expect(classifySource('<svg viewBox="0 0 1 1"></svg>')).toBe('svg');
    expect(classifySource('  <?xml version="1.0"?>\n<!-- c -->\n<svg></svg>')).toBe('svg');
    expect(classifySource('<!DOCTYPE svg PUBLIC "x"><svg/>')).toBe('svg');
  });

  it('HTML 片段（含内嵌 SVG 的混合写法）→ html', () => {
    expect(classifySource('<div>卡片<svg viewBox="0 0 1 1"/></div>')).toBe('html');
    expect(classifySource('<p>hello</p>')).toBe('html');
    expect(classifySource('随便一段文字')).toBe('html');
  });
});

describe('parseSvgCanvas / resolveCanvas', () => {
  it('width/height 属性直取；请求宽按比例覆盖', () => {
    const svg = '<svg width="400" height="300" viewBox="0 0 400 300"></svg>';
    expect(parseSvgCanvas(svg)).toMatchObject({ width: 400, height: 300 });
    const plan = resolveCanvas(svg, undefined, caps);
    expect([plan.width, plan.height]).toEqual([400, 300]);
    const wide = resolveCanvas(svg, 800, caps);
    expect([wide.width, wide.height]).toEqual([800, 600]);
  });

  it('仅 viewBox：默认宽配纵横比；相对单位宽度被忽略走 viewBox', () => {
    const plan = resolveCanvas('<svg viewBox="0 0 100 50"></svg>', undefined, caps);
    expect([plan.width, plan.height]).toEqual([800, 400]);
    const rel = resolveCanvas('<svg width="50%" viewBox="0 0 100 100"></svg>', undefined, caps);
    expect([rel.width, rel.height]).toEqual([800, 800]);
  });

  it('总像素超限等比缩小；宽度 clamp 到 maxWidth', () => {
    const plan = resolveCanvas('<svg width="4000" height="4000"></svg>', undefined, caps);
    expect(plan.width * (plan.height as number)).toBeLessThanOrEqual(caps.maxPixels);
    expect(plan.width).toBeLessThanOrEqual(caps.maxWidth);
  });

  it.each([
    ['0 0 1 3000', 1_000_000, [18, 54_772]],
    ['0 0 1 5000', 1_000_000, [16, 62_500]],
    ['0 0 1 10000000', 1_000_000, [16, 62_500]],
    ['0 0 10000000 1', 7_281, [455, 16]],
  ])('细长的画布：viewBox="%s" 等比缩小，窄边到下限 16 之后长边按余下的像素收', (viewBox, maxPixels, size) => {
    const plan = resolveCanvas(`<svg viewBox="${viewBox}"></svg>`, undefined, { ...caps, maxPixels });
    expect([plan.width, plan.height]).toEqual(size);
    expect(plan.width * (plan.height as number)).toBeLessThanOrEqual(maxPixels);
  });

  it('根 svg 上的 stroke-width 不当画布宽（\\b 会命中连字符后的 width，实测渲出 16×4800 竖条）', () => {
    const svg = '<svg stroke-width="16" height="600" viewBox="0 0 800 600"><path d="M0 0"/></svg>';
    expect(parseSvgCanvas(svg).width).toBeUndefined();
    const plan = resolveCanvas(svg, undefined, caps);
    // 只有 height + viewBox → 走纵横比路径，按默认宽出 800×600，而不是 16 宽的竖条
    expect([plan.width, plan.height]).toEqual([800, 600]);
    // 真 width 仍取得到（同时带 stroke-width 时不被前者顶掉）
    expect(parseSvgCanvas('<svg stroke-width="16" width="400" height="300"></svg>')).toMatchObject({
      width: 400,
      height: 300,
    });
  });

  it('HTML：宽取参数或默认，高待实测（auto）', () => {
    const plan = resolveCanvas('<div>x</div>', 500, caps);
    expect(plan).toMatchObject({ mode: 'html', width: 500, height: 'auto' });
  });

  it('SVG 外壳把根 SVG 定死为画布尺寸（防随视口伸缩）', () => {
    const plan = resolveCanvas('<svg viewBox="0 0 10 10"><rect/></svg>', 200, caps);
    expect(plan.html).toContain('width:200px;height:200px');
    expect(plan.html).toContain('<svg viewBox="0 0 10 10">');
    expect(buildShell('<p>x</p>', 'html', 640, 'auto')).toContain('width:640px');
  });

  it('外壳写明空图标：不写时浏览器自己要 favicon.ico，会当成 source 里用了没给的', () => {
    for (const mode of ['svg', 'html'] as const) {
      expect(buildShell('', mode, 640, 480)).toContain('<link rel="icon" href="data:,">');
    }
  });
});

describe('renderRequest（交给离线渲染库的请求）', () => {
  it('没引用图时外壳文档是唯一的资源，入口是保留域名下的 https 网址', () => {
    const plan = resolveCanvas('<p>x</p>', 300, caps);
    const req = renderRequest(plan, 2, caps.maxPixels);
    expect(req.entry).toBe(DRAW_ENTRY);
    expect(new URL(DRAW_ENTRY).href).toBe(DRAW_ENTRY);
    expect([...req.resources.keys()]).toEqual([DRAW_ENTRY]);
    expect(new TextDecoder().decode(req.resources.get(DRAW_ENTRY)?.body)).toBe(plan.html);
    expect(req.resources.get(DRAW_ENTRY)?.contentType).toMatch(/^text\/html/);
  });

  it('HTML：视口先按 600 高排版，按 #aalis-draw 量高，限高 = 像素上限 ÷ 宽', () => {
    const plan = resolveCanvas('<p>x</p>', 500, caps);
    const req = renderRequest(plan, 2, 1_000_000);
    expect(req.viewport).toEqual({ width: 500, height: 600, deviceScaleFactor: 2 });
    expect(req.clip).toEqual({ kind: 'element', selector: '#aalis-draw', maxHeight: 2000 });
    // 量高下限 16：外壳给画布定最小高
    expect(plan.html).toContain('min-height:16px');
  });

  it('SVG：视口与限高都是定好的画布高', () => {
    const plan = resolveCanvas('<svg viewBox="0 0 10 5"></svg>', 200, caps);
    const req = renderRequest(plan, 1, caps.maxPixels);
    expect(req.viewport).toEqual({ width: 200, height: 100, deviceScaleFactor: 1 });
    expect(req.clip).toEqual({ kind: 'element', selector: '#aalis-draw', maxHeight: 100 });
  });
});
