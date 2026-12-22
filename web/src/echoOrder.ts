export function insertEchoesAtSendBoundary<T extends { seq: number }>(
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

    let insertionIndex = 0;
    for (let index = 0; index < ordered.length; index++) {
      if (ordered[index].seq <= echo.seq) insertionIndex = index + 1;
    }
    ordered.splice(insertionIndex, 0, echo);
  }
  return [...ordered, ...appended];
}
