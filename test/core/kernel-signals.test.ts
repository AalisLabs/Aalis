import { describe, expect, it } from 'vitest';
import type { KernelSignal } from '../../packages/core/src/index.js';
import { signalLine } from '../../packages/core/src/kernel-signals.js';
import { checkCodesDoc } from '../helpers/kernel-codes-doc.js';

// 内核只报代号，级别与句子由 core 定：每个代号记成哪一级、哪一句，附带的错误原样跟在后面。

const boom = new Error('boom');
type Signals = { [C in KernelSignal['code']]: [Omit<Extract<KernelSignal, { code: C }>, 'code'>, ...unknown[]][] };

const LINES = {
  'kernel-stopping': [[{ instance: '' }, 'info', '正在停止...']],
  'kernel-stopped': [[{ instance: '' }, 'info', '已停止']],
  'plugin-registered': [
    [{ instance: 'p', disabled: false }, 'info', '插件已注册: p'],
    [{ instance: 'p', disabled: true }, 'info', '插件已注册(停用): p'],
  ],
  'plugin-register-invalid': [
    [{ instance: '', error: boom }, 'error', '插件的定义或登记选项无效，拒绝注册:', boom],
    // 抛出的是 undefined 也照样跟着
    [{ instance: 'p', error: undefined }, 'error', '插件的定义或登记选项无效，拒绝注册:', undefined],
  ],
  'instance-occupied': [[{ instance: 'p' }, 'warn', '实例 id "p" 已被占用，跳过']],
  'plugin-enabled': [[{ instance: 'p' }, 'info', '插件已启用: p']],
  'plugin-disabled': [[{ instance: 'p' }, 'info', '插件已停用: p']],
  'plugin-unloaded': [[{ instance: 'p' }, 'info', '插件已卸载: p']],
  'plugin-reload-invalid': [[{ instance: 'p', error: boom }, 'warn', 'reload: 插件 "p" 的新定义无效，不重载:', boom]],
  'action-refused': [
    [{ instance: 'p', action: 'enable', reason: 'absent' }, 'debug', 'enable: 插件 "p" 不在注册表'],
    [{ instance: 'p', action: 'register', reason: 'stopping' }, 'debug', 'register: 插件 "p" 处于停机态'],
    [{ instance: 'p', action: 'reload', reason: 'unloading' }, 'debug', 'reload: 插件 "p" 卸载在途'],
  ],
  'plugin-activated': [[{ instance: 'p' }, 'info', '插件已激活: p']],
  'activation-failed': [[{ instance: 'p', error: boom }, 'error', '插件 "p" 激活失败:', boom]],
  'activation-waiting': [
    [{ instance: 'p', service: 's' }, 'debug', '插件 "p" 初始化期间 required 服务不可用（缺 "s"），清理后等待依赖恢复'],
  ],
  'activation-superseded': [[{ instance: 'p' }, 'debug', '插件 "p" 激活期间已被定下要关，本次激活不再写结局']],
  'activation-aborted': [[{ instance: 'p', error: boom }, 'debug', '插件 "p" 激活中止，此前已被定下要关:', boom]],
  'dependency-lost': [[{ instance: 'p', service: 's' }, 'info', '依赖 "s" 不可用，插件回到等待: p']],
  'required-cycle': [
    [
      { instance: '', instances: ['a', 'b'] },
      'warn',
      '关闭先后：required 依赖互相等 [a, b]，这几个一起开始关，各自清理时对方的服务已不在',
    ],
  ],
  'service-registered': [
    [{ instance: 'p', service: 's' }, 'debug', '服务已注册: s'],
    [{ instance: 'p', service: 's', entryId: 'p:b' }, 'debug', '服务已注册: s（p:b）'],
    [{ instance: 'p', service: 's', entryId: '' }, 'debug', '服务已注册: s（）'],
  ],
  'registration-refused': [
    [
      { instance: 'p', kind: 'provide', service: 's' },
      'warn',
      '激活 "p" 正在关，不再收新的登记（头一条被拒的是 provide("s")）',
    ],
    [
      { instance: 'p', kind: 'follow', service: 's' },
      'warn',
      '激活 "p" 正在关，不再收新的登记（头一条被拒的是 s 的跟随）',
    ],
    [
      { instance: 'p', kind: 'registrar', service: 's', key: 'k' },
      'warn',
      '激活 "p" 正在关，不再收新的登记（头一条被拒的是 s 登记 "k"）',
    ],
    // 宿主根的登记位次是空串，它的激活叫 root
    [
      { instance: '', kind: 'watch', service: 's' },
      'warn',
      '激活 "root" 正在关，不再收新的登记（头一条被拒的是 s 的 watch）',
    ],
  ],
  'registration-failed': [
    [{ instance: 'p', service: 's', key: 'k', error: boom }, 'warn', 's 登记 "k" 失败（保留待重试）:', boom],
  ],
  'follow-failed': [
    [{ instance: 'p', service: 's', error: boom }, 'warn', 's 跟随回调抛错（订阅保持，等下次提供者变更）:', boom],
  ],
  'watch-failed': [[{ instance: 'p', service: 's', error: boom }, 'warn', 's 的 watch 回调抛错（已忽略）:', boom]],
  'cleanup-failed': [
    [{ instance: 'p', label: 'tidy', index: 1, error: boom }, 'warn', '清理 [tidy] 抛错（已忽略）:', boom],
    [{ instance: 'p', index: 0, error: boom }, 'warn', '清理 [#0] 抛错（已忽略）:', boom],
    [{ instance: 'p', label: '', index: 2, error: boom }, 'warn', '清理 [#2] 抛错（已忽略）:', boom],
  ],
  'cleanup-late': [
    [{ instance: 'p', label: 'tidy' }, 'warn', '激活 "p" 已过了这一段，迟到登记的清理 [tidy] 就地执行'],
    [{ instance: '' }, 'warn', '激活 "root" 已过了这一段，迟到登记的清理 就地执行'],
  ],
  'withdraw-threw': [
    [{ instance: 'p', service: 's', error: boom }, 'warn', 's 撤回抛错（已忽略）:', boom],
    [{ instance: 'p', service: 's', key: 'k', error: boom }, 'warn', 's "k" 撤回抛错（已忽略）:', boom],
    [{ instance: 'p', service: 's', key: '', error: boom }, 'warn', 's "" 撤回抛错（已忽略）:', boom],
    [{ instance: 'p', label: 'tidy', error: boom }, 'warn', '迟到登记的清理 [tidy] 撤回抛错（已忽略）:', boom],
    [{ instance: 'p', error: boom }, 'warn', '迟到登记的清理 撤回抛错（已忽略）:', boom],
  ],
  'withdraw-rejected': [
    [{ instance: 'p', service: 's', error: boom }, 'warn', 's 撤回拒绝（已忽略）:', boom],
    [{ instance: 'p', service: 's', key: 'k', error: boom }, 'warn', 's "k" 撤回拒绝（已忽略）:', boom],
    [{ instance: 'p', label: 'tidy', error: boom }, 'warn', '迟到登记的清理 [tidy] 撤回拒绝（已忽略）:', boom],
  ],
} satisfies Signals;

describe('signalLine：内核报的每个代号记成什么日志', () => {
  it.each(
    Object.entries(LINES).flatMap(([code, samples]) =>
      samples.map(([data, ...line]) => ({ signal: { code, ...data } as KernelSignal, line })),
    ),
  )('$signal.code：$line.0 $line.1', ({ signal, line }) => {
    const written = signalLine(signal);
    expect(written).toEqual(line);
    // 错误是原来那一个，不是拷贝：日志器据此写它的 stack 与 cause
    expect(written[2]).toBe(line[2]);
  });

  it('docs/core/kernel-codes.md 的表：代号、各自带的数据与级别都对得上', () => {
    const data = Object.entries(LINES).map(([code, samples]) => [
      code,
      samples.flatMap(([{ instance: _, ...own }]) => Object.keys(own)),
    ]);
    const levels = checkCodesDoc('信号', Object.fromEntries(data));
    for (const [code, samples] of Object.entries(LINES)) {
      for (const [, level] of samples) expect(levels.get(code), code).toBe(level);
    }
  });
});
