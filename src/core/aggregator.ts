import { defaultMachineColor, type HubEvent, type Job, type MachineColor, type MachineIcon, type MachineMeta, type Page, type SessionMeta } from "../model/index.ts";
import { HubStore, eventCursor, pageLimit } from "./store.ts";
import { PeerManager, PeerUnavailable } from "../lan/peers.ts";
import { hostname } from "node:os";
import type { JobRunner } from "./jobs.ts";
import type { DeviceInfo } from "./device.ts";
import { publicSession } from "../model/tasks.ts";

// HTTP and MCP use the same local/peer lookup and paging rules.
export class HubAggregator {
  readonly jobs?: JobRunner;
  private store: HubStore;
  private peers: PeerManager;
  private machine: string;
  private machineLabel?: string;
  private machineColor?: MachineColor;
  private machineIcon?: MachineIcon;
  private host: string;
  private device?: DeviceInfo;

  constructor(store: HubStore, peers: PeerManager, machine: string, machineLabel?: string, jobs?: JobRunner, machineColor?: MachineColor, machineIcon?: MachineIcon) {
    this.jobs = jobs;
    this.store = store;
    this.peers = peers;
    this.machine = machine;
    this.machineLabel = machineLabel;
    this.machineColor = machineColor;
    this.machineIcon = machineIcon;
    this.host = hostname();
  }

  async limits(localOnly = false) {
    if (!localOnly) await this.peers.refresh();
    return [...this.store.accountLimits(), ...(!localOnly ? this.peers.limits() : [])];
  }

  async sessions(params = new URLSearchParams(), localOnly = false): Promise<SessionMeta[]> {
    if (!localOnly) await this.peers.refresh();
    const all = new Map([...this.store.sessions.values(), ...(localOnly ? [] : this.peers.sessions())].map(meta => [meta.sessionId, meta]));
    return [...all.values()].filter(meta =>
      (!params.get("kind") || meta.kind === params.get("kind")) &&
      (!params.get("status") || meta.status === params.get("status")) &&
      (!params.get("machine") || meta.machine === params.get("machine"))).map(publicSession);
  }

  localMachine(): MachineMeta {
    return { name: this.machine, label: this.machineLabel, color: this.machineColor ?? defaultMachineColor(this.machine, true), icon: this.machineIcon ?? this.device?.device ?? "desktop", hostname: this.host, os: this.device?.os, device: this.device?.device, online: true, local: true, lastSuccessAt: new Date().toISOString() };
  }

  setDevice(device: DeviceInfo): void { this.device = device; }
  deviceInfo(): DeviceInfo | undefined { return this.device; }

  setMachineLabel(label: string | undefined): void { this.machineLabel = label; }
  setMachineAppearance(color: MachineColor | undefined, icon: MachineIcon | undefined): void { this.machineColor = color; this.machineIcon = icon; }

  assertLocalControl(id: string): void {
    if (!this.store.sessions.has(id) && this.peers.owns(id)) throw new PeerUnavailable("Peer session control is not implemented", 501);
  }

  isPeerSession(id: string): boolean { return !this.store.sessions.has(id) && this.peers.owns(id); }

  peerJobs(state?: string): Job[] { return this.peers.jobs(state); }

  ownsPeerJob(id: string): boolean { return this.peers.ownsJob(id); }

  forwardSession(id: string, path: string, method: string, body?: unknown): Promise<{ status: number; body?: unknown }> {
    return this.peers.forwardSession(id, path, method, body);
  }

  forwardJob(id: string, suffix: "" | "/cancel" | "/unqueue", method: string, body?: unknown): Promise<{ status: number; body?: unknown }> {
    return this.peers.forwardJob(id, suffix, method, body);
  }

  async machines(): Promise<MachineMeta[]> {
    await this.peers.refresh();
    return [this.localMachine(), ...this.peers.machines()];
  }

  private isLocal(id: string, localOnly: boolean): boolean {
    if (this.store.sessions.has(id)) return true;
    if (localOnly || !this.peers.owns(id)) throw new PeerUnavailable("Session not found", 404);
    return false;
  }

  async session(id: string, localOnly = false, signal?: AbortSignal): Promise<SessionMeta> {
    signal?.throwIfAborted();
    return publicSession(this.isLocal(id, localOnly) ? this.store.sessions.get(id)! : await this.peers.session(id, signal));
  }

  async taskOutput(id: string, taskId: string, since = 0, limit = 65536) {
    const meta = this.store.sessions.get(id);
    const source = meta && this.store.source(meta.kind);
    if (!meta || !source?.readTaskOutput) throw new PeerUnavailable("Task output unavailable", 404);
    return source.readTaskOutput(meta.nativeId, taskId, since, limit);
  }

  async events(id: string, params = new URLSearchParams(), localOnly = false): Promise<Page<HubEvent>> {
    const local = this.isLocal(id, localOnly);
    const since = eventCursor(Number(params.get("since") ?? 0));
    const limit = pageLimit(Number(params.get("limit") ?? 100));
    const tail = params.get("tail") === "1";
    const before = params.has("before") ? eventCursor(Number(params.get("before"))) : undefined;
    if (!local) return this.peers.events(id, since, limit, tail, before);
    const page = tail ? await this.store.readTail(id, limit) : before === undefined ? await this.store.readEvents(id, since, limit) : await this.store.readBefore(id, before, limit);
    return { ...page, items: page.items.map(event => this.store.publicEvent(event)) };
  }
}
