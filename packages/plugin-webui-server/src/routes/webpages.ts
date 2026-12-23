// ============================================================
// routes/webpages.ts — 网页组件的文件托管
//
// GET /webpages/:token/<路径> 向插件要一个文件，token 是 owner 点开时随机发的（pages.ts），关掉、再点开、页面撤回后回 404。
// 注册在认证之前，不看 cookie：框架是不透明来源，它的请求带不了登录状态；token 只出现在要登录的回应里。
// 内容是别人写的，一律当不可信：不透明来源（FRAME_SANDBOX），拿不到登录状态，碰不到外层页面，不许联网，免得把「有人在看」报
// 出去。以 / 结尾的取那一层的 index.html；不发 3xx：重定向之后 CSP 只按来源匹配、不看路径。
// ============================================================

import { FRAME_SANDBOX, type WebpageFile } from '@aalis/api-webui';
import type express from 'express';
import { hostedRequest } from './frames.js';

/**
 * 网页的 CSP，与插件前端的各写各的：那里的脚本是随包发布的代码，可以联网、不许内联；这里反过来，内联照跑（单文件网页靠它，
 * eval 不比内联多给什么），取用只到自己的目录与网页里带的 data:、blob:。form-action 不归 default-src 管，另写。
 * 框架自己跳去外站，网页的 CSP 管不了，由外层页面的 CSP 挡（文档级 CSP 只许框架到本服务），所以只许本服务的页面嵌它
 */
function webpageCsp(host: string, token: string): string {
  const own = `${host}/webpages/${token}/`;
  return [
    `sandbox ${FRAME_SANDBOX}`,
    "default-src 'none'",
    `script-src ${own} 'unsafe-inline' 'unsafe-eval'`,
    `style-src ${own} 'unsafe-inline'`,
    `img-src ${own} data: blob:`,
    'font-src data:',
    'media-src data: blob:',
    `connect-src ${own}`,
    "form-action 'none'",
    `frame-ancestors ${host}`,
  ].join('; ');
}

/** fileOf 按 token 与相对路径向插件要一个文件，没有时回 undefined */
export function registerWebpageRoutes(
  expressApp: express.Express,
  fileOf: (token: string, path: string) => Promise<WebpageFile | undefined>,
): void {
  expressApp.use('/webpages/:token', async (req, res) => {
    const hosted = hostedRequest(req, res);
    if (!hosted) return;
    const { host, path } = hosted;
    const { token } = req.params;
    // 单独在标签页里打开的不给：没有外层页面，挡不住它跳去外站
    if (path === undefined || req.headers['sec-fetch-dest'] === 'document') {
      res.status(404).end();
      return;
    }
    let file: WebpageFile | undefined;
    try {
      file = await fileOf(token, path.slice(1).replace(/(^|\/)$/, '$1index.html'));
    } catch {
      // 原因已由登记表记下
      res.status(500).end();
      return;
    }
    if (!file) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', file.type);
    res.setHeader('Content-Length', file.bytes.byteLength);
    res.setHeader('Content-Security-Policy', webpageCsp(host, token));
    // WebRTC、预连接、预解析域名不归 CSP 管：浏览器认得这个头时只许连回来源，重定向与 WebRTC 缺省就拦
    res.setHeader('Connection-Allowlist', '(response-origin)');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // 不透明来源的模块脚本与 fetch 取自己目录下的文件也走 CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    // 关掉之后不能从缓存里再拿出来
    res.setHeader('Cache-Control', 'no-store');
    res.end(file.bytes);
  });
}
