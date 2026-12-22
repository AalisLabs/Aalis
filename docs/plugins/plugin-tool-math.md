# plugin-tool-math — 数学计算工具集

**包名**: `@aalis/plugin-tool-math`  
**源码**: `packages/plugin-tool-math/src/index.ts`

## 概述

为 AI 提供数值与符号计算工具，覆盖 11 个类别，每个类别对应一个工具，统一注册到 `math` 工具组，可按类别单独开关。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-tool-math',
  displayName: '数学工具',
  subsystem: 'tools',
  apply(caps) { /* 见源码 */ },
  uses: {
    tools: optional(tools),
    config,
    logger,
    lifecycle,
    processService: optional(processService),
  },
});
```

## 配置

各类别独立开关，关闭后不注册该类别下的工具。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `evaluate` | object | — | 表达式计算 |
| `evaluate.enabled` | boolean | `true` | 启用表达式计算工具 |
| `statistics` | object | — | 统计分析 |
| `statistics.enabled` | boolean | `true` | 启用统计分析工具 |
| `matrix` | object | — | 矩阵运算 |
| `matrix.enabled` | boolean | `true` | 启用矩阵运算工具 |
| `numberTheory` | object | — | 数论与组合 |
| `numberTheory.enabled` | boolean | `true` | 启用数论工具 |
| `geometry` | object | — | 几何计算 |
| `geometry.enabled` | boolean | `true` | 启用几何计算工具 |
| `conversion` | object | — | 单位换算 |
| `conversion.enabled` | boolean | `true` | 启用单位换算工具 |
| `financial` | object | — | 金融数学 |
| `financial.enabled` | boolean | `true` | 启用金融数学工具 |
| `calculus` | object | — | 微积分 |
| `calculus.enabled` | boolean | `true` | 启用微积分工具 |
| `equation` | object | — | 方程求解 |
| `equation.enabled` | boolean | `true` | 启用方程求解工具 |
| `baseConvert` | object | — | 进制转换 |
| `baseConvert.enabled` | boolean | `true` | 启用进制转换工具 |
| `symbolic` | object | — | 符号代数 (mathjs) |
| `symbolic.enabled` | boolean | `true` | 启用符号计算工具：符号求导、化简、有理化、LaTeX 输出等，基于 mathjs |

## 计算类别

| 类别 | 工具 | 说明 |
|---|---|---|
| 表达式求值 | `math_eval` | 数学表达式解析与计算，按浮点算。`factorial`、`comb`、`perm`、`gcd`、`lcm` 用整数运算交回精确值：`comb`、`perm`、`gcd`、`lcm` 的参数取整后须在安全整数以内（绝对值不超过 2^53−1），`factorial` 的参数须是非负整数，结果大于 2^53−1 时返回错误（阶乘因此最大 18!），更大的精确值用 `math_number_theory` 算。`math_calculus` 的表达式用同一个求值器 |
| 统计分析 | `math_statistics` | 均值/中位数/方差/标准差等。线性回归的方程用六位有效数字表示系数，省略小数末尾的零，斜率和截距的数值字段保留计算精度 |
| 矩阵运算 | `math_matrix` | 矩阵乘法/转置/行列式/逆矩阵。矩阵每行等长且非空，乘积最多 100000 项。消元按原矩阵每列绝对值的最大值乘以行列数的较大者及 `Number.EPSILON` 取判零容差 |
| 数论 | `math_number_theory` | 质数判定/因数分解/GCD/LCM。所做运算用到的整数参数（`n`、`k`、`m`、`start`、`end`，以及 GCD、LCM 的 `numbers` 各项）取整后须在安全整数以内（绝对值不超过 2^53−1），`numbers` 须是数组，用不到的参数不查（GCD、LCM 给了 `numbers` 时不用 `n`、`k`，区间素数给了 `end` 时不用 `n`）。质数判定与因数分解用确定性 Miller–Rabin 与 Pollard rho（欧拉函数、完全数、因数列表由分解算），第 n 个素数与区间素数用筛法，零有无穷多个因数，列举时返回错误。最小公倍数、阶乘、组合数、排列数用整数运算，与斐波那契数、模幂一样以十进制字符串交回精确值，结果大于 1.7976931348623157×10^308（浮点能表示的最大值）时返回错误，阶乘因此最大 170! |
| 几何计算 | `math_geometry` | 面积/体积/距离/角度。二维或三维坐标给出的三角形，若两倍面积不超过最长边平方的 `Number.EPSILON` 倍，工具按共线报错。直线求交时，行列式的绝对值不超过两项乘积绝对值中较大者的 `4 × Number.EPSILON` 倍就判为平行或重合 |
| 单位转换 | `math_unit_convert` | 长度/质量/温度/时间等单位互转 |
| 金融计算 | `math_financial` | 复利/单利/贷款月供（等额本息、等额本金）/现值/终值/NPV/IRR/ROI/CAGR/盈亏平衡/折旧。等额本息的期数至少 1 个月，等额本金的期数在 1 到 1200 个月之间，折旧的使用年限最多 100 年；算现值要给期末一次收到的金额 `finalValue`；NPV、IRR 的 `cashflows` 须是数组，最多 100000 项，每一项是有限数；NPV 算出来不是有限数（数额溢出、`rate` 不是有效的数）时回错误，IRR 的迭代只取大于 -1 的利率，牛顿步到达或越过 -1 时取当前值与 -1 的中点，导数溢出成无穷时算作不收敛 |
| 微积分 | `math_calculus` | 数值导数（1–2 阶）/数值定积分（Simpson 法）/方程求根（牛顿法、二分法）/数列极限近似。数列在 10、100、1000、10000、100000 中依次取小于项数 `n`（默认 100）的项号采样，最后取第 `n` 项作为近似极限。求导按采样值是否全与中点相等分组，各取估计误差最小的一步。有差别的一组里，更细的步长收敛到明显不同的值时以细的为准。工具优先采用有差别且误差达标的一组，仅全相等的一组达标时返回零。两组的估计误差都未达到百万分之一以内时，工具报未收敛。二分法要求函数在区间上连续，端点有根时直接返回，否则两端函数值须异号。区间已无法细分时返回近似根。积分分段数最多 1000000；单次调用计算超过 2 秒即中止并返回错误 |
| 方程求解 | `math_equation` | 一元一次/二次/三次方程、线性方程组（高斯消元，方程多于未知数时把解代回原方程核对，有一个对不上就判无解）、比例式。三次方程的 `roots` 按重数列出三个根 |
| 进制转换 | `math_base_convert` | 2–36 进制安全整数互转、32 位运算（AND/OR/XOR/NOT/SHL/SHR，操作数为 −2147483648 至 4294967295，移位位数为 0 至 31，结果为有符号整数）、IEEE 754 浮点数分析 |
| 符号代数 | `math_symbolic` | 符号求导/化简/有理化/多项式展开（分配律、二项和的平方与立方）/LaTeX 输出，基于 mathjs。变量代入的表达式去除首尾空白后不能为空。求值的表达式有多行时逐行求值，任一行不是有限数都返回错误。每次调用经 [process 服务](../services/process.md)单独起一个 node 子进程算，子进程不继承宿主的环境变量，老生代上限（`--max-old-space-size`）256 MiB：开始算后超过 2 秒即中止并返回超时；整个子进程（起进程、载入 mathjs、算与写结果）另有 10 秒的时限，到时由 process 服务杀掉；撑满内存上限时子进程中止，与到时被杀、别的非 0 退出一样返回「计算占用的内存或时间超过上限，请简化表达式」；结果超过 10 MiB 的返回错误。本插件同一时刻至多一个计算的子进程：几次调用同时来时一次一次算，后来的按先后排队，等排在前面的子进程都退出才起，排队等的时间不算进时限，前面的每一次最长跑到 10 秒的时限才退出。调用被停止或本插件关闭时，排队中的不起子进程，在跑的由 process 服务停掉，都以中止原因失败；调用时已被停止的不排队，直接以中止原因失败。process 服务不在时这个工具返回「符号计算失败：没有进程服务，算不了，请启用 @aalis/plugin-process-local」 |
