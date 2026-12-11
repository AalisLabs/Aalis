import { App, type AppOptions } from '../../packages/core/src/index.js';
import { inspectable } from './inspectable-kernel.js';

/** 白盒测试观察真实 App 里那个内核的装配器（读它用 inspectable-kernel 的 activationHost 等） */
export function createInspectableApp(options: AppOptions): App {
  return inspectable(() => new App(options));
}
