import { relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ACCESS_TIERS } from '../../packages/api-reach/src/index.js';
import { compilerOptions, fixtureProgram, ROOT, sourceFiles } from '../helpers/package-program.js';

// ════════════════════════════════════════════════════════════
// 档位只经属性表生效：源码里不按档位名分支。按名字分支的写法在加一档、改一档的属性时会漏改；要知道一档怎样，读
// TIER_TRAITS[档位]，比两个档位的宽窄用 tierWithin。
//
// 拦的是下面几种直接的写法（夹具里各有一行守着），只保证认得出这几种：
// - 档位与某个档位名做相等、不等比较（===、!==、==、!=）；按档位 switch；拿档位当 in 的左边；
// - 查找（includes、indexOf、lastIndexOf、has、hasOwn、hasOwnProperty）：拿档位去查（查的是不是一组写死的名字分不出，
//   拿去算出来的集合里查、按列出的次序排序同样报，确实要这样写的登记进名单）；或拿某个档位名去档位、装着档位的
//   数组、元组（写死的档位名单也是）、Set、Map 里查，接收者是可选的照样认。装着档位按各元素、键、值的类型合起来
//   有至少两个不同的档位名认：键与值各只有一个档位名的无关的表同样报，撞上的登记进名单；
// - 取属性表里写死的某一档（TIER_TRAITS.full、TIER_TRAITS['full']，拿来比对象、比属性都一样）；
// - 拿写死的档位名当 tierWithin 的门槛。
//
// 档位按类型认：含至少两个不同档位名的联合（AccessTier 本身与它的子集；可选的、收窄之后的、解构改名与经别的契约转出去的；
// 档位或它的子集之外再加别的取值的设置；类型参数约束在它上面的，单独出现或在联合里都认）。取值碰巧含两个档位名的无关
// 联合同样按档位认，撞上的登记进名单。某个档位名：字面量、类型就是一个档位名的表达式（类型参数不算），与用档位名
// 初始化的常量。
// TIER_TRAITS 与 tierWithin 按符号认：声明在触及契约入口文件里的那一个，改名导入、经命名空间取的、先赋给一个常量再用的
// 也认得，别处同名的不算。认名字、认这两个符号时，外面套着的括号与类型断言（as、尖括号）先去掉。两个档位互相比（改没改）
// 不算，认外面给的名字时逐个比（ACCESS_TIERS.find(name => name === 给的)）也在其中。扫描面是 packages/*/src 全部。
//
// 别的写法不在保证之内，想得到的有：值的类型是 string 时的比较（解析人给的设置之前，或把档位断言成 string 之后）；
// 按字符串内容比的（正则、startsWith）与 Object.is；以档位为键另起一张表或 Map（每档的称呼这类文字就是这样放的，与按
// 档位定行为的表分不开）；把属性表的某一项解构出来再用；档位名放在对象或类的属性上而属性的类型是档位（不是单个档位名）、
// 或按 at() 从 ACCESS_TIERS 里取出来再比（常量只看它自己的初始化式，不往下追）；经 call、apply 或 Reflect 间接做的
// 查找、比宽窄与取表项。
//
// 名单按「文件 命中的写法」许可处数：同一个文件里另一种写法、或同一种写法比许可的处数多，都照报；命中少于许可处数的
// 条目也报出来（改小或删掉）。
// ════════════════════════════════════════════════════════════

/** 名单：「文件 命中的写法」→ 这个文件里许可几处这样的写法，与理由 */
const ALLOWED = new Map<string, { count: number; why: string }>();

/** 触及契约的入口文件：TIER_TRAITS 与 tierWithin 声明在这里 */
const API = '/packages/api-reach/src/index.ts';

const TIERS = new Set<string>(ACCESS_TIERS);
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const LOOKUPS = new Set(['includes', 'indexOf', 'lastIndexOf', 'has', 'hasOwn', 'hasOwnProperty']);

/** 一处命中：文件相对仓根 */
interface Hit {
  file: string;
  line: number;
  text: string;
}

/** 程序里按档位名分支的位置，只看 `files` 里的源文件 */
function byName(program: ts.Program, files: readonly string[]): Hit[] {
  const checker = program.getTypeChecker();
  /** 类型参数取它的约束 */
  const resolved = (type: ts.Type) =>
    (type.isTypeParameter() ? checker.getBaseConstraintOfType(type) : undefined) ?? type;
  /** 类型里的档位名：联合逐个成员收，成员是类型参数的取它的约束 */
  const tierNames = (given: ts.Type): string[] => {
    const type = resolved(given);
    if (type.isUnion()) return type.types.flatMap(tierNames);
    return type.isStringLiteral() && TIERS.has(type.value) ? [type.value] : [];
  };
  /** 这些类型合起来有至少两个不同的档位名 */
  const several = (types: readonly ts.Type[]) => new Set(types.flatMap(tierNames)).size > 1;
  /** 档位：含至少两个档位名的联合，别的成员不管 */
  const tier = (node: ts.Expression) => several([checker.getTypeAtLocation(node)]);
  /** 档位，或装着档位的数组、元组、Set、Map（各元素、键、值里的档位名合起来至少两个不同的）；可选的照样认 */
  const holdsTiers = (node: ts.Expression) => {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
    const reference =
      (type.flags & ts.TypeFlags.Object) !== 0 &&
      ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0;
    return several([type, ...(reference ? checker.getTypeArguments(type as ts.TypeReference) : [])]);
  };
  /** 符号指到的那一个：导入的别名解开 */
  const symbolOf = (node: ts.Node) => {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  /** 去掉外面的括号与类型断言（as 与尖括号两种写法） */
  const bare = (node: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(node) || ts.isAssertionExpression(node) ? bare(node.expression) : node;
  /** 标识符指到的常量的初始化式（括号与类型断言去掉）；不是常量、没有初始化式的没有 */
  const constantOf = (node: ts.Expression) => {
    const declared = ts.isIdentifier(node) ? symbolOf(node)?.valueDeclaration : undefined;
    if (!declared || !ts.isVariableDeclaration(declared)) return undefined;
    if ((ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) === 0) return undefined;
    return declared.initializer && bare(declared.initializer);
  };
  /** 某一个档位名：字面量、类型就是一个档位名的表达式，或用档位名初始化的常量；括号与类型断言里面的照样认 */
  const named = (given: ts.Expression) => {
    const node = bare(given);
    const type = checker.getTypeAtLocation(node);
    if (type.isStringLiteral()) return TIERS.has(type.value);
    const initializer = constantOf(node);
    return initializer !== undefined && ts.isStringLiteralLike(initializer) && TIERS.has(initializer.text);
  };
  /** 表达式指的是契约里叫这个名字的导出：改名导入、经命名空间取的、先赋给一个常量再用的、套着括号与类型断言的也认 */
  const refers = (given: ts.Expression, name: string) => {
    const node = bare(given);
    const initializer = constantOf(node);
    return [node, ...(initializer ? [initializer] : [])].some(at => {
      const symbol = symbolOf(at);
      return symbol?.name === name && symbol.declarations?.some(each => each.getSourceFile().fileName.endsWith(API));
    });
  };
  /** 属性表里写死的某一档：TIER_TRAITS.full 或 TIER_TRAITS['full']（TIER_TRAITS[档位变量] 不算） */
  const entry = (node: ts.Node) =>
    (ts.isPropertyAccessExpression(node) && refers(node.expression, 'TIER_TRAITS') && TIERS.has(node.name.text)) ||
    (ts.isElementAccessExpression(node) && refers(node.expression, 'TIER_TRAITS') && named(node.argumentExpression));
  const hits: Hit[] = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) continue;
    const visit = (node: ts.Node): void => {
      const hit =
        (ts.isBinaryExpression(node) &&
          EQUALITY.has(node.operatorToken.kind) &&
          ((tier(node.left) && named(node.right)) || (tier(node.right) && named(node.left)))) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword && tier(node.left)) ||
        (ts.isSwitchStatement(node) && tier(node.expression)) ||
        entry(node) ||
        (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          LOOKUPS.has(node.expression.name.text) &&
          (node.arguments.some(tier) || (holdsTiers(node.expression.expression) && node.arguments.some(named)))) ||
        (ts.isCallExpression(node) && refers(node.expression, 'tierWithin') && node.arguments.some(named));
      if (hit) {
        const text = ts.isSwitchStatement(node) ? `switch (${node.expression.getText()})` : node.getText();
        hits.push({
          file: relative(ROOT, file).replace(/\\/g, '/'),
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          text,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return hits;
}

/** 超出名单许可的命中（名单外的，或同一个文件里同一种写法比许可的处数多），与命中少于许可处数的条目 */
function audit(hits: readonly Hit[], allowed: ReadonlyMap<string, { count: number }>) {
  const found = new Map<string, Hit[]>();
  for (const hit of hits) {
    const key = `${hit.file} ${hit.text}`;
    found.set(key, [...(found.get(key) ?? []), hit]);
  }
  return {
    unlisted: [...found]
      .filter(([key, same]) => same.length > (allowed.get(key)?.count ?? 0))
      .flatMap(([, same]) => same.map(hit => `${hit.file}:${hit.line} ${hit.text}`)),
    stale: [...allowed].filter(([key, { count }]) => (found.get(key)?.length ?? 0) < count).map(([key]) => key),
  };
}

const FIXTURE = `${ROOT.replaceAll('\\', '/')}/packages/zz-reach-tier-fixture/src/index.ts`;
const SOURCE = `import { ACCESS_TIERS, type AccessTier, TIER_TRAITS, type TierTraits, tierWithin } from '@aalis/api-reach';
import * as api from '@aalis/api-reach';
import { TIER_TRAITS as TABLE, tierWithin as within } from '@aalis/api-reach';
declare const tier: AccessTier;
declare const other: AccessTier;
declare const input: { tier: AccessTier; kind: 'window' | 'workspace'; network: 'on' | 'off' };
declare const setting: { tier?: AccessTier };
declare const traits: TierTraits;
declare const loose: string;
export const a = tier === 'full';
export const b = input.tier !== 'readonly';
export const c = 'workspace' == input.tier;
export function d() {
  switch (tier) {
    default:
      return 0;
  }
}
export const e = (['readonly', 'isolated', 'workspace'] as AccessTier[]).includes(input.tier);
const { tier: level } = input;
export const f = level === 'workspace';
export const g = ACCESS_TIERS.indexOf(tier) >= ACCESS_TIERS.indexOf('isolated');
const sandboxed = new Set<AccessTier>(['readonly']);
export const h = sandboxed.has(tier);
export const i = setting.tier === 'full';
export function j() {
  if (tier === 'off') return false;
  return tier !== 'full';
}
export const k = traits === TIER_TRAITS.isolated;
export function l<T extends AccessTier>(given: T) {
  return given === 'full';
}
export const m = tier in { full: 1, workspace: 1 };
export const n = tierWithin(tier, 'workspace');
export function o() {
  switch (traits) {
    case TIER_TRAITS.full:
      return 1;
    default:
      return 0;
  }
}
declare const wide: { tier: AccessTier | 'inherit' };
const DEFAULT_TIER: AccessTier = 'workspace';
let current: AccessTier = 'workspace';
export const p = wide.tier === 'full';
export function q() {
  return tier === DEFAULT_TIER || tier === current;
}
export function r() {
  return tierWithin(tier, DEFAULT_TIER) || tierWithin(tier, current);
}
export const s = traits.exec === TIER_TRAITS.full.exec;
export const t = api.TIER_TRAITS.isolated;
export const u = TABLE['full'];
export const v = within('readonly', tier);
const BASELINE = 'workspace' as AccessTier;
export const w = tier === BASELINE;
export const x = tierWithin(tier, BASELINE);
export const y = TIER_TRAITS[BASELINE];
const table = TIER_TRAITS;
const cmp = tierWithin;
export const z = table.full;
export const aa = cmp(tier, 'full');
export const ab = Object.hasOwn({ full: 1 }, tier);
export const ad = ({ full: 1 }).hasOwnProperty(tier);
declare const partial: { tier: Exclude<AccessTier, 'off'> | 'inherit' };
export const ac = partial.tier === 'full';
export const ae = tier === ('full' as AccessTier);
export const af = tierWithin(tier, 'workspace' as AccessTier);
export const ag = TIER_TRAITS['full' as AccessTier];
export const ah = tier === <AccessTier>'readonly';
export const ai = (TIER_TRAITS as Record<string, TierTraits>).full;
export const aj = ACCESS_TIERS.lastIndexOf(tier);
export const ak = tier != 'full';
export const al = tier === ACCESS_TIERS[4];
declare const pair: 'readonly' | 'workspace';
export const ao = pair === 'workspace';
export function aq<T extends AccessTier>(given?: T) {
  return given === 'full';
}
export function ar<T extends AccessTier>(given: T | 'inherit') {
  return given === 'full';
}
declare const allowed: readonly AccessTier[];
export const as1 = allowed.includes('full');
export const at1 = [tier].includes('full');
export const au = new Set<AccessTier>().has('full');
export const av = tier.includes('full');
export function aw() {
  const TIER_TRAITS = { full: 1 };
  const tierWithin = (a: string, b: string) => a === b;
  return [TIER_TRAITS.full, tierWithin('x', 'full'), ['a', 'full'].includes(loose)];
}
declare const settings: { allowed?: readonly AccessTier[] };
export const ax = settings.allowed?.includes('full');
const SANDBOXED = ['readonly', 'isolated'] as const;
export const ay = SANDBOXED.indexOf('isolated');
export const ba = new Map<AccessTier, number>().has('full');
export const bb = api.tierWithin(tier, 'full');
export const fine = [
  TIER_TRAITS[tier].exec === 'sandbox',
  traits === TIER_TRAITS[other],
  tierWithin(tier, other),
  tier !== other,
  tier === (other as AccessTier),
  ACCESS_TIERS.find(name => name === loose),
  wide.tier === 'inherit',
  partial.tier === 'inherit',
  Object.hasOwn({ full: 1 }, loose),
  input.kind === 'workspace',
  input.network === 'off',
  loose === 'full',
  loose in { full: 1 },
  (ACCESS_TIERS as unknown as Record<string, number>).full,
  api.isReachCredential('full'),
  TIER_TRAITS.hasOwnProperty(loose),
  input.kind.includes('workspace'),
  <T extends 'full'>(given: T, same: T | 'full') => [tier === given, same === 'full'],
];
`;

describe('档位只经属性表生效', () => {
  it('认得出按档位名分支的几种写法，不误伤别的比较', () => {
    const hits = byName(fixtureProgram(FIXTURE, SOURCE), [FIXTURE]);
    expect(hits.map(hit => `${hit.line} ${hit.text}`)).toEqual([
      "10 tier === 'full'",
      "11 input.tier !== 'readonly'",
      "12 'workspace' == input.tier",
      '14 switch (tier)',
      "19 (['readonly', 'isolated', 'workspace'] as AccessTier[]).includes(input.tier)",
      "21 level === 'workspace'",
      '22 ACCESS_TIERS.indexOf(tier)',
      "22 ACCESS_TIERS.indexOf('isolated')",
      '24 sandboxed.has(tier)',
      "25 setting.tier === 'full'",
      "27 tier === 'off'",
      "28 tier !== 'full'",
      '30 TIER_TRAITS.isolated',
      "32 given === 'full'",
      '34 tier in { full: 1, workspace: 1 }',
      "35 tierWithin(tier, 'workspace')",
      '38 TIER_TRAITS.full',
      "47 wide.tier === 'full'",
      '49 tier === DEFAULT_TIER',
      '52 tierWithin(tier, DEFAULT_TIER)',
      '54 TIER_TRAITS.full',
      '55 api.TIER_TRAITS.isolated',
      "56 TABLE['full']",
      "57 within('readonly', tier)",
      '59 tier === BASELINE',
      '60 tierWithin(tier, BASELINE)',
      '61 TIER_TRAITS[BASELINE]',
      '64 table.full',
      "65 cmp(tier, 'full')",
      '66 Object.hasOwn({ full: 1 }, tier)',
      '67 ({ full: 1 }).hasOwnProperty(tier)',
      "69 partial.tier === 'full'",
      "70 tier === ('full' as AccessTier)",
      "71 tierWithin(tier, 'workspace' as AccessTier)",
      "72 TIER_TRAITS['full' as AccessTier]",
      "73 tier === <AccessTier>'readonly'",
      '74 (TIER_TRAITS as Record<string, TierTraits>).full',
      '75 ACCESS_TIERS.lastIndexOf(tier)',
      "76 tier != 'full'",
      '77 tier === ACCESS_TIERS[4]',
      "79 pair === 'workspace'",
      "81 given === 'full'",
      "84 given === 'full'",
      "87 allowed.includes('full')",
      "88 [tier].includes('full')",
      "89 new Set<AccessTier>().has('full')",
      "90 tier.includes('full')",
      "97 settings.allowed?.includes('full')",
      "99 SANDBOXED.indexOf('isolated')",
      "100 new Map<AccessTier, number>().has('full')",
      "101 api.tierWithin(tier, 'full')",
    ]);
  });

  it('名单按文件与写法许可处数：名单外的、比许可的处数多的都报出来；命中少于许可处数的条目也报出来', () => {
    const at = (name: string, line: number, text: string): Hit => ({
      file: `packages/${name}/src/index.ts`,
      line,
      text,
    });
    const hits = [
      at('plugin-a', 3, "tier === 'full'"),
      at('plugin-a', 9, "tier === 'full'"),
      at('plugin-a', 4, "tier === 'off'"),
      at('plugin-b', 5, 'switch (tier)'),
      at('plugin-d', 7, 'switch (tier)'),
    ];
    const allowed = new Map([
      ["packages/plugin-a/src/index.ts tier === 'full'", { count: 1 }],
      ['packages/plugin-b/src/index.ts switch (tier)', { count: 1 }],
      ['packages/plugin-c/src/index.ts switch (tier)', { count: 1 }],
      ['packages/plugin-d/src/index.ts switch (tier)', { count: 2 }],
    ]);
    expect(audit(hits, allowed)).toEqual({
      unlisted: [
        "packages/plugin-a/src/index.ts:3 tier === 'full'",
        "packages/plugin-a/src/index.ts:9 tier === 'full'",
        "packages/plugin-a/src/index.ts:4 tier === 'off'",
      ],
      stale: ['packages/plugin-c/src/index.ts switch (tier)', 'packages/plugin-d/src/index.ts switch (tier)'],
    });
  });

  it('packages 源码里按档位名分支的位置都在名单许可之内，名单里的条目都还有那么多处命中', () => {
    const files = sourceFiles();
    const hits = byName(ts.createProgram(files, compilerOptions()), files);
    expect(
      audit(hits, ALLOWED),
      'unlisted：要知道一档怎样读 TIER_TRAITS，比宽窄用 tierWithin，确实要这样写的登记进名单并写理由；stale：名单里许可的处数比命中多，改小或删掉',
    ).toEqual({ unlisted: [], stale: [] });
  }, 120_000);
});
