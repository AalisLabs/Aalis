// ============================================================
// plugin-activation.ts — 插件激活路径辅助
//
// 激活的推进与拆卸：
//   - retireBatch：拆卸一批登记
//   - activatePlugin：起一次激活、写下它的结局；初始化失败的交给 deps.fall 拿下
//
// 谁该拿下、谁该起由 PluginManager 定。这里要它做的两件事（拿下一批、得知一条登记放开了）经 deps 传入。
// ============================================================

import type { PluginEntry, PluginState } from '../types/plugin.js';

import type { Activation } from './activation.js';
import type { ActivationHost } from './activation-host.js';
import { closeActivations } from './close-plan.js';
import { missingRequiredService } from '../composition/binding.js';
import type { DefinitionSpec } from '../composition/plugin-definition.js';
import { cloneConfigObject } from '../infrastructure/config-values.js';
import { type Logger, type LogWriter, quietLogger, summarizeError } from '../infrastructure/logger.js';

/**
 * 注册表里的记录：公开的 {@link PluginEntry} 加上登记时取定的定义、子日志器与这次激活（不进公开类型）。
 * 失败只存一份 failure，error 在投影时现算。failure 只在激活失败、转 error 的那个同步段里写入，离开 error 的 enable、disable、
 * bounce 都先清掉它：pending、activating、active、disabled 下它恒为空，激活成功与回到 pending 时不必再清
 */
export interface PluginRecord extends Omit<PluginEntry, 'error'> {
  /** 登记时取定的定义：core 只读它，不回到 definition 上现读 */
  readonly spec: DefinitionSpec;
  /** 登记时派生的子日志器：这条登记的每次激活都用它 */
  readonly logger: Logger;
  /** 登记序：先登记的小。随别的激活一起被拿下的几条按它从大到小关（见 PluginManager 的 #closure） */
  readonly order: number;
  activation?: Activation;
  /** 最近起的那次激活落定（见 PluginManager 的 #start）；没起过为空 */
  landing?: Promise<void>;
}

/**
 * activatePlugin 与 retireBatch 要用的几样东西。entry 与目标态按位置传，其余统一收在这里，
 * 由 PluginManager 构造一次、各函数按需读取。
 */
export interface ActivationDeps {
  host: ActivationHost;
  logger: LogWriter;
  /** 拿下 entry（写成 target），连同去掉它之后站不住的活插件，不等它们关完（见 PluginManager 的 #takeDown） */
  fall(entry: PluginRecord, target: PluginState): void;
  /** entry 被拿下的那次激活关完了（拿下时没有激活的当场就是）：同一个 id 可以再起 */
  released(entry: PluginRecord): void;
}

/**
 * 拆卸只有这一种写法：先写目标态 → 拆激活 → 清引用。单条也走这里。
 *
 * 并发正确性全靠这三步的**顺序**：漏一步或抄错顺序，并发的两次写入就会互相盖掉。约定只有一条：
 * 「拆卸不许手写，调本函数」——由 test/architecture/state-write-sites.test.ts 核对各文件的状态写入处数，自动检查。
 *
 * - 先写目标态：拆卸 await 期间并发管理操作的写入必须写在后面（以管理动作写下的状态为准）。activatePlugin 让不让位不看它，看这次激活
 *   有没有进关闭计划（紧接着的 closeActivations 同步段里排进去）。
 * - 还在初始化的激活同样拆：排进计划后它的 signal 立即 abort，收尾段等 apply 落定（Resources.drain）。
 * - 清引用按激活各自做：一个激活关完就清它那条登记上的引用，不等同批的别人，同一个 id 随即可以再起（deps.released）；
 *   没有激活可拆的登记写完目标态当场就是这样。排定关闭次序时抛出的（planClose：编排层自身出错，这时一个阶段都还没有执行），
 *   各激活的 disposeAsync() 照样落定（closeActivations 的 finally），引用不会一直挂着（否则这条登记再也起不了新的激活）。
 * - 清引用之前先看登记上挂的还是不是这次激活：一次激活可能被不止一批拿下，各挂一条回调，头一条清掉引用、放开登记，
 *   其余的什么都不做。后一批拿下的若是已经关完、引用还没清的激活，它的回调可能排在一次评估之后，那时同一个 id 可能
 *   已经再起，登记上挂的是新的激活。
 *
 * 「拆激活」对整批统一编排：消费者先于它依赖的提供者关闭，归属与服务依赖一起决定顺序
 * （见 close-plan.ts）。同一批要停的插件必须一起传入：分开传的各成一张计划，提供者那张不等排它时还没开始关的使用方。
 * entries 的给定次序是无依赖关系时的关闭次序。
 *
 * @param targetState 整批的目标态，或按登记给（管理动作的主体另有目标态，同批的其余插件转 pending）
 * @param planRoot 停机时传根激活：宿主的根绑定（app.bind）与全部插件进同一张计划，
 *   宿主的收尾因此排在它用到的插件关闭之前。
 */
export async function retireBatch(
  entries: PluginRecord[],
  targetState: PluginState | ((entry: PluginRecord) => PluginState),
  deps: ActivationDeps,
  opts?: { planRoot?: Activation },
): Promise<void> {
  const closing: Array<{ entry: PluginRecord; activation: Activation }> = [];
  for (const entry of entries) {
    entry.state = typeof targetState === 'function' ? targetState(entry) : targetState;
    if (entry.activation) closing.push({ entry, activation: entry.activation });
    else deps.released(entry);
  }
  // 停机时宿主的根激活排在最后（它名下其余的激活随它补进计划）
  const roots = closing.map(item => item.activation);
  if (opts?.planRoot) roots.push(opts.planRoot);
  // 返回时各激活都已排进关闭计划（closeActivations 的同步段），disposeAsync 拿到的是那张计划关完它
  const closed = closeActivations(roots, deps.logger);
  for (const { entry, activation } of closing)
    void activation.disposeAsync().then(() => {
      if (entry.activation !== activation) return;
      entry.activation = undefined;
      deps.released(entry);
    });
  try {
    await closed;
  } catch (err) {
    deps.logger.error('拆卸抛错:', err);
  }
}

/**
 * 激活一个 pending 插件：建激活 → 拷配置、装配、调 apply。
 *
 * 返回的 Promise 在 apply 落定、这次激活的状态写完时落定：写下 active；或初始化失败、已发起回滚（不等回滚关完：等它的
 * 调用方若正在同一批里等着关，会与这一批互等）；或发现这次激活已被拿下。
 * 本次 required 依赖的 use 句柄抛出不可用错误：登记回到 pending，这次激活清理完之后再按依赖重新激活，不计次数。其余失败记下原因、
 * 转为 error 态，之后的评估不会重试。两种都交给 deps.fall 拿下：它已经发布的服务可能已有插件靠着起来了，那些插件随它同一批被拿下、
 * 先关完，它才回滚。
 * 激活期间已被拿下的不改登记，目标态归拿下它的那张关闭计划。
 * 前置条件（唯一调用方 PluginManager.#start，在同一个同步段里已判定）：entry 为 pending、旧激活已清，required 服务都有没在关的提供者。
 * 同步段返回时 entry.activation 已是本次激活。
 */
export async function activatePlugin(entry: PluginRecord, deps: ActivationDeps): Promise<void> {
  const { host, logger } = deps;

  // 建激活记录、写状态、挂记录在同一个同步段里做完，中间不执行外来代码：之后的外来代码（拷配置时的陷阱、装配函数、apply）
  // 里发起的管理动作，拿下的都是挂好的这次激活，下方照常让位。日志器与其他内置服务一样每次激活一份：登记时派生的那一个
  // 每次激活包一层新的，插件就地改它、改它再派生出的子日志器，都只影响本次激活
  const activation = host.create(entry.instanceId, quietLogger(entry.logger));
  entry.state = 'activating';
  entry.activation = activation;
  try {
    // 配置同样每次激活一份：插件改它只影响本次激活，碰不到注册表与下一次激活。按引用透传的叶子此刻可能
    // 读不了（如登记后被撤销的 Proxy），照激活失败转 error
    activation.config = cloneConfigObject(entry.config);
    // 按取定的 uses 装配。拷配置的陷阱里已被拿下的不装配，装配函数里已被拿下的不调 apply，都由下方让位
    const caps = activation.resources.disposed ? undefined : host.bind(activation, entry.spec.uses);
    if (caps && !activation.resources.disposed) {
      // this 仍是定义对象。登记后再 await，让拆卸路径能先等 apply 落定（见 Resources.trackInitialization）
      const applying = Promise.resolve(Reflect.apply(entry.spec.apply, entry.definition, [caps]));
      activation.resources.trackInitialization(applying);
      await applying;
    }

    // 看是否已被拿下：本次激活已排进某张关闭计划，拆卸与目标态归那张计划，本次激活的收尾（置 active / 报 error）
    // 全部让位。拿下都经 retireBatch（管理动作、依赖丢失、所靠的提供者初始化失败、停机），表现为本激活已开始关闭：改写 state 与
    // 排进计划在同一同步段（closeActivations 的第一句）。检查与下方各写入之间无 await，中间插不进别的代码
    if (activation.resources.disposed) {
      logger.debug(`插件 "${entry.instanceId}" 激活期间已被拿下（现在是 ${entry.state}），本次激活不再写状态`);
      return;
    }

    entry.state = 'active';
    logger.info(`插件已激活: ${entry.instanceId}`);
  } catch (err) {
    // 已被拿下的同上：apply 拒绝也不改状态，资源由拿下它的那张计划回滚
    if (activation.resources.disposed) {
      logger.debug(`插件 "${entry.instanceId}" 激活中止，此前已被拿下（现在是 ${entry.state}）:`, err);
      return;
    }
    const missing = missingRequiredService(err, activation.resources, entry.spec.required);
    if (missing !== undefined) {
      logger.debug(`插件 "${entry.instanceId}" 初始化期间 required 服务不可用（缺 "${missing}"），清理后等待依赖恢复`);
      deps.fall(entry, 'pending');
      return;
    }
    logger.error(`插件 "${entry.instanceId}" 激活失败:`, err);
    // 抛出 undefined 时没有原值可存：换成说明它的 Error，免得 error 态没有原因
    entry.failure = err === undefined ? new Error(summarizeError(err)) : err;
    deps.fall(entry, 'error');
  }
}
