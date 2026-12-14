import { parentPort, workerData } from 'node:worker_threads';
import { all, create, type MathNode } from 'mathjs';

// math_symbolic 的计算线程：每次调用起一个，算完即终止，实例各建各的，调用之间不串状态。
// 只引 mathjs 与 node 内置模块：从源码跑时由 node 自带的剥类型直接执行本文件，它不把 './x.js' 映射到同名的 .ts，
// 同包的相对引入会找不到。

const math = create(all, {
  // 数值精度保持默认；符号操作走 expression tree 不依赖该值
  number: 'number',
});

function compute(args: Record<string, unknown>): string {
  try {
    const { operation: op, expression: expr } = args;
    if (typeof expr !== 'string' || typeof op !== 'string') throw new Error('需要操作与表达式字符串');
    if (!expr.trim()) return JSON.stringify({ error: 'expression 不能为空' });

    if ((op === 'evaluate' || op === 'substitute') && args.scope !== undefined) {
      if (
        !args.scope ||
        typeof args.scope !== 'object' ||
        Array.isArray(args.scope) ||
        Object.values(args.scope).some(v => typeof v !== 'string' && !Number.isFinite(v))
      )
        throw new Error('变量赋值须为有限数或表达式');
    }
    switch (op) {
      case 'derivative': {
        const variable = typeof args.variable === 'string' ? args.variable.trim() : '';
        if (!variable) return JSON.stringify({ error: 'derivative 操作必须提供 variable' });
        const { order = 1 } = args;
        if (typeof order !== 'number' || !Number.isInteger(order) || order < 1 || order > 10)
          throw new Error('阶数须为 1 到 10 的整数');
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
          coefficients: number[];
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
        const scope = (args.scope ?? {}) as Record<string, unknown>;
        if (Object.keys(scope).length === 0) {
          return JSON.stringify({ error: 'substitute 需要 scope 提供变量赋值' });
        }
        // 把每个变量替换为对应表达式 (字符串或数字都允许)
        const subs: Record<string, MathNode> = {};
        for (const [k, v] of Object.entries(scope)) {
          subs[k] = math.parse(String(v));
        }
        let node = math.parse(expr);
        node = node.transform(child => {
          if (child.type === 'SymbolNode' && (child as unknown as { name: string }).name in subs) {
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
        const scope = (args.scope ?? {}) as Record<string, unknown>;
        // 数值化所有 scope 值（字符串也允许，mathjs 会自己求值）
        const numericScope: Record<string, number> = {};
        for (const [k, v] of Object.entries(scope)) {
          if (typeof v === 'number') {
            numericScope[k] = v;
            continue;
          }
          const evaluated = math.evaluate(String(v));
          if (typeof evaluated !== 'number' || !Number.isFinite(evaluated)) {
            return JSON.stringify({ error: `scope.${k} 求值非有限数: ${evaluated}` });
          }
          numericScope[k] = evaluated;
        }
        const result = math.evaluate(expr, numericScope);
        if (typeof result === 'number' && !Number.isFinite(result)) throw new Error('求值结果不是有限数');
        return JSON.stringify({
          expression: expr,
          scope: numericScope,
          value: typeof result === 'number' ? result : String(result),
        });
      }

      default:
        return JSON.stringify({ error: `未知操作: ${op}` });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({ error: `符号计算失败: ${message}` });
  }
}

// 载完 mathjs 先报一声开始算，主线程从这时起计时（载入耗时与输入无关，不算进时限）；再交回这次调用的结果原文
parentPort?.postMessage(true);
parentPort?.postMessage(compute(workerData));
