import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const CLIENT = `${import.meta.dirname}/../../packages/plugin-webui-client/`;
/** 从前端那个包起找依赖 */
export const client = createRequire(`${CLIENT}package.json`);

/** 画图的框架里跑的脚本，用 Vite 带的 esbuild 打包：它在 jsdom 里跑不了，另起一个进程 */
export const bundleFrame = () =>
  execFileSync(
    process.execPath,
    [
      createRequire(client.resolve('vite')).resolve('esbuild/bin/esbuild'),
      `${CLIENT}src/markdown/mermaid-frame.ts`,
      '--bundle',
      '--format=iife',
      '--log-level=error',
    ],
    { encoding: 'utf-8', maxBuffer: 2 ** 26 },
  );

/**
 * jsdom 不取框架里的脚本：画图的框架装好时替它放上 Mermaid，给了 install 的由它往框架里放。放上之后这个文件里的图都用它，
 * 与页面里一样；install 什么都不放就是脚本没取到
 */
export function serveMermaid(install: (frame: Window) => void): void {
  document.addEventListener(
    'load',
    ({ target }) => {
      if (target instanceof HTMLIFrameElement && target.className === 'mermaid-frame') {
        install(target.contentWindow as Window);
      }
    },
    true,
  );
}
