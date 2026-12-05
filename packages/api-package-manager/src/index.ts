// ============================================================
// @aalis/api-package-manager — 包管理契约
//
// 消费方（如 WebUI 市场）以 optional(packageManager) 声明，缺席时自行降级。
// ============================================================

import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

/**
 * 包管理服务：在项目根 `dependencies` 里装卸插件。
 *
 * 根 `dependencies` 是加载器**唯一**的发现来源，所以装卸都落在那里。
 *
 * 这些操作涉及子进程（npm），不属于 core 内核职责，因此从 App 抽出到独立插件；
 * 底层子进程统一走 api-process。
 */
export interface PackageManagerService {
  /** 装进根 `dependencies` + node_modules，随后 rescan 让加载器发现它；只接受插件与前端界面包 */
  install(npmPkg: string): Promise<InstallResult>;
  /**
   * 从根 `dependencies` 摘掉并 npm uninstall，卸掉它的全部实例并清掉它们的停用标记。卸实例只发起、不等它们关完，返回时
   * 它们可能还在关；闸在服务层（类型 / 撤销通道 / 来源 /
   * 服务依赖者）。配置文档没写成时包已卸掉，ok 仍为 true，message 写明原因与要手动处理的残留。插件名被宿主直接登记的插件
   * 占着（不是从这个包加载的）时只卸包，那个插件的实例与配置不动
   */
  uninstall(pluginName: string, options?: UninstallOptions): Promise<{ ok: boolean; message: string | TextRef }>;
  /**
   * 卸载 name 会打断哪些插件：name 正在提供（它的某个实例登记着）或马上就提供（它有实例在激活、正在关，或 pending 而只是在等，按
   * api-doctor 的共享判据；会提供什么按包清单的声明）的某服务没有别的登记方（宿主的根或别的插件）在提供，而它们 required
   * 该服务（已禁用的不算）；name 的实例都没在提供、也不会马上提供时（失败、停用、pending 而缺服务、在运行却没登记）卸掉它
   * 断不了谁，为空。卸载闸与市场的卸载前预警共用这一份判定。name 是插件名，即包名；这个名字被宿主直接登记的插件占着时卸的
   * 只是包，为空。
   */
  serviceDependents(name: string): string[];
  /**
   * 安装与更新实际使用的 npm 源：在项目根执行 `npm config get registry` 的结果（去掉尾部斜杠），首次成功后缓存。
   * 查询失败时拒绝且不缓存，下次调用重查。市场的最新版与「可更新」按它查，才与真正装到的版本一致；
   * 作用域源（`@scope:registry`）不在此列。
   */
  registry(): Promise<string>;
  /**
   * 批量更新到指定版本，随后让新代码生效：只改了点名的包（装前装后都读得到已装的树，别的包版本都没变）、点名的又都是经
   * 插件来源加载的插件、都不承载撤销通道（市场页、它的服务端与包管理自己）时，逐个经插件来源的 reload 原地换上，全部换上
   * 就不重启；有一个的新代码导入失败（插件来源记下了原因）时装回更新前的版本（与重启回滚同一份：还原 package.json 与锁文件、
   * 钉回旧版装一遍），`ok` 为 false、message 写出原因，排在它前面已换上新代码的随重启换回；其余情形重启进程接管。原地换上
   * 要关掉点名的包这一次的激活：调用方不点名自己所在的包，否则关闭时等这次调用就等不到头。
   *
   * **必须整批提交**，不能每个包各调一次：
   * - peer 冲突只有对整张版本映射一次预检才能发现（A@new 要 core>=0.10、B@new 要
   *   core<0.10，逐个预检各自都过，一起装才冲突）；
   * - 要重启时重启次数恒为 1，与改了多少个包无关。逐个更新 = 重启 N 次，且中间态是半新半旧。
   *
   * `restarting` 时进程即将重启——此时 HTTP 响应要抢在进程退出前发出：`ok` 为 true 是已提交安装、重启接管，`ok` 为 false
   * 是新代码导入失败、装回旧版之后为换回已换上的新代码而重启。原地换上的 `restarting` 为假。
   */
  update(targets: UpdateTarget[]): Promise<UpdateResult>;
}

/** 安装的结果。给人看的 message 可以是文字对象（@aalis/schema-i18n），出口按读者语言渲染；装卸与更新的结果同此 */
export interface InstallResult {
  ok: boolean;
  message: string | TextRef;
  /**
   * 装上的插件已登记时是它的主实例 id（插件名即包名），界面据它打开这个插件；
   * 前端界面这类不进插件列表的包、以及没装成的不给
   */
  plugin?: string;
}

/** 卸载的选项 */
export interface UninstallOptions {
  /**
   * 同时删掉它各实例在配置文档里的配置段，落盘后只有这些段引用的密钥随之删除。缺省为 false：配置段与密钥留着，
   * 重装后照原配置启动，与在终端里 npm uninstall 一致
   */
  removeConfig?: boolean;
}

/** 一个待更新目标：包名 + 目标版本（不带范围符，由调用方从市场卡片取安装源上的 latest）。 */
export interface UpdateTarget {
  name: string;
  version: string;
}

export interface UpdateResult {
  ok: boolean;
  message: string | TextRef;
  /** 预检失败时的逐条冲突说明（npm dry-run 的报告摘要），供前端直接展示。 */
  conflicts?: Array<string | TextRef>;
  /** 本次是否会重启进程。restarting 时前端应进入「等待重连」状态，ok 为 false 时也一样（见 update）。 */
  restarting?: boolean;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const packageManager = defineService<PackageManagerService>('package-manager');
