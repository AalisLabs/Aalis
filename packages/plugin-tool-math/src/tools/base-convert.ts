import type { BoundTools } from '@aalis/api-tools';
import { finite, readOperation } from '../lib/numeric.js';
export function registerBaseConvertTools(tools: BoundTools): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_base_convert',
        description:
          '数制转换与位运算工具。支持: convert(任意进制转换 2-36)、to_all(一次输出二/八/十/十六进制)、bitwise(位运算 AND/OR/XOR/NOT/SHL/SHR)、float_analyze(IEEE 754 浮点数分析)',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              description: '操作类型',
              enum: ['convert', 'to_all', 'bitwise', 'float_analyze'],
            },
            value: { type: 'string', description: '输入值（字符串形式）' },
            fromBase: { type: 'number', description: '源进制 (2-36，默认 10)' },
            toBase: { type: 'number', description: '目标进制 (2-36)' },
            // 位运算
            bitwiseOp: {
              type: 'string',
              description: '32 位运算，操作数为 -2147483648 至 4294967295，结果为有符号整数',
              enum: ['AND', 'OR', 'XOR', 'NOT', 'SHL', 'SHR'],
            },
            value2: { type: 'string', description: '第二个操作数或移位位数（0–31）' },
          },
          required: ['operation', 'value'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async args => {
      try {
        const op = readOperation(args);

        const { value } = args;
        if (typeof value !== 'string' || !value.trim()) throw new Error('需要非空数值字符串');
        const fromBase = finite(args.fromBase, 10);
        switch (op) {
          case 'convert': {
            const toBase = finite(args.toBase, 10);
            checkBase(toBase);
            const decimal = parseInteger(value, fromBase);
            return JSON.stringify({
              input: value,
              fromBase,
              toBase,
              result: decimal.toString(toBase).toUpperCase(),
              decimal,
            });
          }

          case 'to_all': {
            const decimal = parseInteger(value, fromBase);
            return JSON.stringify({
              input: value,
              fromBase,
              decimal,
              binary: decimal.toString(2),
              octal: decimal.toString(8),
              hex: decimal.toString(16).toUpperCase(),
            });
          }

          case 'bitwise': {
            const { bitwiseOp } = args;
            const a = bitOperand(value, fromBase);
            if (bitwiseOp === 'NOT') {
              const result = ~a;
              return JSON.stringify({
                operation: `NOT ${a}`,
                result,
                binary: `~${(a >>> 0).toString(2)} = ${(result >>> 0).toString(2)}`,
              });
            }

            const b = bitOperand(args.value2, fromBase);
            if ((bitwiseOp === 'SHL' || bitwiseOp === 'SHR') && (b < 0 || b > 31))
              throw new Error('移位位数必须在 0–31 之间');
            let result: number;
            let symbol: string;
            switch (bitwiseOp) {
              case 'AND':
                result = a & b;
                symbol = '&';
                break;
              case 'OR':
                result = a | b;
                symbol = '|';
                break;
              case 'XOR':
                result = a ^ b;
                symbol = '^';
                break;
              case 'SHL':
                result = a << b;
                symbol = '<<';
                break;
              case 'SHR':
                result = a >> b;
                symbol = '>>';
                break;
              default:
                return JSON.stringify({ error: `未知位运算: ${bitwiseOp}` });
            }
            return JSON.stringify({
              operation: `${a} ${symbol} ${b}`,
              result,
              binaryA: (a >>> 0).toString(2),
              binaryB: (b >>> 0).toString(2),
              binaryResult: (result >>> 0).toString(2),
            });
          }

          case 'float_analyze': {
            const number = finite(Number(value));
            const view = new DataView(new ArrayBuffer(8));
            view.setFloat64(0, number);
            const hi = view.getUint32(0);
            const lo = view.getUint32(4);
            const bits = hi.toString(2).padStart(32, '0') + lo.toString(2).padStart(32, '0');
            const sign = bits[0];
            const exponent = bits.slice(1, 12);
            const mantissa = bits.slice(12);
            const expValue = Math.max(1, parseInt(exponent, 2)) - 1023;
            return JSON.stringify({
              value: number,
              sign: sign === '0' ? '+' : '-',
              exponentBits: exponent,
              exponentValue: expValue,
              mantissaBits: mantissa,
              isNaN: false,
              isFinite: true,
              isInteger: Number.isInteger(number),
              isSafeInteger: Number.isSafeInteger(number),
              epsilon: Number.EPSILON,
              maxSafeInteger: Number.MAX_SAFE_INTEGER,
            });
          }

          default:
            return JSON.stringify({ error: `未知操作: ${op}` });
        }
      } catch (err: unknown) {
        return JSON.stringify({ error: (err as Error).message });
      }
    },
  });
}

function checkBase(base: number) {
  if (!Number.isInteger(base) || base < 2 || base > 36) throw new Error('进制范围 2-36');
}

function parseInteger(input: unknown, base: number) {
  checkBase(base);
  if (typeof input !== 'string' || !/^[-+]?[0-9a-z]+$/i.test(input)) throw new Error('无效整数');
  const value = Number.parseInt(input, base);
  if (!Number.isSafeInteger(value) || [...input.replace(/^[+-]/, '')].some(ch => Number.parseInt(ch, 36) >= base))
    throw new Error('数位无效或超出安全整数范围');
  return value;
}

function bitOperand(input: unknown, base: number) {
  const value = parseInteger(input, base);
  if (value < -0x80000000 || value > 0xffffffff) throw new Error('位运算只支持 32 位整数');
  return value;
}
