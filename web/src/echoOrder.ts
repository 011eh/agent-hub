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
      // A message from an earlier input can be persisted after this send's baseSeq was read.
      // Its event sequence is newer, while its timestamp still places it before this echo.
      if (block.seq <= echo.seq || block.role === "user" && echo.role === "user" &&
          Number.isFinite(echoAt) && Number.isFinite(blockAt) && blockAt <= echoAt) {
        insertionIndex = index + 1;
      }
    }
    ordered.splice(insertionIndex, 0, echo);
  }
  return [...ordered, ...appended];
}
