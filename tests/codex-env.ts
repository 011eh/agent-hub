import { tmpdir } from "node:os";
import { join } from "node:path";

// A CodexSource without an explicit spoolPath would read this machine's real hook reports.
process.env.AGENTHUB_CODEX_SPOOL ??= join(tmpdir(), "agenthub-test-no-spool", `${process.pid}.jsonl`);
