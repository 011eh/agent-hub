export * from "../../src/model/index.ts";

import type { ControlSettings, InputItem, JobKind } from "../../src/model/index.ts";

export type ComposerSettings = ControlSettings;

export type ComposerJobRequest = ComposerSettings & { prompt: string; items?: InputItem[]; confirmTerminal?: boolean; interrupt?: boolean; clientRequestId?: string } & (
  { sessionId: string } | { kind: JobKind; cwd: string }
);
