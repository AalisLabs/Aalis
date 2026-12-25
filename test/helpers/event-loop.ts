/** 跑 work，数期间事件循环转了几圈；每转一圈调一次 onTurn，给它这是第几圈（从 1 数） */
export async function turnsDuring<T>(work: () => Promise<T>, onTurn?: (turn: number) => unknown) {
  let turns = 0;
  let running = true;
  const tick = () => {
    if (!running) return;
    turns++;
    onTurn?.(turns);
    setImmediate(tick);
  };
  setImmediate(tick);
  try {
    return { result: await work(), turns };
  } finally {
    running = false;
  }
}
