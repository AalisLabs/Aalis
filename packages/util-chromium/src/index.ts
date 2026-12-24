// ============================================================
// @aalis/util-chromium — 启动 Chromium
//
// 浏览器工具与绘图共用：
// - launchChromium：两边相同的启动参数（沙箱、信号、管道等）只写在这里，调用方只加自己的参数，见 launch.ts 头注释；
//   bundledChromePath 给出 puppeteer 自带的 Chrome 在哪（配置指定了别的可执行文件或别的浏览器时没有），供调用方判断要不要装；
//   bundledChromeInstallCommand 给出手动安装的命令，写进报错。
// - installBundledChrome：下载自带的 Chrome，先装进缓存里的临时目录、装完整体改名到位，见 install.ts 头注释；命令行由调用方
//   经自己的进程服务跑。
// - closeChromium：关掉 launchChromium 启动的浏览器，先体面关，宽限内没关完就强杀浏览器进程，见 launch.ts。
// - BrowserHolder：浏览器持有者，单飞启动、判活、停用后拒起、换代与清理，浏览器工具与离线渲染共用，见 holder.ts 头注释。
// - OfflineRenderer：离线渲染。无头浏览器只响应调用方列出的资源、不连网，每次渲染新建并关闭浏览器上下文，
//   产出截图或逐帧定格。引擎与封网设计见 engine.ts 头注释。
// - abortable：等浏览器上的活时理会调用方的取消，一取消就不再等，活照常收尾；离线渲染与浏览器工具共用。
// ============================================================

export type { Browser, BrowserContext, Page, Target } from 'puppeteer';
export type { AnimationOptions, FramesResult } from './animation.js';
export {
  abortable,
  OfflineRenderer,
  type OfflineRendererOptions,
  type RenderClip,
  type RenderedPng,
  type RenderRequest,
  type RenderResource,
  RenderUnavailableError,
  type RequestedUrls,
  StepTimeoutError,
} from './engine.js';
export { BrowserHolder, type BrowserHolderOptions } from './holder.js';
export { type ChromeInstallRun, installBundledChrome } from './install.js';
export {
  bundledChromeInstallCommand,
  bundledChromePath,
  ChromiumLaunchError,
  type ChromiumLaunchOptions,
  ChromiumSetupError,
  closeChromium,
  launchChromium,
} from './launch.js';
