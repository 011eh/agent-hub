import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { ControlError, type SessionTask, type TaskOutput } from "../../model/index.ts";

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export async function readTaskOutput(task: SessionTask | undefined, taskId: string, homeDir: string, since: number, limit: number): Promise<TaskOutput> {
  if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new ControlError("invalid", "Invalid output cursor or limit");
  limit = Math.min(limit, 65536);
  const path = task?.outputPath;
  if (!/^[\w-]+$/.test(taskId) || !path || !isAbsolute(path) || basename(path) !== `${taskId}.output` || basename(dirname(path)) !== "tasks") throw new ControlError("not_found", "Task output not found");
  try {
    const canonical = await realpath(path);
    const roots = await Promise.all([tmpdir(), homeDir].map(root => realpath(root).catch(() => undefined)));
    if (!roots.some(root => root && inside(root, canonical))) throw new ControlError("not_found", "Task output not found");
    const handle = await open(canonical, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new ControlError("not_found", "Task output not found");
      const truncatedHead = since === 0 && info.size > limit;
      let start = truncatedHead ? info.size - limit : Math.min(since, info.size);
      const bytes = Buffer.alloc(Math.min(limit, info.size - start));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
      let head = 0;
      while (head < bytesRead && (bytes[head]! & 0xc0) === 0x80) head++;
      let end = bytesRead;
      // Leave an incomplete UTF-8 character for the next poll.
      if (end > head) {
        let lead = end - 1;
        while (lead > head && (bytes[lead]! & 0xc0) === 0x80) lead--;
        const first = bytes[lead]!;
        const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
        if (lead + width > end) end = lead;
      }
      start += end;
      return { text: bytes.subarray(head, end).toString("utf8"), offset: start, size: info.size, truncatedHead, done: task!.status !== "running" && start >= info.size };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError("not_found", "Task output not found");
  }
}
