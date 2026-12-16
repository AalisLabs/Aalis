import type { BoundTools } from '@aalis/api-tools';
import { finite, operationHandler, resultJson } from '../lib/numeric.js';

/**
 * 等额本金期数（月）的上界：100 年。常见最长的房贷在 30 到 50 年，100 年已包住。表逐期算到最后一期，不设上界时
 * Infinity 让循环永不结束、占住整个进程
 */
const MAX_LOAN_MONTHS = 1200;
/**
 * 折旧使用年限的上界：100 年。房屋建筑物这类最长的折旧年限在几十年，100 年已包住。折旧表逐年一行，不设上界时
 * Infinity 让双倍余额递减法的表一直长到内存耗尽
 */
const MAX_USEFUL_LIFE = 100;

/**
 * npv、irr 的 cashflows 项数的上界：按日记的现金流 100 年是 36525 项，10 万项已包住。irr 每次迭代走一遍 cashflows、最多
 * 1000 次，迭代不收敛时走满：10 万项约 0.35 秒；不设上界时 100 万项要占住进程三秒多
 */
const MAX_CASHFLOWS = 100000;

function percent(value: number) {
  return `${finite(value * 100).toFixed(4)}%`;
}

export function registerFinancialTools(tools: BoundTools): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_financial',
        description:
          '金融数学工具。支持: compound_interest(复利计算)、simple_interest(单利)、loan_payment(贷款月供-等额本息)、loan_payment_principal(等额本金)、present_value(现值)、future_value(终值)、npv(净现值)、irr(内部收益率)、roi(投资回报率)、cagr(年均复合增长率)、break_even(盈亏平衡点)、depreciation(折旧-直线法/双倍余额法)',
        parameters: {
          type: 'object',
          properties: {
            operation: { type: 'string', description: '操作类型' },
            principal: { type: 'number', description: '本金/初始金额' },
            rate: { type: 'number', description: '年利率（小数形式，如 0.05 表示 5%）' },
            periods: { type: 'number', description: '期数（年/月，视操作而定）' },
            periodsPerYear: { type: 'integer', description: '每年复利次数（默认 12）' },
            payment: { type: 'number', description: '每期付款' },
            cashflows: { type: 'array', items: { type: 'number' }, description: '现金流序列（NPV/IRR）' },
            initialInvestment: { type: 'number', description: '初始投资' },
            finalValue: { type: 'number', description: '最终价值' },
            fixedCosts: { type: 'number', description: '固定成本' },
            pricePerUnit: { type: 'number', description: '单价' },
            costPerUnit: { type: 'number', description: '单位变动成本' },
            assetCost: { type: 'number', description: '资产原值' },
            salvageValue: { type: 'number', description: '残值' },
            usefulLife: { type: 'number', description: '使用年限' },
            method: { type: 'string', description: '折旧方法 (straight_line / double_declining)' },
          },
          required: ['operation'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: operationHandler((op, args) => {
      const {
        cashflows: flows,
        method = 'straight_line',
        periodsPerYear = 12,
        periods,
        usefulLife,
        rate,
        principal,
        finalValue,
        payment,
        initialInvestment,
        fixedCosts,
        pricePerUnit,
        costPerUnit,
        assetCost,
        salvageValue,
      } = args;
      switch (op) {
        case 'compound_interest': {
          const P = finite(principal);
          const r = finite(rate);
          const t = finite(periods);
          const n = periodsPerYear as number;
          if (n <= 0) throw new Error('每年期数必须为正整数');
          const A = P * (1 + r / n) ** (n * t);
          return resultJson({
            principal: P,
            rate: r,
            periods: t,
            periodsPerYear: n,
            futureValue: A,
            interestEarned: A - P,
          });
        }

        case 'simple_interest': {
          const P = finite(principal);
          const r = finite(rate);
          const t = finite(periods);
          const interest = P * r * t;
          return resultJson({
            principal: P,
            rate: r,
            periods: t,
            interest,
            total: P + interest,
          });
        }

        case 'loan_payment': {
          // 等额本息
          const P = finite(principal);
          const annualRate = finite(rate);
          const months = Math.round(periods as number);
          if (!Number.isSafeInteger(months) || months < 1)
            return JSON.stringify({ error: '期数（月）取整后必须至少为 1' });
          const r = annualRate / 12;
          if (r === 0) {
            const monthly = P / months;
            return resultJson({ monthlyPayment: monthly, totalPayment: P, totalInterest: 0 });
          }
          const monthly = (P * r) / -finite(Math.expm1(-months * Math.log1p(r)));
          const total = monthly * months;
          return resultJson({
            monthlyPayment: monthly,
            totalPayment: total,
            totalInterest: total - P,
          });
        }

        case 'loan_payment_principal': {
          // 等额本金
          const P = finite(principal);
          const annualRate = finite(rate);
          const months = Math.round(periods as number);
          if (!(months >= 1 && months <= MAX_LOAN_MONTHS)) {
            return JSON.stringify({ error: `期数（月）取整后必须在 1 到 ${MAX_LOAN_MONTHS} 之间` });
          }
          const r = annualRate / 12;
          const principalPart = P / months;
          let totalInterest = 0;
          const schedule: {
            month: number;
            payment: number;
            principal: number;
            interest: number;
            remaining: number;
          }[] = [];
          for (let i = 1; i <= months; i++) {
            const remaining = P - principalPart * (i - 1);
            const interest = remaining * r;
            totalInterest += interest;
            if (i <= 12 || i === months) {
              // 只输出前12个月和最后一个月
              schedule.push({
                month: i,
                payment: principalPart + interest,
                principal: principalPart,
                interest,
                remaining: remaining - principalPart,
              });
            }
          }
          return resultJson({
            firstMonthPayment: principalPart + P * r,
            lastMonthPayment: principalPart + principalPart * r,
            totalPayment: P + totalInterest,
            totalInterest,
            schedule,
          });
        }

        case 'present_value': {
          const FV = finite(finalValue ?? payment);
          const r = finite(rate);
          const t = finite(periods);
          const PV = FV / finite((1 + r) ** t);
          return resultJson({ futureValue: FV, rate: r, periods: t, presentValue: PV });
        }

        case 'future_value': {
          const PV = finite(principal);
          const r = finite(rate);
          const t = finite(periods);
          const FV = PV * (1 + r) ** t;
          return resultJson({ presentValue: PV, rate: r, periods: t, futureValue: FV });
        }

        case 'irr':
        case 'npv': {
          const cashflows = (flows as number[] | undefined) ?? [];
          if (cashflows.length > MAX_CASHFLOWS || !cashflows.every(Number.isFinite))
            throw new Error(`cashflows 最多 ${MAX_CASHFLOWS} 项，每一项是有限数`);
          if (op === 'irr') {
            if (cashflows.length < 2) return JSON.stringify({ error: '至少需要 2 个现金流' });
            const irr = computeIRR(cashflows);
            if (irr === null) return JSON.stringify({ error: '无法收敛计算 IRR' });
            return resultJson({ irr, irrPercent: percent(irr) });
          }
          if (!cashflows.length) {
            return JSON.stringify({ error: '需要 cashflows 数组' });
          }
          const invalid = 'NPV 算出来不是有限数（数额溢出，或 rate 不是有效的数），算不出结果';
          const r = rate as number;
          if (!Number.isFinite(r)) throw new Error(invalid);
          let npv = 0;
          for (let i = 0; i < cashflows.length; i++) {
            const discount = (1 + r) ** i;
            if (!Number.isFinite(discount) || discount === 0) throw new Error(invalid);
            npv += cashflows[i] / discount;
          }
          if (!Number.isFinite(npv)) throw new Error(invalid);
          return JSON.stringify({ rate: r, npv, cashflows: cashflows.length });
        }

        case 'roi': {
          const initial = finite(initialInvestment ?? principal);
          const final_ = finite(finalValue);
          if (initial === 0) return JSON.stringify({ error: '初始投资不能为 0' });
          const roi = (final_ - initial) / initial;
          return resultJson({
            initialInvestment: initial,
            finalValue: final_,
            roi,
            roiPercent: percent(roi),
          });
        }

        case 'cagr': {
          const begin = finite(principal ?? initialInvestment);
          const end = finite(finalValue);
          const t = finite(periods);
          if (begin <= 0 || t <= 0) return JSON.stringify({ error: '初始值和期数必须为正数' });
          const cagr = (end / begin) ** (1 / t) - 1;
          return resultJson({
            beginValue: begin,
            endValue: end,
            periods: t,
            cagr,
            cagrPercent: percent(cagr),
          });
        }

        case 'break_even': {
          const fc = finite(fixedCosts);
          const price = finite(pricePerUnit);
          const vc = finite(costPerUnit);
          if (price <= vc) return JSON.stringify({ error: '单价必须大于单位变动成本' });
          const units = fc / (price - vc);
          const revenue = units * price;
          return resultJson({ breakEvenUnits: units, breakEvenRevenue: revenue });
        }

        case 'depreciation': {
          const cost = finite(assetCost);
          const salvage = finite(salvageValue);
          const life = Math.round(usefulLife as number);

          if (!(life >= 1 && life <= MAX_USEFUL_LIFE)) {
            return JSON.stringify({ error: `使用年限取整后必须在 1 到 ${MAX_USEFUL_LIFE} 之间` });
          }

          if (method === 'straight_line') {
            const annual = (cost - salvage) / life;
            const schedule = Array.from({ length: life }, (_, i) => ({
              year: i + 1,
              depreciation: annual,
              bookValue: cost - annual * (i + 1),
            }));
            return resultJson({ method: '直线法', annualDepreciation: annual, schedule });
          }

          if (method === 'double_declining') {
            const rate = 2 / life;
            const schedule: { year: number; depreciation: number; bookValue: number }[] = [];
            let bv = cost;
            for (let y = 1; y <= life; y++) {
              let dep = bv * rate;
              if (bv - dep < salvage) dep = bv - salvage;
              if (dep < 0) dep = 0;
              bv -= dep;
              schedule.push({ year: y, depreciation: dep, bookValue: bv });
            }
            return resultJson({ method: '双倍余额递减法', schedule });
          }

          return JSON.stringify({ error: `未知折旧方法: ${method}` });
        }

        default:
          return JSON.stringify({ error: `未知操作: ${op}` });
      }
    }),
  });
}

// Newton-Raphson 法求 IRR
function computeIRR(cashflows: number[]): number | null {
  let rate = 0.1;
  for (let iter = 0; iter < 1000; iter++) {
    let npv = 0,
      dnpv = 0;
    for (let i = 0; i < cashflows.length; i++) {
      const pow = (1 + rate) ** i;
      npv += cashflows[i] / pow;
      dnpv -= (i * cashflows[i]) / (pow * (1 + rate));
    }
    if (Math.abs(dnpv) < 1e-15) return null;
    const newRate = rate - npv / dnpv;
    if (newRate <= -1) {
      // 折现因子须为正。折半步长再小也不能当作牛顿法收敛。
      rate = (rate - 1) / 2;
      if (rate === -1) return null;
      continue;
    }
    // 导数溢出成无穷时步长是有限数除以无穷、成了 0，看着像收敛：这时算不出，不把当前利率当结果交回。npv 不是有限数时步长
    // 也不是有限数，不会落进这里
    if (Math.abs(newRate - rate) < 1e-10) return Number.isFinite(dnpv) ? newRate : null;
    rate = newRate;
  }
  return null;
}
