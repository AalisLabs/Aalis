// ============================================================
// syscalls.ts — 沙箱里不许用的系统调用
//
// - 内核的密钥环（add_key、request_key、keyctl）：起守护进程的登录会话的密钥环随进程往下传，命名空间隔不开它，里面可以有 Kerberos
//   票据、别的工具存的密码。它不是文件，盖不住。
// - 挂载：命令另开一层命名空间就能自己挂。挂出一份与宿主上写法一样的目录，再把宿主上判过的路径里的一级换成经 /proc/<进程号>/root
//   指过去的链接，守护进程就读写到那边去了（util-node-nofollow 分不出两边的写法）。
// ============================================================

import { Buffer } from 'node:buffer';

/** 处理器架构（内核认的编号，64 位的带上它跑得了的 32 位），它上面 add_key 的编号（另两个接在后面）与 mount 的编号 */
const ARCHES = [
  [0xc000003e, 248, 165], // x86-64
  [0x40000003, 286, 21], // x86
  [0xc00000b7, 217, 40], // arm64
  [0x40000028, 309, 21], // arm
  [0xc00000f3, 217, 40], // riscv64
  [0x400000f3, 217, 40], // riscv32
  [0xc0000102, 217, 40], // loong64
  [0xc0000015, 269, 21], // ppc64le
  [0x80000016, 278, 21], // s390x
  [0x16, 278, 21], // s390
] as const;

/** 新的一套挂载调用，各架构上编号相同：open_tree、move_mount、fsopen、fsconfig、fsmount、fspick 连着，open_tree_attr 另一个 */
const NEW_MOUNT = [
  [428, 433],
  [467, 467],
] as const;

/** 经典 BPF 的一条指令，数按这台机器的字节序 */
const op = (code: number, k: number, yes = 0, no = 0): Buffer =>
  Buffer.concat([Buffer.from(Uint16Array.of(code).buffer), Buffer.of(yes, no), Buffer.from(Uint32Array.of(k).buffer)]);
const LOAD = 0x20;
const AND = 0x54;
const EQUAL = 0x15;
const AT_LEAST = 0x35;
const RETURN = 0x06;
const ALLOW = op(RETURN, 0x7fff0000);
/** 报 EPERM */
const REFUSE = op(RETURN, 0x00050001);

/** 交给 bubblewrap 的过滤：上面这些报没有权限，别的照常 */
export const REFUSED = Buffer.concat([
  op(LOAD, 4),
  ...ARCHES.flatMap(([arch, addKey, mount]) => {
    const calls = [[addKey, addKey + 2], [mount, mount], ...NEW_MOUNT].flatMap(([first, last]) => [
      op(AT_LEAST, first, 0, 2),
      op(AT_LEAST, last + 1, 1, 0),
      REFUSE,
    ]);
    // x86-64 上另一种写法（x32）的编号多 AND 去掉的那一位
    const judged = [op(LOAD, 0), op(AND, 0xbfffffff), ...calls, ALLOW];
    return [op(EQUAL, arch, 0, judged.length), ...judged];
  }),
  ALLOW,
]);
