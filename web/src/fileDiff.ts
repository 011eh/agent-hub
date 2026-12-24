export type FileChangeStatus = "modified" | "added" | "deleted" | "renamed" | "untracked";

export interface FileChange {
  path: string;
  relative: string;
  oldRelative?: string;
  status: FileChangeStatus;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface FileChangesResponse { repo: boolean; root: string | null; files: FileChange[]; truncated: boolean }

export interface DiffLine { type: "context" | "add" | "del"; text: string }
export interface DiffHunk { oldStart: number; newStart: number; lines: DiffLine[] }
export interface FileDiffResponse {
  path: string;
  relative: string;
  status: FileChangeStatus | "unchanged";
  binary: boolean;
  tooLarge: boolean;
  hunks: DiffHunk[];
}

/** 一侧的一行。hunk 和 index 指向该侧在 hunk 内的行序，用于取语法高亮结果。 */
export interface DiffCell { number: number; text: string; hunk: number; index: number }

export interface DiffRow {
  left?: DiffCell;
  right?: DiffCell;
  /** 连续改动行共用的序号，未改动的行没有。 */
  change?: number;
  /** 该改动的第一行。 */
  first?: boolean;
  /** 分隔行：此处省略的未改动行数。 */
  gap?: number;
}

// Git 用 +N,0 表示删除发生在当前第 N 行之后（包括 +0,0）。
function firstNewLine(hunk: DiffHunk): number {
  return hunk.newStart + (hunk.lines.every(line => line.type === "del") ? 1 : 0);
}

/** 把 hunk 转为左右对齐的行：同一处改动内的删除与新增按顺序配对，较短的一侧留空。 */
export function pairRows(hunks: readonly DiffHunk[]) {
  const rows: DiffRow[] = [];
  let changes = 0, additions = 0, deletions = 0, last = 1;
  let nextNew = 1;
  for (const [hunk, block] of hunks.entries()) {
    const { oldStart, lines } = block;
    const newStart = firstNewLine(block);
    let oldNumber = oldStart, newNumber = newStart, oldIndex = 0, newIndex = 0;
    if (newStart > nextNew) rows.push({ gap: newStart - nextNew });
    let removed: DiffCell[] = [], added: DiffCell[] = [];
    const flush = () => {
      const count = Math.max(removed.length, added.length);
      for (let index = 0; index < count; index++) {
        rows.push({ left: removed[index], right: added[index], change: changes, ...(index === 0 ? { first: true } : {}) });
      }
      if (count) changes++;
      additions += added.length;
      deletions += removed.length;
      removed = [];
      added = [];
    };
    for (const line of lines) {
      if (line.type === "context") flush();
      const left = line.type !== "add" ? { number: oldNumber++, text: line.text, hunk, index: oldIndex++ } : undefined;
      const right = line.type !== "del" ? { number: newNumber++, text: line.text, hunk, index: newIndex++ } : undefined;
      if (line.type === "context") rows.push({ left, right });
      else if (left) removed.push(left);
      else if (right) added.push(right);
    }
    flush();
    nextNew = newNumber;
    last = Math.max(last, oldNumber - 1, newNumber - 1);
  }
  return { rows, changes, additions, deletions, digits: String(last).length };
}

/** 每个 hunk 在某一侧的完整文本，供整段语法高亮。 */
export function sideText(hunk: DiffHunk, side: "left" | "right"): string {
  const skipped = side === "left" ? "add" : "del";
  return hunk.lines.filter(line => line.type !== skipped).map(line => line.text).join("\n");
}

/** 当前文件中的一处改动。deleted 的 start 是被删内容之后的那一行，可能超出文件末尾。 */
export interface GutterMarker { kind: "added" | "modified" | "deleted"; start: number; end: number; original: string[] }

export function gutterMarkers(hunks: readonly DiffHunk[]): GutterMarker[] {
  const markers: GutterMarker[] = [];
  for (const hunk of hunks) {
    let number = firstNewLine(hunk), start = number, added = 0;
    let original: string[] = [];
    const flush = () => {
      if (added) markers.push({ kind: original.length ? "modified" : "added", start, end: start + added - 1, original });
      else if (original.length) markers.push({ kind: "deleted", start, end: start, original });
      added = 0;
      original = [];
    };
    for (const line of hunk.lines) {
      if (line.type === "context") { flush(); start = ++number; continue; }
      if (line.type === "del") original.push(line.text);
      else { added++; number++; }
    }
    flush();
  }
  return markers;
}

export interface LineMarker { marker: GutterMarker; change: number; first: boolean; after: boolean }

/** 删除可以同时出现在最后一行的上方和下方。分块预览尚未读到末尾时不显示越界标记。 */
export function markersByLine(hunks: readonly DiffHunk[], lineCount: number, complete: boolean): Map<number, LineMarker[]> {
  const lines = new Map<number, LineMarker[]>();
  for (const [change, marker] of gutterMarkers(hunks).entries()) {
    const after = marker.kind === "deleted" && marker.start === lineCount + 1 && complete && lineCount > 0;
    for (let line = after ? lineCount : marker.start; line <= Math.min(marker.end, lineCount); line++) {
      const marks = lines.get(line) ?? [];
      marks.push({ marker, change, first: after || line === marker.start, after });
      lines.set(line, marks);
    }
  }
  return lines;
}
