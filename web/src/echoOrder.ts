export function insertEchoesAtSendBoundary<T extends { seq: number; ts?: string; role?: string }>(
  blocks: readonly T[],
  echoes: readonly T[],
): T[] {
  const ordered = [...blocks];
  const appended: T[] = [];
  for (const echo of echoes) {
    if (echo.seq <= 0) {
      appended.push(echo);
      continue;
    }

    const echoAt = echo.ts ? Date.parse(echo.ts) : Number.NaN;
    let insertionIndex = 0;
    for (let index = 0; index < ordered.length; index++) {
      const block = ordered[index];
      const blockAt = block.ts ? Date.parse(block.ts) : Number.NaN;
      // 较早输入的确认消息可能在读取本次发送的 baseSeq 之后才被持久化。
      // 它的事件序列更晚，但时间戳仍把它排在此 echo 之前。
      if (block.seq <= echo.seq || block.role === "user" && echo.role === "user" &&
          Number.isFinite(echoAt) && Number.isFinite(blockAt) && blockAt <= echoAt) {
        insertionIndex = index + 1;
      }
    }
    ordered.splice(insertionIndex, 0, echo);
  }
  return [...ordered, ...appended];
}
