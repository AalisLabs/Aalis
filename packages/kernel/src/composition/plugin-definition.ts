// ============================================================
// plugin-definition.ts — 插件定义与挂载
//
// 插件是一份定义：名字、用到的能力（uses）、元数据，以及拿到各服务选择层后的 apply。
// 每次激活：按 uses 装配选择层 → 调 apply。
// ============================================================

import { type BoundOf, type CheckedUses, dependencies, isOptional, isOwnDescriptor, type Uses } from './descriptors.js';

/**
 * 插件元数据的扩展点：内核对这里的字段零感知，只原样带在插件定义上。配置表单（configSchema）由
 * @aalis/schema-config、展示用的扩展声明（extends）由 @aalis/api-webui 经 declaration merging 挂进来。
 */
export interface PluginMeta {}

// biome-ignore lint/complexity/noBannedTypes: 无声明时的空声明表
export interface PluginDefinition<U = {}> extends PluginMeta {
  /** 插件名：登记时没另给实例 id 的，以它为实例 id。内核不看它的写法 */
  name: string;
  /** 展示值（字符串或文字对象）：内核不读、不校验，展示方从登记上的定义读（`getPlugin` 的 `definition`） */
  displayName?: unknown;
  /**
   * 归类标签，与 displayName 同为展示元数据：内核不读、不校验取值，管理界面据它分组。
   * 认得哪些取值由界面所在的契约定义，其它字符串原样显示。
   */
  subsystem?: string;
  /**
   * 用到的全部能力：键是 apply 里的参数名，值是描述符（内置能力由本包导出，其余从契约包导入）；
   * 可选依赖包一层 optional()。没有默认注入：apply 只收到这里声明的各项。uses 说明依赖什么，不是授权边界。
   */
  uses?: U;
  apply(caps: BoundOf<U>): void | Promise<void>;
}

/** 一项依赖：apply 里的键、服务名、是否 required */
type Dep = { readonly key: string; readonly service: string; readonly kind: 'required' | 'optional' };

/**
 * 取定的定义：内核用到的字段在校验时读一次（登记时，或 `reload` 换定义时），之后各处都读这一份，不回到定义对象上现读。
 * 之后再改定义对象不生效；要换定义，`reload` 时交一份新的。
 */
export interface DefinitionSpec {
  readonly name: string;
  readonly apply: PluginDefinition['apply'];
  /** uses 的拷贝：表是新的，各项就是定义里的那个对象（描述符与 optional 包装造出即冻结） */
  readonly uses: Uses;
  /** 依赖的键、服务名与是否 required（管理面的状态读它） */
  readonly deps: readonly Dep[];
  /** 计入激活条件的服务名 */
  readonly required: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 校验一份定义并返回取定的那份：uses 为纯对象且每一项都是本份内核造的描述符（手写的对象不收），apply 是函数。
 * 每个字段只读一次（getter 只执行一次），校验的与取定的是同一次读到的值
 */
export function validateDefinition(definition: PluginDefinition): DefinitionSpec {
  const { name, apply, uses = {} } = definition;
  if (!isPlainObject(uses)) {
    throw new Error(`插件 "${name}" 的 uses 必须是纯对象（不能是数组或原始值）`);
  }
  const copy: Uses = {};
  for (const [key, use] of Object.entries(uses)) {
    // 另一份内核的 optional 包装在这里不算包装，按它本身查，与外来的描述符落在同一处
    const descriptor: unknown = isOptional(use) ? use.optional : use;
    if (!isOwnDescriptor(descriptor)) {
      throw new Error(
        `插件 "${name}" 的 uses.${key} 不是服务描述符（应为 defineService 的结果）。进程里装了两份 @aalis/kernel 时另一份造的` +
          `也不收，排查见 https://aalis.acenyan.com/guide/third-party-plugin#two-cores`,
      );
    }
    copy[key] = use as Uses[string];
  }
  const deps = dependencies(copy).map(({ key, descriptor, required }): Dep => {
    return { key, service: descriptor.name, kind: required ? 'required' : 'optional' };
  });
  if (typeof apply !== 'function') {
    throw new Error(`插件 "${name}" 的 apply 必须是函数`);
  }
  const required = deps.filter(dep => dep.kind === 'required').map(dep => dep.service);
  return { name, apply, uses: copy, deps, required };
}

/**
 * 定义一个插件。运行期只做声明表校验并原样返回——它存在是为了让 apply 的参数类型从 uses 推导出来，
 * 并把写错的声明（例如被 apply 解构出的同名绑定遮住的描述符）在模块加载时就报出来。
 */
// biome-ignore lint/complexity/noBannedTypes: 同上
export function definePlugin<U extends object = {}>(
  definition: PluginDefinition<U> & { uses?: CheckedUses<U> },
): PluginDefinition<U> {
  validateDefinition(definition);
  return definition;
}
