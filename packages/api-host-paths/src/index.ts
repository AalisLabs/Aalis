/**
 * @aalis/api-host-paths — 宿主路径契约
 *
 * 数据目录装着一个实例的全部状态：配置、密钥、数据库、日志、人设卡、技能、默认工作区、聊天窗口的文件夹。安装集是放
 * package.json 与 node_modules 的目录，也就是部署目录：没有另行指定时，数据目录就在它下面（{@link DATA_DIR_NAME}）。两者都由
 * 宿主在启动时解析一次，之后不变；进程的 cwd 不带任何语义。
 * Node 宿主 @aalis/runtime 把解析结果作为 host-paths 服务独占登记在根上；别的宿主要让插件定位这些目录，
 * 自己提供本描述符。插件要用时在 uses 里声明，不读 `process.cwd()`。
 */

import { defineService } from '@aalis/core';

/**
 * 部署目录下缺省的数据目录名：没有 profile 时是 `data`，profile p 是 `data-<p>`。宿主按它解析数据目录，触及按它认出
 * 同一部署下的其他实例
 */
export const DATA_DIR_NAME = 'data';

/** 宿主没另给时的应用名与显示名（{@link HostPaths} 的 name、displayName）；宿主不提供 host-paths 时，用这两个名字的插件按它 */
export const DEFAULT_APP_NAMES: Pick<HostPaths, 'name' | 'displayName'> = Object.freeze({
  name: 'aalis',
  displayName: 'Aalis',
});

/**
 * 本实例的环境变量名的前缀：应用名的大写加下划线，应用名是 `aalis` 时为 `AALIS_`。宿主读的（数据目录、profile）与它在
 * 两代进程之间用的都以它开头
 */
export function envPrefix(name: string): string {
  return `${name.toUpperCase()}_`;
}

/** 宿主解析出的路径，全部是绝对路径。 */
export interface HostPaths {
  /**
   * 应用名：宿主应用给自己起的名字，只有小写字母与数字，没另给时是 `aalis`。主配置文件名、环境变量名的前缀
   * （{@link envPrefix}）与日志的根 scope 由它派生；插件里要按应用分开的名字也从它取
   */
  readonly name: string;
  /** 显示名：给人看的应用名字，用在界面标题、横幅与对外自报的名字上，没另给时是 `Aalis`。不参与任何文件名与变量名 */
  readonly displayName: string;
  /** 数据目录。Node 宿主给的是真实路径（符号链接已解开），同一个目录不论怎么写都是同一个字符串 */
  readonly data: string;
  /** profile 名：经 `--profile` 或环境变量 `<前缀>PROFILE` 选中数据目录时才有（数据目录是部署目录下的 `data-<profile>`） */
  readonly profile?: string;
  /** 安装集：package.json、node_modules 所在目录（源码形态另有 packages/） */
  readonly app: string;
  /** 主配置文件 `<应用名>.config.yaml` */
  readonly config: string;
  /** 密钥文件 `secrets.yaml` */
  readonly secrets: string;
  /** 插件状态：数据库、向量库、checkpoint、各插件的数据目录 */
  readonly state: string;
  readonly logs: string;
  readonly cache: string;
  /** 运行期文件：runtime 的实例锁，以及让本机客户端找到这个实例的运行文件（连接地址与凭据，只给本机用户读写） */
  readonly run: string;
  /** 临时区，按会话分子目录 */
  readonly tmp: string;
  /** 存下来就会自己生效、owner 与她都会读改的内容（人设、技能等），各插件在里面按目录名分开（api-storage 的 content） */
  readonly self: string;
  /** 默认工作区：owner 本机默认工作区的真实文件夹，`<数据目录>/workspace` */
  readonly workspace: string;
  /** 聊天窗口各自的文件夹所在的目录，`<数据目录>/places`；窗口自己的文件夹在第一次要用时才建 */
  readonly places: string;
  /** 会话里收到的文件（图片、音频、视频与别的文件）存放的目录，`<数据目录>/attachments` */
  readonly attachments: string;
}

export const hostPaths = defineService<HostPaths>('host-paths');
