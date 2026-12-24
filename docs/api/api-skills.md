# api-skills — 技能契约

**包名**：`@aalis/api-skills`  
**源码**：`packages/api-skills/src/index.ts`  
**实现**：`@aalis/plugin-skills`（注册表）；来源见「贡献点」一节

## 概述

技能是一个带 `SKILL.md` 的文件夹（兼容 Anthropic Agent Skills 标准）：模型按清单里的说明挑，经加载工具把正文放进上下文。本包把技能从哪来与技能怎么用分开：

- 来源经贡献点 `skills:source` 交技能目录，只管交目录，可以声明让位、可以给删除；
- 注册表收全部来源，读目录、跟着变动重读，按同名规则算每个技能露出的名字，经服务 `skills` 给别的插件查。

## 贡献点 `skills:source`

```ts
interface SkillDir {
  readonly dir: string;    // 本机绝对路径
  readonly place?: string; // 只在场所键是它的会话里可见；不给即处处可见
}

interface SkillSource {
  id: string;
  dirs(): readonly SkillDir[];
  yields?: true;
  remove?(skillDir: string): Promise<void>;
  promote?(skillDir: string): Promise<void>;
}
```

- 技能目录下每个带 `SKILL.md` 的真实子目录（不是符号链接、不以 `.` 开头）是一个技能，只看直接子目录。
- `dirs()`：此刻的技能目录。注册表在收到这份贡献时、每回合开始时与 `listFresh` 时各取一次，多出来的接上、少了的撤下；项目工作区随时登记、取消时，来源在这里现算即可，不用自己改贡献。
- `place`：会话的场所键（子会话取根会话的场所），见 [api-session-manager](api-session-manager.md) 的 `placeOf`。
- `yields`：与没声明它的来源里的技能同名时让位。
- `remove`：给了的来源里的技能可以在设置页删，注册表交技能文件夹的真实路径；删不掉时抛错。没给的只读。
- `promote`：给了的来源里限场所的技能可以在设置页提升成处处可见的，注册表交技能文件夹的真实路径；做不成时抛错。提升之后 alias 随之变了（alias 由来源与场所算出），各层按旧 alias 写的启用不再指它。
- 随激活登记、停用撤回由贡献点的门面保证：来源插件停用时它的技能当场不再出现。

插件带技能的写法（包清单的 `files` 带上 `skills`）：

```ts
import { fileURLToPath } from 'node:url';
import { contributions } from '@aalis/api-contributions';
import type {} from '@aalis/api-skills';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example',
  uses: { contributions },
  apply({ contributions }) {
    const dir = fileURLToPath(new URL('../skills', import.meta.url));
    contributions.use.contribute('skills:source', { id: 'skills', dirs: () => [{ dir }] });
  },
});
```

`parseSkillMd(text)` 解析技能文件，返回 `{ fm, body }`。没有有效的前置对象时 `fm` 为 `null`，前置块超过 8192 个字符、写了锚点、引用、标签或 `%` 指令、嵌套超过 32 层的也是。`validSkillFields(fm)` 要求 `name` 与 `description` 都是含非空白字符的字符串。

## 服务接口

```ts
interface SkillInfo {
  name: string;        // SKILL.md 里的名字
  alias: string;       // 只指这一个的写法：名字加短 hash
  exposed: string;     // 露出的名字：原名或 alias
  description: string;
  dir: string;         // 技能文件夹的真实路径
  place?: string;
  source: string;      // 交来它的来源：贡献的全局键
}

interface SkillsService {
  readonly maxSkillBytes: number;
  list(): readonly SkillInfo[];
  listFresh(): Promise<readonly SkillInfo[]>;
  find(name: string, sessionId: string): SkillInfo | undefined;
}
```

- `maxSkillBytes`：读 `SKILL.md` 的大小上限（字节），超过的不收；写技能的一方据它先拒。
- `list`：全部登记的技能（含露出 alias 的），按同名规则的次序。
- `listFresh`：先把各来源的目录都比对一遍、有变动的读完，再交回同一份。写技能的一方查重名用。
- `find`：这个会话看得见的技能（处处可见的与场所是它的）里，先按露出的名字找，再按 alias 找。

服务描述符 `skills`（服务名 `skills`）。

## 同名规则

每个 alias 只指一项登记。原名与某项 alias 相同的技能跳过，alias 重复时按下面的次序只收第一项。

1. 次序：先比场所（处处可见的在前），再比让位（没声明让位的在前），再比位次（贡献的全局键的码元序）；同一来源里按 `dirs()` 的次序与文件夹名的次序。
2. 范围：处处可见的在全部处处可见的里算，限场所的在「处处可见的加同一场所的」里算。
3. 露出：范围里同名第一个露出原名，其余露出 alias。
4. alias 是 [api-authority](api-authority.md) 的 `hashedName(name, key)`，`key` 是来源的全局键，限场所的另接 `\0` 与场所键。本包导出的 `skillAlias(name, source, place?)` 就这样算：注册表用它，写技能之前要先知道 alias 的一方（如查重的来源）也用它。同一来源同一场所里同名的只收第一个。

由此可得：插件带的技能与用户写的技能同名时（用户技能的来源声明让位），插件带的露出原名；项目里的技能与全局的同名时，全局的露出原名。

## 实现者列表

- [@aalis/plugin-skills](../plugins/plugin-skills.md)：注册表，提供 `skills`。
- [@aalis/plugin-custom-skills](../plugins/plugin-custom-skills.md)：用户技能的来源。
