/** 把 process.platform 换成 value 跑 act，跑完换回 */
export async function onPlatform<T>(value: NodeJS.Platform, act: () => T | Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  Object.defineProperty(process, 'platform', { ...platform, value });
  try {
    return await act();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
}
