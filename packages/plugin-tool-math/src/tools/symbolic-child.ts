import { runInNewContext } from 'node:vm';
import { all, create, type MathNode } from 'mathjs';
import type { SymbolicOperation } from './symbolic.js';

// math_symbolic 的计算进程：每次调用起一个，宿主经 process 服务以 --max-old-space-size 起它，实例各建各的，调用之间不串
// 状态，堆撑满时只有它中止。标准输入是这次调用的参数（JSON），算出的结果原文写到标准输出。
// 只引 mathjs 与 node 内置模块：从源码跑时由 node 自带的剥类型直接执行本文件，它不把 './x.js' 映射到同名的 .ts，
// 同包的相对引入会找不到。

/** 一次计算的时限，从载完 mathjs、开始算时计（起进程与载入的耗时与输入无关，不算进去）；与 math_calculus 的时长预算相同 */
const TIME_LIMIT_MS = 2000;

const math = create(all);

function compute(args: {
  operation: SymbolicOperation;
  expression: string;
  scope?: Record<string, unknown>;
  variable?: string;
  order?: number;
}): string {
  try {
    const { operation: op, expression: expr, scope = {}, variable: name, order = 1 } = args;
    if (!expr.trim()) return JSON.stringify({ error: 'expression 不能为空' });

    if (
      (op === 'evaluate' || op === 'substitute') &&
      Object.values(scope).some(v => typeof v !== 'string' && !Number.isFinite(v))
    )
      throw new Error('变量赋值须为有限数或表达式');
    switch (op) {
      case 'derivative': {
        const variable = name?.trim();
        if (!variable) return JSON.stringify({ error: 'derivative 操作必须提供 variable' });
        if (order < 1 || order > 10) throw new Error('阶数须为 1 到 10 的整数');
        let node: MathNode = math.parse(expr);
        for (let i = 0; i < order; i++) {
          node = math.derivative(node, variable);
        }
        const simplified = math.simplify(node);
        return JSON.stringify({
          expression: expr,
          variable,
          order,
          derivative: simplified.toString(),
          latex: simplified.toTex(),
        });
      }

      case 'simplify': {
        const node = math.simplify(expr);
        return JSON.stringify({
          expression: expr,
          simplified: node.toString(),
          latex: node.toTex(),
        });
      }

      case 'rationalize': {
        // mathjs rationalize 把多项式分式化为 P/Q 形式
        const result = math.rationalize(expr, {}, true) as {
          expression: MathNode;
          variables: string[];
        };
        return JSON.stringify({
          expression: expr,
          rationalized: result.expression.toString(),
          latex: result.expression.toTex(),
          variables: result.variables,
        });
      }

      case 'expand': {
        const distribute = [
          { l: 'n1*(n2+n3)', r: 'n1*n2 + n1*n3' },
          { l: '(n1+n2)*n3', r: 'n1*n3 + n2*n3' },
          { l: 'n1*(n2-n3)', r: 'n1*n2 - n1*n3' },
          { l: '(n1-n2)*n3', r: 'n1*n3 - n2*n3' },
        ];
        const simplified = math.simplify(expr, [
          ...distribute,
          { l: '(n1+n2)^3', r: 'n1^3 + 3*n1^2*n2 + 3*n1*n2^2 + n2^3' },
          { l: '(n1+n2)^2', r: 'n1^2 + 2*n1*n2 + n2^2' },
          ...math.simplify.rules,
        ]);
        // 化简会提取公因式，最后单独应用分配律。
        const node = math.simplify(simplified, distribute);
        node.traverse(part => {
          if (
            math.isOperatorNode(part) &&
            part.op === '^' &&
            math.isOperatorNode(part.args[0]) &&
            ['+', '-'].includes(part.args[0].op)
          )
            throw new Error('不支持该多项式幂的展开');
        });
        return JSON.stringify({
          expression: expr,
          expanded: node.toString(),
          latex: node.toTex(),
        });
      }

      case 'substitute': {
        if (Object.keys(scope).length === 0) {
          return JSON.stringify({ error: 'substitute 需要 scope 提供变量赋值' });
        }
        // 把每个变量替换为对应表达式 (字符串或数字都允许)
        const subs: Record<string, MathNode> = {};
        for (const [k, v] of Object.entries(scope)) {
          const value = String(v).trim();
          if (!value) return JSON.stringify({ error: `scope.${k} 不能为空` });
          subs[k] = math.parse(value);
        }
        let node = math.parse(expr);
        node = node.transform(child => {
          if (child.type === 'SymbolNode' && Object.hasOwn(subs, (child as unknown as { name: string }).name)) {
            return subs[(child as unknown as { name: string }).name];
          }
          return child;
        });
        const simplified = math.simplify(node);
        return JSON.stringify({
          expression: expr,
          scope,
          substituted: simplified.toString(),
          latex: simplified.toTex(),
        });
      }

      case 'to_latex': {
        const node = math.parse(expr);
        return JSON.stringify({
          expression: expr,
          latex: node.toTex(),
          normalized: node.toString(),
        });
      }

      case 'evaluate': {
        // 数值化所有 scope 值（字符串也允许，mathjs 会自己求值）
        const numericScope: Record<string, number> = {};
        for (const [k, v] of Object.entries(scope)) {
          if (typeof v === 'number') {
            numericScope[k] = v;
            continue;
          }
          const evaluated = math.evaluate(String(v));
          if (!Number.isFinite(evaluated)) {
            return JSON.stringify({ error: `scope.${k} 求值非有限数: ${evaluated}` });
          }
          numericScope[k] = evaluated;
        }
        const result = math.evaluate(expr, numericScope);
        const check = (value: unknown) => {
          if (
            (typeof value === 'number' && !Number.isFinite(value)) ||
            (math.isComplex(value) && (!Number.isFinite(value.re) || !Number.isFinite(value.im)))
          )
            throw new Error('求值结果不是有限数');
          if (math.isMatrix(value)) value.forEach(check);
          if (math.isResultSet(value)) value.entries.forEach(check);
        };
        check(result);
        return JSON.stringify({
          expression: expr,
          scope: numericScope,
          value: typeof result === 'number' ? result : String(result),
        });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({ error: `符号计算失败: ${message}` });
  }
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const args = JSON.parse(Buffer.concat(chunks).toString());
// 算是同步的，到时限由 vm 的看门打断；compute 自己的错都已写成结果，这里抛出的只有超时
let out: string;
try {
  out = runInNewContext('compute(args)', { compute, args }, { timeout: TIME_LIMIT_MS });
} catch {
  out = JSON.stringify({ error: `符号计算失败: 计算超时（超过 ${TIME_LIMIT_MS / 1000} 秒），请简化表达式` });
}
process.stdout.write(out);
