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
