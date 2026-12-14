// ============================================================
// plugin-activation.ts — 登记的记录与一次激活的推进
//
//   - PluginRecord / stateOf：注册表里记什么、显示的状态怎么由它现算
//   - activatePlugin：起一次激活、写下它的结局；初始化失败的交给 deps.fall 拿下
//
// 谁该拿下、谁该起由 PluginManager 定。这里要它做的三件事（拿下一条登记、得知它的激活关完了、得知正在关的激活少等了一个）经 deps 传入。
// ============================================================

import type { PluginEntry, PluginState } from '../types/plugin.js';

import { adopt } from '../resources/disposable-chain.js';
import type { Report } from '../resources/report.js';

import { missingRequiredService } from '../composition/binding.js';
import type { DefinitionSpec } from '../composition/plugin-definition.js';

import type { Activation } from './activation.js';
import type { ActivationHost } from './activation-host.js';

/**
 * 注册表里的记录：公开的 {@link PluginEntry} 里的定义、id 与失败，加上取定的定义、目标与这次激活
 * （不进公开类型）。显示的状态不存，由 {@link stateOf} 现算；失败只存抛出的原值 failure。
 * failure 只在激活失败的那个同步段里写入，enable、disable、reload 都先清掉它
 */
export interface PluginRecord extends Omit<PluginEntry, 'state'> {
  /** 从 definition 取定的定义（登记时，换定义的重载时再取一次）：内核只读它，不回到 definition 上现读 */
  spec: DefinitionSpec;
  /** 目标：启用或停用 */
  enabled: boolean;
  /** 被卸载或被停机关掉：不再起。卸载的在激活关完时离开注册表，停机关掉的留着 */
  disposed?: 'unload' | 'stop';
  activation?: Activation;
  /** 最近起的那次激活落定（见 PluginManager 的 #start）；没起过为空 */
  landing?: Promise<void>;
}

/** 一条登记此刻显示的状态（各值的含义见 {@link PluginState}） */
export function stateOf(entry: PluginRecord): PluginState {
  const { activation } = entry;
  if (activation) return activation.resources.disposed ? 'deactivating' : activation.ready ? 'active' : 'activating';
  if (entry.disposed) return 'disposed';
  if (!entry.enabled) return 'disabled';
  return entry.failure === undefined ? 'pending' : 'error';
}

/** activatePlugin 要用的几样东西，由 PluginManager 构造一次 */
export interface ActivationDeps {
  host: ActivationHost;
  /** 管理器的出口（推迟交出的那一种）：这次激活的经过与结局记在它的实例 id 名下 */
  report: Report;
  /** 拿下 entry 的这次激活，连同去掉它之后站不住的活插件，不等它们关完（见 PluginManager 的 #takeDown） */
  fall(entry: PluginRecord): void;
  /** entry 的激活关完了：同一个 id 可以再起。在它关完的那个同步段里调用 */
  released(entry: PluginRecord): void;
  /** 一次正在关的激活在等的别的激活少了一个：状态订阅方要重读（见 Activation.progressed） */
  progressed(): void;
}

/**
 * 激活一个 pending 插件：建激活 → 装配、调 apply。
 *
 * 返回的 Promise 在 apply 落定、这次激活的结局写完时落定：记为已成功返回；或初始化失败、已发起回滚（不等回滚关完：等它的
 * 调用方若正在同一批里等着关，会与这一批互等）；或发现这次激活已被定下要关。
 * 本次 required 依赖的 use 句柄抛出不可用错误：不记失败，这次激活关完之后登记回到 pending、按依赖重新激活，不计次数。其余失败
 * 记下原因，这次激活关完之后登记是 error 态，之后的评估不会重试。两种都交给 deps.fall 拿下：它已经发布的服务可能已有插件靠着
 * 起来了，那些插件随它一起被定下要关、先关完，它才回滚。
 * 激活期间已被定下要关的不改登记，去向归定下它的那一处。
 * 前置条件（唯一调用方 PluginManager.#start，在同一个同步段里已判定）：entry 是 pending，required 服务都有没在关的提供者。
 * 同步段返回时 entry.activation 已是本次激活。这次激活从头到尾用它起来这一刻登记上的定义：之后重载换上的新定义归下一次。
 */
export async function activatePlugin(entry: PluginRecord, deps: ActivationDeps): Promise<void> {
  const { host, report } = deps;
  const { definition, spec, instanceId } = entry;

  // 建激活记录、挂记录、记下它必需的服务在同一个同步段里做完，中间不执行外来代码：之后的外来代码（装配函数、apply）
  // 里发起的管理动作，拿下的都是挂好的这次激活，关闭的先后已经把它算作这些服务的使用方，下方照常让位
  const activation = host.create(instanceId, () => deps.released(entry), deps.progressed);
  entry.activation = activation;
  for (const name of spec.required) activation.required.add(name);
  try {
    // 按取定的各项依赖装配。装配函数里已被定下要关的不调 apply，由下方让位
    const caps = host.assemble(activation, spec.deps);
    if (!activation.resources.disposed) {
      // this 仍是定义对象。交回的值接成内核自己的 Promise（见 adopt），交给资源记录再 await：关闭要等 apply 落定才清理
      // （见 Resources.trackInitialization）
      const applying = adopt(Reflect.apply(spec.apply, definition, [caps]));
      activation.resources.trackInitialization(applying);
      await applying;
    }

    // 看是否已被定下要关（管理动作、依赖丢失、所靠的提供者初始化失败、停机）：去向归定下它的那一处，本次激活不再写结局。
    // 检查与下方各写入之间无 await，中间插不进别的代码
    if (activation.resources.disposed) {
      report('debug', instanceId, `插件 "${instanceId}" 激活期间已被定下要关，本次激活不再写结局`);
      return;
    }

    activation.ready = true;
    report('info', instanceId, `插件已激活: ${instanceId}`);
  } catch (err) {
    // 已被定下要关的同上：apply 拒绝也不记失败，资源由定下它的那一处回滚
    if (activation.resources.disposed) {
      report('debug', instanceId, `插件 "${instanceId}" 激活中止，此前已被定下要关:`, err);
      return;
    }
    const missing = missingRequiredService(err, activation.resources);
    if (missing !== undefined) {
      const note = `插件 "${instanceId}" 初始化期间 required 服务不可用（缺 "${missing}"），清理后等待依赖恢复`;
      report('debug', instanceId, note);
    } else {
      report('error', instanceId, `插件 "${instanceId}" 激活失败:`, err);
      // 抛出 undefined 时没有原值可存：换成说明它的 Error，免得 error 态没有原因
      entry.failure = err === undefined ? new Error('undefined') : err;
    }
    deps.fall(entry);
  }
}
