/**
 * 安全数学表达式解析器 — 递归下降解析，不使用 eval
 * 支持：四则运算、幂运算、括号、常量、数学函数
 */

// ===== 常量 =====
const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  PI: Math.PI,
  e: Math.E,
  E: Math.E,
  tau: 2 * Math.PI,
  TAU: 2 * Math.PI,
  phi: (1 + Math.sqrt(5)) / 2, // 黄金比例
  inf: Infinity,
  Infinity: Infinity,
};

// ===== 内置函数（一元） =====
const FUNCTIONS_1: Record<string, (x: number) => number> = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  trunc: Math.trunc,
  sign: Math.sign,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  exp: Math.exp,
  expm1: Math.expm1,
  log: Math.log,
  ln: Math.log,
  log2: Math.log2,
  log10: Math.log10,
  log1p: Math.log1p,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  asinh: Math.asinh,
  acosh: Math.acosh,
  atanh: Math.atanh,
  // 角度 <-> 弧度
  deg: (x: number) => (x * 180) / Math.PI,
  rad: (x: number) => (x * Math.PI) / 180,
  // 阶乘
  factorial: n => Number(factorial(n, MAX_EXACT)),
};

// ===== 内置函数（二元） =====
const FUNCTIONS_2: Record<string, (a: number, b: number) => number> = {
  pow: Math.pow,
  max: Math.max,
  min: Math.min,
  atan2: Math.atan2,
  hypot: Math.hypot,
  mod: (a: number, b: number) => ((a % b) + b) % b, // 正取模
  gcd: (a, b) => gcd(...integerArgs('gcd', a, b)),
  lcm: (a, b) => Number(lcm(integerArgs('lcm', a, b), MAX_EXACT)),
  comb: (n, k) => Number(combination(...integerArgs('comb', n, k), MAX_EXACT)),
  perm: (n, k) => Number(permutation(...integerArgs('perm', n, k), MAX_EXACT)),
  log_base: (x: number, base: number) => Math.log(x) / Math.log(base),
};

// ===== 可变参数函数 =====
const FUNCTIONS_VAR: Record<string, (args: number[]) => number> = {
  sum: args => args.reduce((a, b) => a + b, 0),
  avg: args => args.reduce((a, b) => a + b, 0) / args.length,
  mean: args => args.reduce((a, b) => a + b, 0) / args.length,
  product: args => args.reduce((a, b) => a * b, 1),
};

// ===== 整数函数 factorial、comb、perm、gcd、lcm 的参数与结果上限 =====

/**
 * 整数函数的结果上限：安全整数。求值器里的值都是浮点数，更大的整数只能交回近似值，当成准确值交回就错了（25! 末几位不对，
 * 拿近似值再算的最小公倍数连数量级都错），所以报错。上限也限住了循环的步数：阶乘、排列数不到 20 步，组合数不到 60 步就超出
 */
const MAX_EXACT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * comb、perm、gcd、lcm 的两个参数：取整，取整后须是安全整数。更大的数在浮点里不一定是写下的那个数（2^53 之后相邻的整数取出来
 * 是同一个值），拿它算出的整数结果不是原题的结果，如 comb(2^53 + 1, 2^53) 的两个参数都成了 2^53，算出 1
 */
function integerArgs(name: string, a: number, b: number): [number, number] {
  const args: [number, number] = [Math.round(a), Math.round(b)];
  if (!args.every(Number.isSafeInteger)) {
    throw new Error(`${name} 的参数必须是有限数，取整后绝对值不超过 ${Number.MAX_SAFE_INTEGER}`);
  }
  return args;
}

// ===== 整数运算，math_number_theory 共用 =====
// 阶乘、组合数、排列数、最小公倍数用 BigInt 算，结果逐步增大，超过调用方给的上限即抛错

export function gcd(a: number, b: number): number {
  a = Math.abs(Math.round(a));
  b = Math.abs(Math.round(b));
  while (b) {
    [a, b] = [b, a % b];
  }
  return a;
}

/** 超过上限 max 即抛错，由调用方的 catch 转成 error 返回 */
function capped(value: bigint, max: bigint): bigint {
  if (value > max) throw new Error(`结果大于 ${Number(max)}，超出可算的范围`);
  return value;
}

export function factorial(n: number, max: bigint): bigint {
  if (n < 0 || !Number.isInteger(n)) throw new Error('阶乘仅支持非负整数');
  let result = 1n;
  for (let i = 2; i <= n; i++) result = capped(result * BigInt(i), max);
  return result;
}

/** k 换成 min(k, n − k) 后第 i 步得 C(n, i)，逐步增大，中间结果超出上限时最终结果也超出 */
export function combination(n: number, k: number, max: bigint): bigint {
  if (k < 0 || k > n) return 0n;
  k = Math.min(k, n - k);
  let result = 1n;
  for (let i = 1; i <= k; i++) result = capped((result * BigInt(n - i + 1)) / BigInt(i), max);
  return result;
}

/** 逐个乘上 n、n − 1、…、n − k + 1（都不小于 1），逐步增大 */
export function permutation(n: number, k: number, max: bigint): bigint {
  if (k < 0 || k > n) return 0n;
  let result = 1n;
  for (let i = 0; i < k; i++) result = capped(result * BigInt(n - i), max);
  return result;
}

/** 各项取整、取绝对值后的最小公倍数，有 0 时为 0；不含 0 时逐项增大 */
export function lcm(numbers: number[], max: bigint): bigint {
  const values = numbers.map(x => BigInt(Math.abs(Math.round(x))));
  if (values.includes(0n)) return 0n;
  return values.reduce((acc, v) => capped((acc / gcdBig(acc, v)) * v, max), 1n);
}

export function gcdBig(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

// ===== Token 类型 =====
type TokenType = 'number' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma' | 'eof';

interface Token {
  type: TokenType;
  value: string;
  num?: number;
}

// ===== 词法分析 =====
function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i];

    // 空白
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // 数字（含小数、科学记号）
    if (/[0-9.]/.test(ch)) {
      let num = '';
      while (i < len && /[0-9.]/.test(expr[i])) {
        num += expr[i++];
      }
      // 科学记号 e/E
      if (i < len && /[eE]/.test(expr[i])) {
        num += expr[i++];
        if (i < len && /[+-]/.test(expr[i])) num += expr[i++];
        while (i < len && /[0-9]/.test(expr[i])) num += expr[i++];
      }
      const val = parseFloat(num);
      if (Number.isNaN(val)) throw new Error(`无效数字: ${num}`);
      tokens.push({ type: 'number', value: num, num: val });
      continue;
    }

    // 标识符（函数名、常量名）
    if (/[a-zA-Z_]/.test(ch)) {
      let ident = '';
      while (i < len && /[a-zA-Z0-9_]/.test(expr[i])) ident += expr[i++];
      tokens.push({ type: 'ident', value: ident });
      continue;
    }

    // 运算符
    if ('+-*/%^'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }

    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ',' });
      i++;
      continue;
    }

    throw new Error(`未知字符: '${ch}' (位置 ${i})`);
  }

  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

// ===== 递归下降解析器 =====
class Parser {
  private tokens: Token[];
  /** 变量表：标识符先查这里，再查常量表 */
  private vars: ReadonlyMap<string, number>;
  private pos = 0;

  constructor(tokens: Token[], vars: ReadonlyMap<string, number> = new Map()) {
    this.tokens = tokens;
    this.vars = vars;
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }

  /** 返回当前未消费的 token（用于外部检查表达式是否已完全解析） */
  current(): Token {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++];
  }

  private expect(type: TokenType, value?: string): Token {
    const tok = this.consume();
    if (tok.type !== type || (value !== undefined && tok.value !== value)) {
      throw new Error(`期望 ${type}${value ? `(${value})` : ''}，得到 ${tok.type}(${tok.value})`);
    }
    return tok;
  }

  // expr = term (('+' | '-') term)*
  parseExpr(): number {
    let result = this.parseTerm();
    while (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.consume().value;
      const right = this.parseTerm();
      result = op === '+' ? result + right : result - right;
    }
    return result;
  }

  // term = power (('*' | '/' | '%') power)*
  private parseTerm(): number {
    let result = this.parsePower();
    while (this.peek().type === 'op' && '*/%'.includes(this.peek().value)) {
      const op = this.consume().value;
      const right = this.parsePower();
      if (op === '*') result *= right;
      else if (op === '/') {
        if (right === 0) throw new Error('除以零');
        result /= right;
      } else {
        if (right === 0) throw new Error('模零');
        result %= right;
      }
    }
    return result;
  }

  // power = unary ('^' power)?   (右结合)
  private parsePower(): number {
    let base = this.parseUnary();
    if (this.peek().type === 'op' && this.peek().value === '^') {
      this.consume();
      const exp = this.parsePower(); // 右结合递归
      base = base ** exp;
    }
    return base;
  }

  // unary = ('+' | '-') unary | atom
  private parseUnary(): number {
    if (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.consume().value;
      const val = this.parseUnary();
      return op === '-' ? -val : val;
    }
    return this.parseAtom();
  }

  // atom = number | ident | ident '(' args ')' | '(' expr ')'
  private parseAtom(): number {
    const tok = this.peek();

    // 数字
    if (tok.type === 'number') {
      this.consume();
      return tok.num!;
    }

    // 标识符 —— 常量或函数调用
    if (tok.type === 'ident') {
      this.consume();
      const name = tok.value;

      // 函数调用
      if (this.peek().type === 'lparen') {
        this.consume(); // (
        const args: number[] = [];
        if (this.peek().type !== 'rparen') {
          args.push(this.parseExpr());
          while (this.peek().type === 'comma') {
            this.consume();
            args.push(this.parseExpr());
          }
        }
        this.expect('rparen');
        return this.callFunction(name, args);
      }

      // 变量优先于常量
      const bound = this.vars.get(name);
      if (bound !== undefined) return bound;
      if (name in CONSTANTS) return CONSTANTS[name];
      throw new Error(`未知标识符: '${name}'`);
    }

    // 括号表达式
    if (tok.type === 'lparen') {
      this.consume();
      const val = this.parseExpr();
      this.expect('rparen');
      return val;
    }

    throw new Error(`意外的 token: ${tok.type}(${tok.value})`);
  }

  private callFunction(name: string, args: number[]): number {
    // 可变参数函数
    if (name in FUNCTIONS_VAR) {
      if (args.length === 0) throw new Error(`函数 ${name} 至少需要 1 个参数`);
      return FUNCTIONS_VAR[name](args);
    }
    // 一元函数
    if (name in FUNCTIONS_1) {
      if (args.length !== 1) throw new Error(`函数 ${name} 需要 1 个参数，得到 ${args.length} 个`);
      return FUNCTIONS_1[name](args[0]);
    }
    // 二元函数
    if (name in FUNCTIONS_2) {
      if (args.length !== 2) throw new Error(`函数 ${name} 需要 2 个参数，得到 ${args.length} 个`);
      return FUNCTIONS_2[name](args[0], args[1]);
    }

    throw new Error(`未知函数: '${name}'`);
  }
}

// ===== 公共 API =====

/**
 * 把含变量的表达式编译为求值函数，实参按 varNames 的顺序代入。
 * 空串与长度检查作用在原式上，词法分析只做一次；每次调用在同一组 token 上重新求值。
 */
export function compileExpression(expression: string, varNames: readonly string[]): (...values: number[]) => number {
  if (!expression?.trim()) throw new Error('表达式为空');
  if (expression.length > 1000) throw new Error('表达式过长（最大 1000 字符）');

  const tokens = tokenize(expression);
  return (...values) => {
    const parser = new Parser(tokens, new Map(varNames.map((name, i) => [name, values[i]])));
    const result = parser.parseExpr();

    // 确保整个表达式已消费
    const remaining = parser.current();
    if (remaining && remaining.type !== 'eof') {
      throw new Error(`表达式末尾有多余内容: '${remaining.value}'`);
    }

    return result;
  };
}

export function safeEval(expression: string): number {
  return compileExpression(expression, [])();
}

/** 获取所有支持的函数/常量列表 */
export function listFunctions(): {
  constants: string[];
  functions1: string[];
  functions2: string[];
  functionsVar: string[];
} {
  return {
    constants: Object.keys(CONSTANTS),
    functions1: Object.keys(FUNCTIONS_1),
    functions2: Object.keys(FUNCTIONS_2),
    functionsVar: Object.keys(FUNCTIONS_VAR),
  };
}
