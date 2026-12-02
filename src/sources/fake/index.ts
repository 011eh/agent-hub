import { randomUUID } from "node:crypto";
import { ControlError } from "../../model/index.ts";
import type { AgentSource, ApprovalDecision, ControlStartRequest, HubEvent, Page, SessionMeta, SourceControl, TurnHandle, TurnResult } from "../../model/index.ts";
import type { SourceContext } from "../index.ts";

type EventBody = HubEvent extends infer Event ? Event extends HubEvent ? Omit<Event, "sessionId" | "seq" | "ts"> : never : never;

export class FakeSource implements AgentSource {
  kind: string;
  capabilities = { liveDelta: true, status: true, control: true };
  control: FakeControl;
  meta: SessionMeta;
  events: HubEvent[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private intervalMs: number;
  private demos: SessionMeta[] = [];
  private history = new Map<string, HubEvent[]>();
  private rich: boolean;
  private emit?: (event: HubEvent) => void;
  private upsert?: (meta: SessionMeta) => void;

  constructor(machine: string, intervalMs = 150, rich = false, kind = "fake") {
    this.kind = kind;
    this.intervalMs = intervalMs;
    this.rich = rich;
    this.meta = {
      sessionId: `${machine}:${this.kind}:scripted`, machine, kind: this.kind, nativeId: "scripted",
      title: "Scripted demo", status: "unknown", capabilities: { ...this.capabilities, control: false },
      startedAt: new Date().toISOString(),
      cwd: "D:\\projects\\agenthub",
      context: { used: 342000, window: 475000, updatedAt: new Date().toISOString(), source: "codex_rollout" },
    };
    if (rich) this.seedDemo(machine);
    this.control = new FakeControl(machine, event => {
      const events = this.history.get(event.sessionId) ?? [];
      events.push(event);
      this.history.set(event.sessionId, events);
      this.emit?.(event);
    }, meta => this.upsert?.(meta), Math.max(10, intervalMs), this.kind === "fake" ? "codex" : this.kind);
  }

  private seedDemo(machine: string): void {
    const titles = ["检查后端接口与事件流", "重构会话元数据同步", "等待执行数据库迁移", "修复构建失败", "验证长时间线性能"];
    for (let index = 0; index < 50; index++) {
      const nativeId = index === 0 ? "long-history" : `demo-${index}`;
      const ts = new Date(Date.now() - index * 60000).toISOString();
      const status = index === 2 ? "waiting_approval" : index === 3 ? "error" : index % 8 === 0 ? "running" : "idle";
      const meta: SessionMeta = { ...this.meta, sessionId: `${machine}:${this.kind}:${nativeId}`, nativeId, title: `${titles[index % titles.length]} ${index + 1}`, status, startedAt: ts, updatedAt: ts, capabilities: { ...this.capabilities, liveDelta: index % 2 === 0, control: false } };
      this.demos.push(meta);
      const count = index === 0 ? 20000 : 12;
      const events: HubEvent[] = [];
      const add = (record: Record<string, unknown>) => events.push({ sessionId: meta.sessionId, seq: events.length + 1, ts, ...record } as HubEvent);
      for (let seq = 1; seq <= count - 12; seq++) add({ type: "message", role: seq % 7 === 0 ? "user" : "assistant", text: `历史记录 ${seq}\n检查事件游标与分页锚点。\n\n- 保持日志顺序\n- 确认增量更新` });
      add({ type: "message", role: "user", text: "检查项目并展示计划、工具输出与审批状态。" });
      add({ type: "reasoning", text: "先检查事件流的数据契约，然后验证历史分页、重连以及离线机器的缓存行为。" });
      add({ type: "plan", entries: [{ text: "检查项目契约", status: "completed" }, { text: "验证 SSE 和分页", status: "in_progress" }, { text: "运行浏览器测试", status: "pending" }] });
      for (let tool = 0; tool < 3; tool++) {
        add({ type: "tool_call", callId: `tool-${tool}`, name: "shell", input: { command: `node scripts/check-${tool}.js` } });
        add({ type: "tool_call_update", callId: `tool-${tool}`, status: tool === 2 ? "failed" : "completed", exitCode: tool === 2 ? 1 : 0, output: Array.from({ length: tool === 2 ? 8000 : 20 }, (_, line) => `${line + 1}: 检查 ${tool} · event cursor and stream output`).join("\n") });
      }
      add({ type: "approval_request", text: "请在原客户端确认下一步操作。控制操作仅在原客户端进行。" });
      add({ type: "other", label: "源诊断记录", raw: { source: "fake", demo: true, index } });
      add({ type: "message", role: "assistant", text: "检查完成。\n\n```ts\nconst cursor = 42;\n```\n\n查看 [接口说明](https://developer.mozilla.org/) 与 `Last-Event-ID`。\n\n<script>alert('escaped')</script>" });
      this.history.set(nativeId, events);
    }
  }

  async start(emit: (event: HubEvent) => void, upsert?: (meta: SessionMeta) => void): Promise<void> {
    this.emit = emit;
    this.upsert = upsert;
    if (this.timer) return;
    // Keep the discriminated union while supplying common fields below.
    const records = [
      { type: "status_changed", status: "running" },
      { type: "message", role: "user", text: "Show a scripted task." },
      { type: "message_delta", itemId: "answer", text: "Checking " },
      { type: "message_delta", itemId: "answer", text: "the project." },
      { type: "tool_call", callId: "cmd", name: "shell", input: { command: "node --version" } },
      { type: "tool_call_update", callId: "cmd", status: "running", outputDelta: "v24" },
      { type: "status_changed", status: "waiting_approval" },
      { type: "approval_request", callId: "cmd", text: "Demo approval requested" },
      { type: "status_changed", status: "running" },
      { type: "tool_call_update", callId: "cmd", status: "completed", output: "v24.15.0", exitCode: 0 },
      { type: "message", role: "assistant", itemId: "answer", text: "Checking the project. Done." },
      { type: "status_changed", status: "idle" },
    ] as const;
    let index = 0;
    this.timer = setInterval(() => {
      const record = records[index++];
      if (!record) {
        if (!this.rich) { clearInterval(this.timer); this.timer = undefined; return; }
        const event: HubEvent = { sessionId: this.meta.sessionId, seq: this.events.length + 1, ts: new Date().toISOString(), type: "message", role: "assistant", text: `持续监控 ${this.events.length + 1} · 收到新的活动记录。` };
        this.events.push(event);
        this.meta.updatedAt = event.ts;
        emit(event);
        return;
      }
      const event = { ...record, sessionId: this.meta.sessionId, seq: this.events.length + 1, ts: new Date().toISOString() } as HubEvent;
      this.events.push(event);
      this.meta.updatedAt = event.ts;
      if (event.type === "status_changed") this.meta.status = event.status;
      emit(event);
    }, this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> { clearInterval(this.timer); this.timer = undefined; await this.control.stop(); }
  async listSessions(): Promise<SessionMeta[]> { return structuredClone([this.meta, ...this.demos, ...this.control.sessions()]); }
  async readEvents(nativeSessionId: string, since = 0, limit = 100): Promise<Page<HubEvent>> {
    const key = this.control.sessions().find(meta => meta.nativeId === nativeSessionId)?.sessionId ?? nativeSessionId;
    const events = (nativeSessionId === this.meta.nativeId ? this.events : this.history.get(key) ?? []).filter(event => event.seq > since);
    const items = events.slice(0, limit);
    return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: events.length > limit };
  }
}

export class FakeControl implements SourceControl {
  private machine: string;
  private emit: (event: HubEvent) => void;
  private upsert: (meta: SessionMeta) => void;
  private delayMs: number;
  private kind: string;
  private metas = new Map<string, SessionMeta>();
  private turns = new Map<string, { resolve: (result: TurnResult) => void; text: string; timer?: ReturnType<typeof setTimeout> }>();
  private seqs = new Map<string, number>();

  constructor(machine: string, emit: (event: HubEvent) => void, upsert: (meta: SessionMeta) => void, delayMs = 25, kind = "fake") {
    this.kind = kind;
    this.machine = machine;
    this.emit = emit;
    this.upsert = upsert;
    this.delayMs = delayMs;
  }

  sessions(): SessionMeta[] { return [...this.metas.values()]; }
  controllable(nativeId: string): boolean { return this.metas.has(nativeId); }

  async start(request: ControlStartRequest): Promise<TurnHandle> {
    const nativeId = randomUUID();
    const ts = new Date().toISOString();
    this.metas.set(nativeId, {
      sessionId: `${this.machine}:${this.kind}:${nativeId}`, machine: this.machine, kind: this.kind, nativeId,
      cwd: request.cwd, title: request.prompt.slice(0, 100), status: "idle", startedAt: ts, updatedAt: ts,
      capabilities: { liveDelta: true, status: true, control: true }, empty: false,
    });
    return this.send(nativeId, request.prompt);
  }

  private meta(nativeId: string): SessionMeta {
    const meta = this.metas.get(nativeId);
    if (!meta) throw new ControlError("not_found", "Fake session not found");
    return meta;
  }

  private publish(nativeId: string, body: EventBody): void {
    const meta = this.meta(nativeId);
    const seq = (this.seqs.get(nativeId) ?? 0) + 1;
    this.seqs.set(nativeId, seq);
    meta.updatedAt = new Date().toISOString();
    this.upsert(structuredClone(meta));
    this.emit({ ...body, sessionId: meta.sessionId, seq, ts: meta.updatedAt });
  }

  async send(nativeId: string, text: string): Promise<TurnHandle> {
    const meta = this.meta(nativeId);
    if (this.turns.has(nativeId)) throw new ControlError("busy", "Fake session is busy");
    meta.status = "running";
    meta.lastPromptAt = new Date().toISOString();
    const done = new Promise<TurnResult>(resolve => { this.turns.set(nativeId, { resolve, text }); });
    this.publish(nativeId, { type: "message", role: "user", text });
    this.publish(nativeId, { type: "status_changed", status: "running" });
    if (text.includes("[approval]")) {
      const approval = { requestId: randomUUID(), text: "Allow fake tool execution?", options: ["accept", "decline", "cancel"] as ApprovalDecision[], at: new Date().toISOString() };
      meta.pendingApprovals = [approval];
      meta.status = "waiting_approval";
      this.publish(nativeId, { type: "approval_request", ...approval });
      this.publish(nativeId, { type: "status_changed", status: "waiting_approval" });
    } else this.schedule(nativeId);
    return { nativeId, done };
  }

  private schedule(nativeId: string): void {
    const turn = this.turns.get(nativeId)!;
    turn.timer = setTimeout(() => this.finish(nativeId, { outcome: "completed", finalText: `Fake response: ${turn.text}` }), this.delayMs);
  }

  private finish(nativeId: string, result: TurnResult): void {
    const turn = this.turns.get(nativeId);
    if (!turn) return;
    clearTimeout(turn.timer);
    this.turns.delete(nativeId);
    const meta = this.meta(nativeId);
    meta.pendingApprovals = [];
    meta.status = result.outcome === "failed" ? "error" : "idle";
    if (result.finalText) this.publish(nativeId, { type: "message", role: "assistant", text: result.finalText });
    this.publish(nativeId, { type: "status_changed", status: meta.status });
    turn.resolve(result);
  }

  async respond(nativeId: string, requestId: string, decision: ApprovalDecision): Promise<void> {
    const meta = this.meta(nativeId);
    const approval = meta.pendingApprovals?.find(value => value.requestId === requestId);
    if (!approval) throw new ControlError("not_found", "Fake approval not found");
    if (!approval.options.includes(decision)) throw new ControlError("invalid", "Unsupported approval decision");
    meta.pendingApprovals = [];
    this.publish(nativeId, { type: "approval_resolved", requestId, decision });
    if (decision === "accept") {
      meta.status = "running";
      this.publish(nativeId, { type: "status_changed", status: "running" });
      this.schedule(nativeId);
    } else this.finish(nativeId, { outcome: "interrupted" });
  }

  async interrupt(nativeId: string): Promise<void> {
    this.meta(nativeId);
    this.finish(nativeId, { outcome: "interrupted" });
  }

  async stop(): Promise<void> {
    for (const nativeId of this.turns.keys()) await this.interrupt(nativeId);
  }
}

export function createSource({ machine, options }: SourceContext): AgentSource {
  return new FakeSource(machine, typeof options.intervalMs === "number" ? options.intervalMs : 600, options.demo !== false);
}
