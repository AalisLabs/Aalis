// ============================================================
// holder.ts — 浏览器持有者：浏览器工具与离线渲染共用的换代管理
//
// 两边都按需启动一个 Chromium、换代与停用时关掉它，相同的规则只写在这里，启动参数与报错归调用方（launch）：
// - 单飞：并发的取用共用同一次启动，不各启动一个（后赋值的会盖掉前一个，前一个就没人关了）。
// - 判活：手上的这一代连着才交出。浏览器自己断开（进程崩溃、被杀）时当场换代：页面表这类挂在它上面的东西随即清掉，并照
//   closeChromium 收掉它，清理等它的用户数据目录删完；只从手上摘掉的话，删目录没有人等，宿主随即退出时目录留下。手上的已断开
//   而断开事件还没到的（puppeteer 里连接状态与断开事件在同一拍里变，替身未必），取用时照样换代。
// - 停用：判定只看调用方交进来的停用信号，调用方在停用开始时断开它（浏览器工具交插件这次激活的信号，离线渲染交自己在 dispose
//   开头断开的），同一个信号还交给启动器强杀正在启动的浏览器。断开之后取用报停用：不再启动（这时启动的可能没人关），手上连着的
//   也不交出（清理随即关掉它）。启动途中停用的，启动失败时报停用、不报成启动失败；启动完成的随即关掉、不交出。
// - 换代：换下当前这一代时先清表（onRetire），再照 closeChromium 关它（不等关闭落定，记进 closing）。换下的不是当前这一代
//   （已被换下的旧一代、它迟到的断开事件）什么都不做，不误清新一代的表。新的一代开始启动之前同样清表：换下之后才落进表里、
//   仍挂在旧一代上的（如换代时正在开的页面）一并清掉。
// - 清理（dispose，在停用信号断开之后调）：等在途的启动落定，关手上的这一代，等这里与换代发起的关闭都落定。不清表：使用方在
//   停用，挂在浏览器上的表随它一起丢弃（浏览器工具清表还会给已撤回的页面多推一次重取）。
// ============================================================

import type { Browser } from 'puppeteer';
import { closeChromium } from './launch.js';

export interface BrowserHolderOptions {
  /** 启动新的一代：启动参数与失败时的报错归调用方。停用造成的失败由持有者改报停用，调用方不必为它另写报错 */
  launch: () => Promise<Browser>;
  /** 停用信号：断开之后取用报停用，不再启动 */
  signal: AbortSignal;
  /** 停用之后取用时报的错的消息 */
  stoppedMessage: string;
  /** 浏览器断开时，经 lost 在等的一方报的错的消息；停用时关掉的报 stoppedMessage */
  lostMessage: string;
  /** 清掉挂在上一代上的东西（页面表等）：当前这一代被换下时与新的一代开始启动之前各调一次 */
  onRetire?: () => void;
  /** 浏览器自己断开时记一条告警 */
  logger: { warn(message: string): void };
}

export class BrowserHolder {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private gone = new AbortController();
  /** 这里发起、还没落定的关浏览器（换代、启动完成时已停用、清理）：dispose 等它们落定 */
  private readonly closing = new Set<Promise<void>>();

  constructor(private readonly opts: BrowserHolderOptions) {}

  /** 手上的这一代；没有（还没启动、已被换下、在启动）时为 null */
  get current(): Browser | null {
    return this.browser;
  }

  /**
   * 手上这一代的断开（崩溃、被杀、换代时关掉）。puppeteer 有的等待不听浏览器断开：开页时等新页报上来的要等满 30 秒，关页时等
   * 页面脱离的一直不落定。在等的一方把等待经它套上 abortable，浏览器断开时当场失败。get 交出浏览器时取，换代之后是新一代的
   */
  get lost(): AbortSignal {
    return this.gone.signal;
  }

  /** 取浏览器：手上的这一代连着就交出它，否则启动新的一代（并发的取用共用同一次启动）；停用之后报停用 */
  async get(): Promise<Browser> {
    if (this.opts.signal.aborted) throw new Error(this.opts.stoppedMessage);
    if (this.browser?.connected) return this.browser;
    this.launching ??= this.start().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  /** 换下 browser：它是当前这一代时清表、关它，回 true；不是时什么都不做，回 false */
  retire(browser: Browser): boolean {
    if (this.browser !== browser) return false;
    this.drop();
    return true;
  }

  /** 在停用信号断开之后调：等在途的启动落定，关手上的这一代，等所有关闭落定 */
  async dispose(): Promise<void> {
    await this.launching?.catch(() => {});
    const browser = this.browser;
    this.browser = null;
    if (browser) this.close(browser);
    await Promise.all(this.closing);
  }

  private async start(): Promise<Browser> {
    // 新的一代开始启动之前清表；手上的已断开、断开事件还没到的一并关掉
    this.drop();
    let browser: Browser;
    try {
      browser = await this.opts.launch();
    } catch (err) {
      if (this.opts.signal.aborted) throw new Error(this.opts.stoppedMessage);
      throw err;
    }
    if (this.opts.signal.aborted) {
      this.close(browser);
      throw new Error(this.opts.stoppedMessage);
    }
    this.browser = browser;
    const gone = new AbortController();
    this.gone = gone;
    browser.on('disconnected', () => {
      const { signal, stoppedMessage, lostMessage } = this.opts;
      gone.abort(new Error(signal.aborted ? stoppedMessage : lostMessage));
      if (this.retire(browser)) this.opts.logger.warn('浏览器断开，关闭这一代浏览器，下次调用时重新启动');
    });
    return browser;
  }

  /** 放下手上的这一代：清表，有的话关它 */
  private drop(): void {
    const browser = this.browser;
    this.browser = null;
    this.opts.onRetire?.();
    if (browser) this.close(browser);
  }

  /** 照 closeChromium 关（关不掉的宽限后强杀），记进 closing 直到落定 */
  private close(browser: Browser): void {
    const done = closeChromium(browser).finally(() => this.closing.delete(done));
    this.closing.add(done);
  }
}
