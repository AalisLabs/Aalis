/** 记忆后端的两个条数上限，不给的取配置的默认值 */
export type Limits = { rangeQueryLimit?: number; crossSessionMaxLimit?: number };

/** 直接构造后端服务时交给它的上限：一直是给的这一份，不随配置变 */
export const fixedLimits = (limits?: Limits) => () => ({
  rangeQueryLimit: 500,
  crossSessionMaxLimit: 1000,
  ...limits,
});
