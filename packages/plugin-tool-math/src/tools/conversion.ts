import type { BoundTools } from '@aalis/api-tools';
import { finite, resultJson } from '../lib/numeric.js';

// ===== 单位转换映射 =====

interface UnitCategory {
  label: string;
  units: Record<string, { factor: number; label: string }>;
}

// 温度特殊处理，其他线性换算。系数用定义值，写不成有限小数的写成算式：英寸 0.0254 m、磅 0.45359237 kg、标准重力 9.80665 m/s²，
// 面积、体积、力与功率的英制单位由它们推出
const CATEGORIES: Record<string, UnitCategory> = {
  length: {
    label: '长度',
    units: {
      km: { factor: 1000, label: '千米' },
      m: { factor: 1, label: '米' },
      dm: { factor: 0.1, label: '分米' },
      cm: { factor: 0.01, label: '厘米' },
      mm: { factor: 0.001, label: '毫米' },
      um: { factor: 1e-6, label: '微米' },
      nm: { factor: 1e-9, label: '纳米' },
      mi: { factor: 1609.344, label: '英里' },
      yd: { factor: 0.9144, label: '码' },
      ft: { factor: 0.3048, label: '英尺' },
      in: { factor: 0.0254, label: '英寸' },
      nmi: { factor: 1852, label: '海里' },
      au: { factor: 1.495978707e11, label: '天文单位' },
      ly: { factor: 299792458 * 31557600, label: '光年' }, // 光速 × 儒略年
      li: { factor: 500, label: '里' },
      zhang: { factor: 10 / 3, label: '丈' },
      chi: { factor: 1 / 3, label: '尺' },
      cun: { factor: 1 / 30, label: '寸' },
    },
  },
  mass: {
    label: '质量',
    units: {
      t: { factor: 1000, label: '吨' },
      kg: { factor: 1, label: '千克' },
      g: { factor: 0.001, label: '克' },
      mg: { factor: 1e-6, label: '毫克' },
      ug: { factor: 1e-9, label: '微克' },
      lb: { factor: 0.45359237, label: '磅' },
      oz: { factor: 0.028349523125, label: '盎司' }, // 1/16 磅
      st: { factor: 6.35029318, label: '英石' }, // 14 磅
      jin: { factor: 0.5, label: '斤' },
      liang: { factor: 0.05, label: '两' },
    },
  },
  area: {
    label: '面积',
    units: {
      sqkm: { factor: 1e6, label: '平方千米' },
      ha: { factor: 1e4, label: '公顷' },
      sqm: { factor: 1, label: '平方米' },
      sqcm: { factor: 1e-4, label: '平方厘米' },
      sqmm: { factor: 1e-6, label: '平方毫米' },
      sqmi: { factor: 2589988.110336, label: '平方英里' }, // 640 英亩
      acre: { factor: 4046.8564224, label: '英亩' }, // 43560 平方英尺
      sqft: { factor: 0.09290304, label: '平方英尺' }, // 0.3048²
      sqin: { factor: 6.4516e-4, label: '平方英寸' },
      mu: { factor: 2000 / 3, label: '亩' }, // 1/15 公顷
    },
  },
  volume: {
    label: '体积',
    units: {
      m3: { factor: 1000, label: '立方米' },
      L: { factor: 1, label: '升' },
      mL: { factor: 0.001, label: '毫升' },
      gal: { factor: 3.785411784, label: '美制加仑' }, // 231 立方英寸，以下各量器依次分它
      qt: { factor: 0.946352946, label: '夸脱' },
      pt: { factor: 0.473176473, label: '品脱' },
      cup: { factor: 0.2365882365, label: '杯' },
      floz: { factor: 0.0295735295625, label: '液盎司' },
      tbsp: { factor: 0.01478676478125, label: '汤匙' },
      tsp: { factor: 0.00492892159375, label: '茶匙' },
      cm3: { factor: 0.001, label: '立方厘米' },
    },
  },
  speed: {
    label: '速度',
    units: {
      mps: { factor: 1, label: '米/秒' },
      kmph: { factor: 1 / 3.6, label: '千米/时' },
      mph: { factor: 0.44704, label: '英里/时' },
      knot: { factor: 1852 / 3600, label: '节' }, // 海里每小时
      fps: { factor: 0.3048, label: '英尺/秒' },
      mach: { factor: 343, label: '马赫' },
      c: { factor: 299792458, label: '光速' },
    },
  },
  time: {
    label: '时间',
    units: {
      y: { factor: 31557600, label: '年' },
      mo: { factor: 2629800, label: '月(30.44天)' },
      w: { factor: 604800, label: '周' },
      d: { factor: 86400, label: '天' },
      h: { factor: 3600, label: '小时' },
      min: { factor: 60, label: '分钟' },
      s: { factor: 1, label: '秒' },
      ms: { factor: 0.001, label: '毫秒' },
      us: { factor: 1e-6, label: '微秒' },
      ns: { factor: 1e-9, label: '纳秒' },
    },
  },
  data: {
    label: '数据量',
    units: {
      bit: { factor: 0.125, label: '比特' },
      B: { factor: 1, label: '字节' },
      KB: { factor: 1024, label: 'KB' },
      MB: { factor: 1048576, label: 'MB' },
      GB: { factor: 1073741824, label: 'GB' },
      TB: { factor: 1099511627776, label: 'TB' },
      PB: { factor: 1125899906842624, label: 'PB' },
      kB: { factor: 1000, label: 'kB (十进制)' },
      mB: { factor: 1e6, label: 'MB (十进制)' },
      gB: { factor: 1e9, label: 'GB (十进制)' },
      tB: { factor: 1e12, label: 'TB (十进制)' },
    },
  },
  pressure: {
    label: '压强',
    units: {
      Pa: { factor: 1, label: '帕斯卡' },
      kPa: { factor: 1000, label: '千帕' },
      MPa: { factor: 1e6, label: '兆帕' },
      bar: { factor: 1e5, label: '巴' },
      atm: { factor: 101325, label: '标准大气压' },
      psi: { factor: (0.45359237 * 9.80665) / 0.0254 ** 2, label: '磅/平方英寸' },
      mmHg: { factor: 133.322387415, label: '毫米汞柱' }, // 汞的密度约定为 13595.1 kg/m³
      torr: { factor: 101325 / 760, label: '托' }, // 1/760 标准大气压
    },
  },
  energy: {
    label: '能量',
    units: {
      J: { factor: 1, label: '焦耳' },
      kJ: { factor: 1000, label: '千焦' },
      cal: { factor: 4.184, label: '卡' },
      kcal: { factor: 4184, label: '千卡' },
      Wh: { factor: 3600, label: '瓦时' },
      kWh: { factor: 3600000, label: '千瓦时' },
      eV: { factor: 1.602176634e-19, label: '电子伏' }, // 2019 年 SI 的基本电荷
      BTU: { factor: 1055.05585262, label: '英热单位' }, // 国际蒸汽表：比热 4186.8 J/(kg K)，1 磅升 1 华氏度
    },
  },
  power: {
    label: '功率',
    units: {
      W: { factor: 1, label: '瓦' },
      kW: { factor: 1000, label: '千瓦' },
      MW: { factor: 1e6, label: '兆瓦' },
      hp: { factor: 550 * 0.3048 * 0.45359237 * 9.80665, label: '马力' }, // 550 英尺磅力每秒
      PS: { factor: 75 * 9.80665, label: '公制马力' }, // 75 千克力米每秒
    },
  },
  angle: {
    label: '角度',
    units: {
      deg: { factor: 1, label: '度' },
      rad: { factor: 180 / Math.PI, label: '弧度' },
      grad: { factor: 0.9, label: '百分度' },
      arcmin: { factor: 1 / 60, label: '角分' },
      arcsec: { factor: 1 / 3600, label: '角秒' },
      turn: { factor: 360, label: '圈' },
    },
  },
};

export function registerConversionTools(tools: BoundTools): void {
  // 构建分类列表供 description
  const categoryList = Object.entries(CATEGORIES)
    .map(([key, cat]) => `${key}(${cat.label})：${Object.keys(cat.units).join(', ')}`)
    .join('\n');

  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_unit_convert',
        description: `单位换算工具。支持温度特殊转换(C/F/K)和以下线性单位：\n${categoryList}`,
        parameters: {
          type: 'object',
          properties: {
            value: { type: 'number', description: '要转换的数值' },
            from: { type: 'string', description: '源单位（如 km, lb, C, F）' },
            to: { type: 'string', description: '目标单位' },
          },
          required: ['value', 'from', 'to'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: async args => {
      try {
        const { value, from, to } = args as { value: number; from: string; to: string };
        finite(value);
        // 温度特殊处理
        if (isTemperature(from) && isTemperature(to)) {
          const celsius = from === 'F' ? ((value - 32) * 5) / 9 : from === 'K' ? value - 273.15 : value;
          const result = to === 'F' ? (celsius * 9) / 5 + 32 : to === 'K' ? celsius + 273.15 : celsius;
          return resultJson({ value, from, to, result });
        }

        // 查找单位所属分类
        const fromCat = findCategory(from);
        const toCat = findCategory(to);

        if (!fromCat) return JSON.stringify({ error: `未知单位：${from}` });
        if (!toCat) return JSON.stringify({ error: `未知单位：${to}` });
        if (fromCat !== toCat) {
          return JSON.stringify({ error: `单位不兼容：${from}(${fromCat.label}) 和 ${to}(${toCat.label})` });
        }

        const result = value * (fromCat.units[from].factor / toCat.units[to].factor);

        return resultJson({
          value,
          from: `${from} (${fromCat.units[from].label})`,
          to: `${to} (${toCat.units[to].label})`,
          result,
          category: fromCat.label,
        });
      } catch (err: unknown) {
        return JSON.stringify({ error: (err as Error).message });
      }
    },
  });
}

function isTemperature(unit: string): boolean {
  return ['C', 'F', 'K'].includes(unit);
}

function findCategory(unit: string): UnitCategory | null {
  for (const cat of Object.values(CATEGORIES)) {
    if (Object.hasOwn(cat.units, unit)) return cat;
  }
  return null;
}
