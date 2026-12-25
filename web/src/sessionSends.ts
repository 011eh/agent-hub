import { activeJob, inputItemToken, sameDirectory, type ComposerToken } from "./controlState.ts";
import type { Job } from "./model.ts";
import { clip, withoutFileMentions, type Block } from "./timeline.ts";
import { isCompactionJob } from "./compaction.ts";
import { clip as codexClip, MAX_TEXT } from "../../src/sources/codex/text.ts";
import { hasVisibleText, prefixedPrompt } from "../../src/model/session.ts";
import { lineSuffix, messageFile, type MessageFile } from "../../src/model/excerpts.ts";

export interface PendingSend {
  id: string;
  baseSeq: number;
  queued: boolean;
  immediate?: boolean;
  delivered?: boolean;
  restored?: boolean;
  echoUntil?: number;
  baseMessageKeys?: string[];
  job: Job;
  tokens: ComposerToken[];
  jobId?: string;
}

export function matchSendJob(send: PendingSend, jobs: Job[]): Job | undefined {
  return jobs.find(job => job.id === (send.jobId ?? send.job.id) || job.clientRequestId === send.id);
}

export function immediateInput(job: Job, send?: PendingSend): boolean {
  return send?.immediate === true || job.forwardedInput?.priority === "now";
}

export function nativeQueuedInput(job: Job): boolean {
  return (job.kind === "codex" || job.kind === "claude") && job.state === "running" &&
    job.forwardedInput?.priority === "later" && Boolean(job.forwardedInput.uuid) && !job.forwardedInput.consumed && !job.forwardedInput.uncertain;
}

export function pendingNativeCodexInput(job: Job): boolean {
  return job.kind === "codex" && job.state === "running" && !job.forwardedInput?.consumed &&
    (job.forwardedInput?.nativeQueue === true || Boolean(job.nativeAdmission));
}

export function awaitingNativeInputConfirmation(job: Job): boolean {
  return pendingNativeCodexInput(job) && (job.forwardedInput?.uncertain === true || Boolean(job.nativeAdmission));
}

function pendingInputAdmission(job: Job): boolean {
  return job.state === "running" && (job.kind === "codex" || job.kind === "claude") && !job.action && !job.retry &&
    !job.forwardedInput?.uuid && !job.forwardedInput?.consumed && !job.forwardedInput?.uncertain && job.forwardedInput?.priority !== "now" &&
    (Boolean(job.nativeAdmission?.clientId) || job.kind === "claude" && Boolean(job.mergedInto));
}

export function canPromoteInput(job: Job, delivered: Set<string>): boolean {
  // Codex transcript item IDs differ from queue IDs, so a text match alone cannot confirm consumption.
  return pendingInputAdmission(job) || nativeQueuedInput(job) &&
    (!delivered.has(job.id) || job.kind === "codex" && job.forwardedInput?.nativeQueue === true);
}

export function canRecallInput(job: Job): boolean {
  if (pendingInputAdmission(job)) return false;
  if (!job.forwardedInput) return job.state === "queued";
  return Boolean(job.forwardedInput.uuid) && !job.forwardedInput.consumed &&
    (job.kind === "claude" || job.kind === "codex" && job.forwardedInput.nativeQueue === true && nativeQueuedInput(job));
}

type Input = { job: Job; send?: PendingSend };
type UserMessage = Extract<Block, { k: "msg" }>;

// A refresh loses the local send, but the hub still owns the queued or admitted input.
// Never POST it again. Rebuild its display state from the session's job snapshot.
export function restoreSessionSends(sends: PendingSend[], jobs: Job[], pendingIds: ReadonlySet<string>): PendingSend[] {
  const known = new Set(sends.map(send => send.jobId ?? send.job.id));
  const requests = new Set(sends.map(send => send.id));
  const restored: PendingSend[] = [];
  for (const job of jobs) {
    if (job.reportForJobId || job.action || job.cwd || known.has(job.id) || job.clientRequestId && requests.has(job.clientRequestId)) continue;
    if (!activeJob(job) && !(job.state === "completed" && pendingIds.has(job.id))) continue;
    if (job.state !== "queued" && !job.forwardedInput && !job.nativeAdmission && !job.mergedInto && !job.clientRequestId && !pendingIds.has(job.id)) continue;
    restored.push({ id: job.clientRequestId ?? job.id, jobId: job.id, job, restored: true, baseSeq: 0, queued: true,
      tokens: job.items?.map((item, index) => inputItemToken(item, `${job.id}-${index}`)) ?? [] });
  }
  return restored.length ? [...sends, ...restored] : sends;
}

export interface MessageAttachmentContext {
  sessionId?: string;
  cwd?: string;
  jobId?: string;
  clientRequestId?: string;
  machine?: string;
}

const imageFile = /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i;

function fileImageSrc(path: string, context: MessageAttachmentContext): string | undefined {
  if (context.machine && !context.sessionId) return undefined;
  const params = new URLSearchParams({ path });
  if (context.sessionId) params.set("sessionId", context.sessionId);
  else if (context.cwd) params.set("cwd", context.cwd);
  if (context.jobId) params.set("jobId", context.jobId);
  if (context.clientRequestId) params.set("clientRequestId", context.clientRequestId);
  return params.size > 1 ? `/api/files/image?${params}` : undefined;
}

// `file` 是预览所代表的文件引用的路径。
export function composerImages(tokens: ComposerToken[], context: MessageAttachmentContext = {}): { src: string; alt?: string; file?: string }[] {
  return tokens.flatMap(token => {
    const item = token.item;
    if (item?.type !== "image" && (item?.type !== "file" || item.excerpt || !imageFile.test(item.path))) return [];
    const src = token.src ?? (item.type === "image" ? inputItemToken(item, token.id).src : undefined) ?? fileImageSrc(item.path, context);
    return src ? [{ src, ...(item.type === "file" ? { alt: item.name, file: item.path } : {}) }] : [];
  });
}

export function tokenFiles(tokens: ComposerToken[]): MessageFile[] {
  return tokens.flatMap(token => token.item?.type === "file" ? [messageFile(token.item)] : []);
}

export function messageAttachments({ text, files = [], images = [], tokens = [], ...context }: MessageAttachmentContext & {
  text: string;
  files?: MessageFile[];
  images?: { src: string; alt?: string; file?: string }[];
  tokens?: ComposerToken[];
}) {
  const attachments = [...files];
  const sameFile = (a: string, b: string) => {
    const absolute = (path: string) => /^(?:[a-z]:[\\/]|[\\/])/i.test(path) || !context.cwd ? path : `${context.cwd}/${path}`;
    return sameDirectory(absolute(a), absolute(b));
  };
  const addFile = (file: MessageFile) => {
    if (!attachments.some(existing => lineSuffix(existing.lines) === lineSuffix(file.lines) && sameFile(existing.path, file.path))) attachments.push(file);
  };
  tokenFiles(tokens).forEach(addFile);
  // A standalone mention can include unquoted spaces, as in native Claude input.
  for (const line of text.split("\n")) {
    const mention = /^\s*@(.+?)\s*$/.exec(line)?.[1];
    if (!mention) continue;
    const path = mention.replace(/^(?:"(.*)"|'(.*)')$/, (_, double: string | undefined, single: string | undefined) => double ?? single ?? "");
    if (imageFile.test(path)) addFile({ name: path.split(/[\\/]/).at(-1) || path, path });
  }
  // A whitespace boundary avoids interpreting email addresses as local files.
  for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s<>"'`]+))/g)) {
    const path = match[1] ?? match[2] ?? match[3]!.replace(/[),.;!?\]}]+$/, "");
    if (imageFile.test(path)) addFile({ name: path.split(/[\\/]/).at(-1) || path, path });
  }
  const previews = images.length ? [...images] : composerImages(tokens, context);
  for (const file of attachments) {
    if (file.lines || !imageFile.test(file.path)) continue;
    const src = fileImageSrc(file.path, context);
    const included = previews.findIndex(image => {
      if (image.src === src || sameFile(image.src, file.path) || image.file && sameFile(image.file, file.path)) return true;
      if (!image.src.startsWith("/api/files/image?")) return false;
      const path = new URLSearchParams(image.src.split("?")[1]).get("path");
      return path !== null && sameFile(path, file.path);
    });
    if (included >= 0) previews[included] = { ...previews[included]!, file: file.path };
    else if (src) previews.push({ src, alt: file.name, file: file.path });
  }
  return { files: attachments, images: previews };
}

function inputItems({ job, send }: Input) {
  return job.items ?? send?.tokens.flatMap(token => token.item ? [token.item] : []) ?? [];
}

function inputFiles(input: Input, includeSkills = false) {
  const items = inputItems(input);
  return items.flatMap(item => item.type === "file" ? [messageFile(item)]
    : includeSkills && item.type === "skill" ? [{ name: item.name, path: item.path }] : []);
}

/** 拆出消息开头的 `/名称`，页面把它们显示为标签；`/home/x` 这类路径不算。 */
export function leadingInvocations(text: string) {
  const names: string[] = [];
  let rest = text;
  for (let match; (match = /^\/([^\s/]+)(?=\s|$)\s*/.exec(rest)); rest = rest.slice(match[0].length)) names.push(match[1]!);
  return { names, rest };
}

/** 本地回显的 Claude 消息与转录一样带 `/名称` 前缀，两个阶段显示一致。 */
export function echoContent(input: Input) {
  const prompt = clip(input.job.prompt).trim();
  if (input.job.kind !== "claude") return { text: prompt, files: inputFiles(input, true) };
  return { text: prefixedPrompt(prompt, inputItems(input).filter(item => item.type !== "file"), true), files: inputFiles(input) };
}

// 转录会记录键入的提示词不携带的命令和技能前缀。
// 文件提及被排除在外：matchesInputText 会单独比较文件。
function sentText(members: Input[]) {
  return prefixedPrompt(members.map(({ job }) => job.prompt).join("\n\n"),
    members.flatMap(inputItems).filter(item => item.type !== "file"), members[0]!.job.kind === "claude").trim();
}

// Claude 会分别存储斜杠命令的名称和参数，因此键入在它们之间的空白
// （通常是换行）在从转录返回时会变成单个空格。
const commandText = (text: string) => text.trim().replace(/^(\/[^\s/]+)\s+/, "$1 ");

function sameFiles(left: MessageFile[], right: MessageFile[]) {
  return left.length === right.length && left.every((file, i) =>
    lineSuffix(file.lines) === lineSuffix(right[i]!.lines) && sameDirectory(file.path, right[i]!.path));
}

function matchesInputText(block: UserMessage, prompt: string, files: NonNullable<UserMessage["files"]>) {
  const whole = files.filter(file => !file.lines);
  if (block.files?.length) {
    // Excerpts are always parsed back from the transcript, which may lack the whole files.
    const native = block.files.filter(file => !file.lines);
    if (!sameFiles(block.files.filter(file => file.lines), files.filter(file => file.lines)) || native.length && !sameFiles(native, whole)) return false;
  }
  const expected = commandText(prompt);
  if (commandText(block.text) === expected) return true;
  if (!whole.length) return false;
  const stripped = withoutFileMentions(block.text, whole);
  if (commandText(stripped) !== expected) return false;
  // Older Claude transcripts can carry file paths only in trailing @mentions.
  const mentions = block.text.slice(stripped.length).split("\n").map(line => line.trim()).filter(Boolean);
  return mentions.length === whole.length && mentions.every((line, i) => {
    const path = line.slice(1);
    return !/^(?:[a-z]:[\\/]|[\\/])/i.test(path) || sameDirectory(path, whole[i]!.path);
  });
}

export function pendingUserMessages(sends: PendingSend[], jobs: Job[], blocks: Block[]) {
  const echoes: Block[] = [];
  const rowKeys = new Map<string, string>();
  const rowImages = new Map<string, { src: string }[]>();
  const rowFiles = new Map<string, NonNullable<UserMessage["files"]>>();
  const delivered = new Set<string>();
  const queued: { key: string; job: Job; optimistic: boolean }[] = [];
  const delivery = { echoes, rowKeys, rowImages, rowFiles, delivered, queued };
  if (!sends.length && !jobs.some(activeJob)) return delivery;
  const inputs = new Map<string, Input>(jobs.filter(job => !job.reportForJobId).map(job => [job.id, { job }]));
  for (const send of sends) {
    const job = matchSendJob(send, jobs) ?? send.job;
    inputs.set(job.id, { job, send });
  }

  const batches = new Map<string, Input[]>();
  const ordered = [...inputs.values()].sort((a, b) =>
    (a.job.queueOrder !== undefined && b.job.queueOrder !== undefined ? a.job.queueOrder - b.job.queueOrder : 0)
    || a.job.createdAt.localeCompare(b.job.createdAt));
  for (const input of ordered) {
    const { job } = input;
    if (isCompactionJob(job)) continue;
    const native = job.forwardedInput;
    const key = native ? `input:${native.uuid ?? native.batchId ?? job.id}` : `turn:${job.mergedInto ?? job.id}`;
    const members = batches.get(key);
    if (members) members.push(input);
    else batches.set(key, [input]);
  }
  // Earlier inputs reserve their transcript messages before an identical later send can claim them.
  const relevant = [...batches.values()].filter(members => members.some(({ job, send }) => send ||
    job.forwardedInput && job.state === "running" || job.state === "completed" || Boolean(job.startedAt)) &&
    members.every(({ job, send }) => !awaitingNativeInputConfirmation(job) || immediateInput(job, send)));
  const messages = blocks.filter((block): block is UserMessage => block.k === "msg" && block.role === "user" && !block.injected);
  const canRender = (message: UserMessage, members: Input[]) => hasVisibleText(message.text) ||
    Boolean(message.images?.length || message.files?.length || message.questions?.length) ||
    members.some(member => composerImages(member.send?.tokens ?? [], { ...member.job,
      jobId: member.send?.jobId ?? (member.send ? undefined : member.job.id), clientRequestId: member.job.clientRequestId ?? member.send?.id }).length > 0);
  const claimed = new Set<string>();
  function record(members: Input[], message: UserMessage, shared = false) {
    if (!shared) claimed.add(message.key);
    for (const { job } of members) delivered.add(job.id);
    const send = members.find(member => member.send)?.send;
    if (send && !rowKeys.has(message.key)) rowKeys.set(message.key, `send:${send.id}`);
    const images = members.flatMap(member => composerImages(member.send?.tokens ?? [], { ...member.job,
      jobId: member.send?.jobId ?? (member.send ? undefined : member.job.id), clientRequestId: member.job.clientRequestId ?? member.send?.id }));
    if (images.length) rowImages.set(message.key, [...rowImages.get(message.key) ?? [], ...images]);
    // Claude 的转录正文已带 /skill 前缀（显示时渲染为标签），不再另补；Codex 正文不带。
    const files = members.flatMap(member => inputFiles(member, member.job.kind !== "claude"));
    if (files.length) rowFiles.set(message.key, [...rowFiles.get(message.key) ?? [], ...files]);
  }
  // Claude transcript item IDs have the native input UUID followed by a content-block suffix.
  // Reserve those matches before matching generic or older messages with the same text.
  for (const members of relevant) {
    const uuid = members[0]!.job.forwardedInput?.uuid;
    if (!uuid) continue;
    const key = `m:${uuid}`;
    const entry = messages.filter(block => (block.key === key || block.key.startsWith(key + ":")) && !claimed.has(block.key) && canRender(block, members));
    // Claude merges queued prompts into one transcript entry named after one of them. Claim the block that
    // carries this input's own text, so the other merged inputs can still find theirs.
    const prompt = clip(sentText(members));
    const files = members.flatMap(input => inputFiles(input));
    const message = entry.find(block => matchesInputText(block, prompt, files)) ?? entry[0];
    if (message) { record(members, message); continue; }
    // 合并条目会列出它的其他输入。它们的文本可能属于同一个块，而该块会由其自身的输入认领。
    const merged = messages.filter(block => block.mergedInputs?.includes(uuid));
    const own = merged.find(block => !claimed.has(block.key) && matchesInputText(block, prompt, files));
    if (own) record(members, own);
    else if (merged.length) record(members, merged[0]!, true);
  }
  // The entry a merged flush writes is named after one queued input's UUID; its other blocks belong to sibling inputs.
  const queuedUuids = new Set(ordered.flatMap(({ job }) => job.forwardedInput?.uuid ? [job.forwardedInput.uuid] : []));
  const mergedFlush = (key: string) => {
    const uuid = /^m:([^:]+):/.exec(key)?.[1];
    return uuid !== undefined && queuedUuids.has(uuid);
  };
  function matchText(members: Input[], prompt: string) {
    const files = members.flatMap(input => inputFiles(input));
    const message = messages.find(block => !claimed.has(block.key) && canRender(block, members) && matchesInputText(block, prompt, files) &&
      members.every(({ job, send }) => {
        // Text arriving from the current turn cannot consume a follow-up still in the hub queue.
        if ((job.nativeAdmission || job.state === "queued" && send?.queued) && !immediateInput(job, send)) return false;
        if (job.kind === "claude" && job.forwardedInput?.uuid && /^m:[^:]+:(?:\d+|attachments)(?::|$)/.test(block.key) &&
          !send?.baseMessageKeys && !job.forwardedInput.consumed && job.state !== "completed" && !mergedFlush(block.key)) return false;
        if (job.state === "cancelled" && (!job.startedAt || job.forwardedInput)) return false;
        if (send && !send.restored) {
          if (send.baseMessageKeys?.includes(block.key)) return false;
          if (block.seq > send.baseSeq) return true;
          // A peer replay can replace sequence numbers while retaining native message IDs.
          return Boolean(send.baseMessageKeys) && Date.parse(block.ts) >= Date.parse(send.job.createdAt);
        }
        const at = Date.parse(block.ts);
        return at >= Date.parse(job.createdAt);
      }));
    if (message) record(members, message);
    return Boolean(message);
  }
  // Older job frames can share a turn leader even when the agent echoed each input separately.
  const candidates = relevant.flatMap(members => members.length === 1 ? [members] : [members, ...members.map(member => [member])]);
  const truncated: { members: Input[]; prompt: string }[] = [];
  for (const members of candidates) {
    if (members.some(({ job }) => delivered.has(job.id))) continue;
    const prompt = sentText(members);
    if (!matchText(members, clip(prompt)) && members[0]!.job.kind === "codex" && prompt.length > MAX_TEXT) {
      truncated.push({ members, prompt: codexClip(prompt) });
    }
  }
  // A clipped prefix can also be the exact text of a different send.
  for (const { members, prompt } of truncated) {
    if (!members.some(({ job }) => delivered.has(job.id))) matchText(members, prompt);
  }
  for (const { job, send } of ordered) {
    if (send?.delivered) delivered.add(job.id);
  }

  for (const { job, send } of ordered) {
    if (delivered.has(job.id) || send?.jobId && !matchSendJob(send, jobs)) continue;
    const waiting = job.state === "queued" && !job.mergedInto ||
      job.state === "running" && (job.nativeAdmission || job.forwardedInput && !job.forwardedInput.consumed);
    if (waiting && !immediateInput(job, send) && (!send || send.queued || isCompactionJob(job) || awaitingNativeInputConfirmation(job))) {
      queued.push({ key: send?.id ?? job.id, job, optimistic: !!send && !send.jobId && !matchSendJob(send, jobs) });
      continue;
    }
    const settling = job.state === "completed" && (send?.queued || activeJob(send?.job ?? job) || (send?.echoUntil ?? 0) > Date.now());
    if (!send || isCompactionJob(job) || !activeJob(job) && !settling) continue;
    echoes.push({
      k: "msg", role: "user", streaming: false, key: `send:${send.id}`, seq: send.baseSeq, ts: job.startedAt ?? send.job.createdAt,
      ...echoContent({ job, send }),
      images: composerImages(send.tokens, { ...job, jobId: send.jobId, clientRequestId: job.clientRequestId ?? send.id }),
    });
  }
  return delivery;
}
