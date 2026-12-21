import { expect } from 'vitest';
import { resolveText, textOf } from '../../packages/schema-i18n/src/index.js';

/** 操作报错：原文合 message；报错给人看，换成英文的读者时整句跟着换，不留中文。交回原文 */
export async function refused(operation: () => unknown, message: string | RegExp): Promise<string> {
  let error: unknown;
  try {
    await operation();
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(message);
  const told = textOf(error);
  expect(typeof told === 'string' ? told : resolveText(told, ['en'])).not.toMatch(/\p{Script=Han}/u);
  return (error as Error).message;
}
