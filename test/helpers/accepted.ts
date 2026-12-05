/**
 * 断言管理动作被受理，交回它做完时兑现的 Promise。内核被拒时当场返回 false，这里抛错让用例失败。用例要在动作的结果上挂
 * then、把它存起来稍后再等、或交给只收 Promise 的函数时用；场景里可能被拒的动作不用它
 */
export function accepted<T>(result: false | Promise<T>): Promise<T> {
  if (result === false) throw new Error('管理动作被拒');
  return result;
}
