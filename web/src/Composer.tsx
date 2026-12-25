import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import type { ClaudeProfile, ComposerConfiguration, ComposerJobRequest, ComposerSettings, InputItem, Job, JobKind, SessionMeta } from "./model";
import { cancelJob, catalog, ControlRequestError, controlApi, createJob, retryJob, unqueueJob, useCatalog, useSessionFailures } from "./data";
import { sameFailure, type Failure } from "../../src/model/failures.ts";
import { useComposerConfiguration, useComposerModels } from "./composerCatalog";
import { composerModel, conversationApiPath, defaultSettings, directoryName, draftKey, effectiveComposerSettings, inputItemToken, loadDraft, newConversationHash, permissionPreset, permissionPresets, presetSettings, rememberSettings, rememberTerminalConsent, requestSettings, rulesPolicy, sameDirectory, sendsPrompt, storeDraftLater, terminalBusyReason, terminalNeedsConfirmation } from "./controlState";
import type { ComposerToken, Draft } from "./controlState";
import { agentDisplayNames, attachmentText as a, composerText as c, controlText as t } from "./strings";
import { KindIcon } from "./brandIcons";
import { Icon, Spinner } from "./icons";
import { absolutePath, hubActionText, slashTrigger, type HubActionName, type SlashTrigger, type Suggestion } from "./composerSuggestions";
import { SlashMenu, type SlashMenuHandle } from "./SlashMenu";
import { uploadFile } from "./composerUploads";
import { useComposerPopover } from "./ComposerPopover";
import type { MachineMeta } from "./model";
import { MachineBadge } from "./MachineBadge";
import { ComposerActionStatus } from "./ComposerActionStatus";
import { DirectoryDialog } from "./DirectoryDialog";
import { AttachmentImage, ImageViewer, messageAttachments } from "./MessageAttachments";
import { newClientId } from "./utils";
import { useFileContextReceiver } from "./fileContext";
import { lineSuffix, messageFile, type FileItem } from "../../src/model/excerpts.ts";
import { maxExcerptChars } from "../../src/model/index.ts";
import { ClaudeCacheNotice } from "./ClaudeCacheNotice";

function message(error: unknown) {
  if (error instanceof ControlRequestError && error.code === "input_consumed") return t.inputConsumed;
  if (error instanceof ControlRequestError && error.code === "input_not_cancellable") return t.inputNotCancellable;
  return error instanceof Error ? error.message : t.requestFailed;
}

export function JobRetryNotice({ id, retry, writable, showStop = false }: { id: string; retry: NonNullable<Job["retry"]>; writable: boolean; showStop?: boolean }) {
  const [now, setNow] = useState(Date.now);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const act = async (action: typeof retryJob) => {
    if (request.current) return;
    request.current = true;
    setPending(true);
    setError("");
    try { await action(id); }
    catch (failure) { setError(message(failure)); }
    finally { request.current = false; setPending(false); }
  };
  const remaining = Math.max(0, Math.ceil((Date.parse(retry.nextRetryAt) - now) / 1000));
  return <div className="composer-retry">
    <div className="composer-retry-controls">
      <span role="status">{t.retryingJob} ({retry.attempt}/{retry.maxAttempts})</span>
      <span className="muted">{remaining}s</span>
      {writable ? <button type="button" className="text-button" disabled={pending} onClick={() => void act(retryJob)}>{t.retryNow}</button> : null}
      {writable && showStop ? <button type="button" className="text-button" disabled={pending} onClick={() => void act(cancelJob)}>{t.interrupt}</button> : null}
    </div>
    <div className="composer-retry-error" title={retry.lastError}>{retry.lastError}</div>
    {error ? <div className="inline-error" role="status">{error}</div> : null}
  </div>;
}

function ComposerMenu({ label, children, close, anchor, chip }: { label: string; children: ReactNode; close: (restore?: boolean) => void; anchor: RefObject<HTMLFormElement | null>; chip: RefObject<HTMLButtonElement | null> }) {
  const menu = useRef<HTMLDivElement>(null);
  const style = useComposerPopover(chip);
  useEffect(() => {
    if (style.visibility !== "visible") return;
    const selected = menu.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    (selected ?? menu.current?.querySelector<HTMLElement>('button, input'))?.focus();
  }, [style.visibility]);
  useEffect(() => {
    // Close on a press outside the menu; the chips toggle the menu themselves.
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[aria-haspopup="menu"]') && anchor.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [anchor, close]);
  return createPortal(<div ref={menu} style={style} className="composer-menu" role="menu" aria-label={label} onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === "Tab") { close(false); return; }
    if ((event.target as HTMLElement).tagName === "INPUT") return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    const items = [...menu.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (index + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    items[next]?.focus();
  }}>{children}</div>, document.body);
}

function RadioItem({ checked, children, description, icon, onClick }: { checked: boolean; children: ReactNode; description?: string; icon?: ReactNode; onClick: () => void }) {
  return <button type="button" role="menuitemradio" aria-checked={checked} className={icon ? "menu-item-with-icon" : undefined} onClick={onClick}>
    <span className="menu-check">{checked ? <Icon name="check" /> : null}</span>
    {icon ? <span className="menu-item-icon" aria-hidden="true">{icon}</span> : null}
    <span className="menu-item-copy"><span>{children}</span>{description ? <small>{description}</small> : null}</span>
  </button>;
}

export function TerminalConfirm({ fork, onCancel, onConfirm }: { fork: boolean; onCancel: () => void; onConfirm: (remember: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [remember, setRemember] = useState(false);
  const title = useId();
  const body = useId();
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.showModal();
    cancel.current?.focus();
    return () => { dialog.current?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  return <dialog ref={dialog} className="terminal-confirm" aria-labelledby={title} aria-describedby={body}
    onCancel={event => { event.preventDefault(); onCancel(); }} onKeyDown={event => event.stopPropagation()}>
    <h2 id={title}>{fork ? c.terminalForkTitle : c.terminalOpen}</h2><p id={body}>{fork ? c.terminalForkBody : c.terminalBody}</p>
    <label className="terminal-remember"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />{c.terminalRemember}</label>
    <div className="terminal-confirm-actions"><button ref={cancel} type="button" className="text-button" onClick={onCancel}>{t.cancel}</button>
      <button type="button" className="composer-primary" onClick={() => onConfirm(remember)}>{fork ? c.terminalForkSend : c.terminalSend}</button></div>
  </dialog>;
}

export interface ComposerProps {
  variant?: "default" | "embedded";
  session?: SessionMeta;
  kind: JobKind;
  profile?: ClaudeProfile;
  cwd: string;
  directories?: string[];
  allowed: boolean;
  disabledReason?: string;
  jobError?: string;
  resendJob?: Job;
  onDismissJobError?: () => void;
  operationError?: { message: string; onRetry?: () => void; retryLabel?: string; retryDisabled?: boolean; onDismiss: () => void };
  editable?: boolean;
  running?: boolean;
  canInterrupt?: boolean;
  interruptDisabled?: boolean;
  onInterrupt?: () => void;
  onSendQueued?: () => void;
  canSendQueued?: boolean;
  onLocation?: (cwd: string, kind: JobKind, profile?: ClaudeProfile) => void;
  onStarting?: (prompt: string, tokens: ComposerToken[], requestId: string, immediate: boolean) => void;
  onSettled?: (requestId: string, job?: Job, sendQueued?: boolean) => void;
  onCreated?: (job: Job) => void;
  onFailed?: () => void;
  onShortcut?: (key: string) => boolean;
  queuedJobId?: string;
  autoFocus?: boolean;
  machine?: MachineMeta;
  target?: string;
}

export const ComposerVariant = createContext<ComposerProps["variant"]>("default");

export function Composer({ variant: variantProp, session, kind, profile, cwd, directories = [], allowed, disabledReason, jobError, resendJob, onDismissJobError, operationError, editable = allowed, running = false,
  canInterrupt, interruptDisabled, onInterrupt, onSendQueued, canSendQueued = Boolean(onSendQueued), onLocation, onStarting, onSettled, onCreated, onFailed, onShortcut, queuedJobId, autoFocus, machine, target }: ComposerProps) {
  const inheritedVariant = useContext(ComposerVariant);
  const variant = variantProp ?? inheritedVariant;
  const key = draftKey(session?.sessionId, cwd, target);
  const [draft, setDraft] = useState(() => loadDraft(key));
  const [imagePreview, setImagePreview] = useState<string>();
  const previewImages = draft.tokens?.filter(token => token.src) ?? [];
  const draftRef = useRef(draft);
  const drafts = useRef(new Map<string, Draft>([[key, draft]]));
  const currentKey = useRef(key);
  const [overrides, setOverrides] = useState<ComposerSettings>({});
  const settings = { ...(session ? session.controlSettings : { ...defaultSettings(kind), ...(profile ? { profile } : {}) }), ...overrides };
  const deepseek = kind === "claude" && (session ? session.controlSettings?.profile === "deepseek" : profile === "deepseek");
  const [menu, setMenu] = useState<"permission" | "model" | "effort" | "agent">();
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const modelCatalog = useComposerModels(kind, allowed && kind !== "agy", target);
  const models = Array.isArray(modelCatalog) ? modelCatalog : [];
  const { configuration, defaults } = useComposerConfiguration(kind, cwd, session?.sessionId, allowed && kind !== "agy", target);
  const lastConfiguration = useRef<Partial<Record<JobKind, ComposerConfiguration>>>({});
  const [error, setErrorState] = useState("");
  const errorFailure = useRef<Failure | undefined>(undefined);
  const setError = (message: string, at = new Date().toISOString(), detail = message) => {
    errorFailure.current = { message: detail, at };
    setErrorState(message);
  };
  const failures = useSessionFailures(session);
  const [sendingKeys, setSendingKeys] = useState(new Set<string>());
  const sending = sendingKeys.has(key);
  const [confirm, setConfirm] = useState(false);
  const [serverTerminalOpen, setServerTerminalOpen] = useState(false);
  const inFlight = useRef(new Set<string>());
  const shortcutAfterAck = useRef(new Map<string, "queue" | "draft">());
  const mounted = useRef(true);
  const composing = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const permissionChip = useRef<HTMLButtonElement>(null);
  const modelChip = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const slashMenu = useRef<SlashMenuHandle>(null);
  const [slash, setSlash] = useState<SlashTrigger>();
  const [notice, setNotice] = useState<{ key: string; text: string }>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [activeOption, setActiveOption] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const [actionJob, setActionJob] = useState<{ id: string; name: HubActionName }>();
  const catalogState = useCatalog();
  const actionState = catalogState.jobs.find(job => job.id === actionJob?.id);
  useEffect(() => {
    if (!actionJob || !actionState || actionState.state === "queued" || actionState.state === "running") return;
    setActionJob(undefined);
    if (actionState.state === "completed" && actionJob.name === "fork" && actionState.sessionId && actionState.sessionId !== session?.sessionId)
      location.hash = `#/s/${encodeURIComponent(actionState.sessionId)}`;
    if (actionJob.name !== "compact" && (actionState.state === "failed" || actionState.state === "cancelled"))
      setError(actionState.error || (actionState.state === "cancelled" ? t.cancelled : t.requestFailed), actionState.endedAt ?? actionState.createdAt);
  }, [actionJob, actionState, session?.sessionId]);
  const dragDepth = useRef(0);
  const uploads = useRef(new Map<string, { key: string; controller: AbortController; promise: Promise<void> }>());
  const checks = useRef(new Set<{ key: string; promise: Promise<void> }>());
  const localFiles = useRef(new Map<string, File>());
  const previews = useRef(new Map<string, string>());
  const listId = useId();
  const hintId = useId();
  const effective = effectiveComposerSettings(settings, configuration, session);
  // Pending labels may use cached defaults or the previous session's configuration.
  const displayConfiguration = configuration ?? (session && lastConfiguration.current[kind]) ?? defaults;
  const displayed = effectiveComposerSettings(settings, displayConfiguration, session);
  const preset = permissionPreset(kind, displayed);
  const permissionKnown = kind === "codex" ? Boolean(displayed.sandbox && displayed.approvalPolicy) : Boolean(displayed.permissionMode);
  const showControls = allowed;
  const terminalBusy = session?.terminal?.state === "open" && session.terminal.busy;
  const blockedReason = terminalBusy ? terminalBusyReason(session) : undefined;
  const writable = editable && !terminalBusy;
  const approvalCommand = Boolean(session && hubActionText(draft.text, kind) && disabledReason === t.approvalFirst);
  const sendDisabled = !allowed || Boolean(disabledReason && !approvalCommand) || terminalBusy || (!draft.text.trim() && !draft.tokens?.length) || sending || (!session && !cwd);
  const availability = useRef({ allowed, disabledReason, terminalBusy });
  availability.current = { allowed, disabledReason, terminalBusy };

  useLayoutEffect(() => {
    if (currentKey.current === key) return;
    currentKey.current = key;
    shortcutAfterAck.current.clear();
    const next = drafts.current.get(key) ?? loadDraft(key);
    drafts.current.set(key, next);
    draftRef.current = next; setDraft(next); setError(""); setSlash(undefined); setMenu(undefined);
    setActionJob(undefined); setConfirm(false); setServerTerminalOpen(false); setDragging(false); setImagePreview(undefined);
    dragDepth.current = 0; composing.current = false;
  }, [key]);
  useLayoutEffect(() => { setOverrides({}); setCustom(false); }, [kind, profile, session?.sessionId]);
  useLayoutEffect(() => { if (configuration) lastConfiguration.current[kind] = configuration; }, [kind, configuration]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const upload of uploads.current.values()) upload.controller.abort();
      for (const preview of previews.current.values()) URL.revokeObjectURL(preview);
    };
  }, []);
  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input) return;
    // Measure an off-flow copy. Collapsing the real input clamps the timeline's
    // scrollTop even when its final size is unchanged, bypassing ResizeObserver.
    const mirror = input.cloneNode() as HTMLTextAreaElement;
    mirror.removeAttribute("id");
    mirror.removeAttribute("name");
    mirror.removeAttribute("aria-controls");
    mirror.setAttribute("aria-hidden", "true");
    mirror.tabIndex = -1;
    const style = getComputedStyle(input);
    for (const property of ["box-sizing", "font", "letter-spacing", "text-indent", "text-transform", "padding", "border", "word-break", "overflow-wrap", "white-space", "tab-size", "scrollbar-width"])
      mirror.style.setProperty(property, style.getPropertyValue(property));
    Object.assign(mirror.style, { position: "fixed", left: "0", top: "0", height: "0", minHeight: "0", maxHeight: "none", margin: "0", visibility: "hidden", pointerEvents: "none", overflow: "hidden" });
    document.body.append(mirror);
    const grow = () => {
      mirror.style.width = `${input.getBoundingClientRect().width}px`;
      mirror.value = input.value;
      const currentStyle = getComputedStyle(input);
      const border = parseFloat(currentStyle.borderTopWidth) + parseFloat(currentStyle.borderBottomWidth);
      input.style.height = `${Math.min(mirror.scrollHeight + border, parseFloat(currentStyle.maxHeight))}px`;
    };
    grow();
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => { if (width !== input.clientWidth) { width = input.clientWidth; grow(); } });
    observer.observe(input);
    return () => { observer.disconnect(); mirror.remove(); };
  }, [draft.text, key]);
  useEffect(() => { if (autoFocus) textarea.current?.focus(); }, [autoFocus, key]);
  useEffect(() => {
    if (!menu && !slash) return;
    const outside = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node) || (event.target as Element).closest(".composer-menu, .slash-menu")) return;
      setMenu(undefined); setSlash(undefined);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu, slash]);
  useEffect(() => { if (!allowed) { setMenu(undefined); setSlash(undefined); setConfirm(false); } }, [allowed]);
  useEffect(() => {
    if (session?.terminal?.state === "closed") { setServerTerminalOpen(false); setConfirm(false); }
  }, [session?.terminal?.state]);
  useEffect(() => { if (terminalBusy) setConfirm(false); }, [terminalBusy]);
  // Pressing anywhere outside the suggestion list and the input dismisses the list, so the text behind it stays editable.
  useEffect(() => {
    if (!slash) return;
    const dismiss = (event: PointerEvent) => {
      const element = event.target as Element | null;
      if (element?.closest(".slash-menu") || element === textarea.current) return;
      setSlash(undefined);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [slash]);
  const changeDraft = (change: (value: Draft) => Draft, targetKey = currentKey.current) => {
    const value = !mounted.current ? loadDraft(targetKey) : targetKey === currentKey.current ? draftRef.current : drafts.current.get(targetKey) ?? loadDraft(targetKey);
    const next = change(value);
    drafts.current.set(targetKey, next); storeDraftLater(targetKey, next);
    if (currentKey.current === targetKey) { draftRef.current = next; if (mounted.current) setDraft(next); }
  };
  const updateDraft = (value: string) => changeDraft(draft => ({ ...draft, text: value }));
  const markSending = (key: string, active: boolean) => {
    if (active) inFlight.current.add(key);
    else inFlight.current.delete(key);
    if (mounted.current) setSendingKeys(new Set(inFlight.current));
  };
  const pullQueued = async (id: string) => {
    const targetKey = currentKey.current;
    if (inFlight.current.has(targetKey)) return;
    markSending(targetKey, true);
    setError("");
    try {
      const job = await unqueueJob(id);
      if (!job) return;
      const tokens = job.items?.map((item, index) => inputItemToken(item, `${job.id}-${index}`));
      changeDraft(value => ({ ...value, text: [job.prompt, value.text].filter(Boolean).join("\n"),
        tokens: [...tokens ?? [], ...value.tokens ?? []] }), targetKey);
    } catch (failure) {
      if (mounted.current && currentKey.current === targetKey) setError(message(failure));
    } finally { markSending(targetKey, false); }
  };
  const updateToken = (id: string, patch: Partial<ComposerToken>, targetKey: string) => changeDraft(draft => ({ ...draft,
    tokens: draft.tokens?.map(token => token.id === id ? { ...token, ...patch } : token),
  }), targetKey);
  const removeToken = (id: string) => {
    uploads.current.get(id)?.controller.abort();
    localFiles.current.delete(id);
    const preview = previews.current.get(id);
    if (preview) { URL.revokeObjectURL(preview); previews.current.delete(id); }
    changeDraft(draft => ({ ...draft, tokens: draft.tokens?.filter(token => token.id !== id) }));
    textarea.current?.focus();
  };
  const startUpload = (file: File, id: string, targetKey: string) => {
    if (file.size > 20 * 1024 * 1024) { updateToken(id, { uploading: false, error: a.tooLarge }, targetKey); return; }
    const controller = new AbortController();
    updateToken(id, { uploading: true, progress: 0, error: undefined }, targetKey);
    const promise = uploadFile(file, progress => updateToken(id, { progress }, targetKey), controller.signal).then(upload => {
      const item: InputItem = upload.image ? { type: "image", path: upload.path } : { type: "file", path: upload.path, name: upload.name };
      updateToken(id, { item, name: upload.name, size: upload.size, uploading: false, progress: 100,
        src: upload.image ? `/api/uploads/${encodeURIComponent(upload.id)}` : undefined }, targetKey);
      const preview = previews.current.get(id);
      if (preview) { URL.revokeObjectURL(preview); previews.current.delete(id); }
      localFiles.current.delete(id);
    }).catch(error => updateToken(id, { uploading: false, error: message(error) }, targetKey))
      .finally(() => uploads.current.delete(id));
    uploads.current.set(id, { key: targetKey, controller, promise });
  };
  const addFiles = (files: File[]) => {
    if (!editable || sending || !catalog.value.controlAllowed) return;
    for (const file of files) {
      const id = newClientId();
      const src = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
      if (src) previews.current.set(id, src);
      localFiles.current.set(id, file);
      changeDraft(draft => ({ ...draft, tokens: [...draft.tokens ?? [], { id, name: file.name, size: file.size, src, uploading: true, progress: 0 }] }));
      startUpload(file, id, currentKey.current);
    }
  };
  useFileContextReceiver(session?.sessionId, ({ path, name, excerpt }) => {
    // A new conversation on a peer cannot use paths from this machine.
    if (kind === "agy" || target || !allowed || !writable || sending || !catalog.value.controlAllowed || excerpt && excerpt.text.length > maxExcerptChars) return false;
    const item: FileItem = { type: "file", path, name, ...(excerpt ? { excerpt } : {}) };
    const added = draftRef.current.tokens?.some(({ item: other }) => other?.type === "file" && sameDirectory(other.path, path) &&
      lineSuffix(messageFile(other).lines) === lineSuffix(messageFile(item).lines) && other.excerpt?.text === excerpt?.text);
    if (!added) changeDraft(draft => ({ ...draft, tokens: [...draft.tokens ?? [], inputItemToken(item, newClientId())] }));
    return true;
  });
  const replaceText = (start: number, end: number, value = "") => {
    const input = textarea.current!;
    input.focus(); input.setSelectionRange(start, end);
    // Native edit commands keep textarea edits on the browser's undo stack.
    if (!document.execCommand(value ? "insertText" : "delete", false, value)) input.setRangeText(value, start, end, "end");
    updateDraft(input.value); setSlash(undefined);
  };
  const pastedPath = (path: string, start: number, end: number) => {
    const targetKey = currentKey.current;
    const expected = draftRef.current.text;
    const check = { key: targetKey, promise: Promise.resolve() };
    check.promise = controlApi<{ exists: boolean; kind?: string; absolute: string; size?: number }>(conversationApiPath("paths/stat", target), {
      method: "POST", body: JSON.stringify({ path, cwd: cwd || undefined }),
    }).then(result => {
      if (!result.exists || result.kind !== "file" || !mounted.current) return;
      const value = drafts.current.get(targetKey);
      // Preserve text edited while the path check was in flight.
      if (value?.text !== expected) return;
      const token: ComposerToken = { id: newClientId(), name: directoryName(result.absolute), size: result.size, external: true,
        item: { type: "file", path: result.absolute, name: directoryName(result.absolute) } };
      if (targetKey === currentKey.current) replaceText(start, end);
      changeDraft(draft => ({ ...draft, text: expected.slice(0, start) + expected.slice(end), tokens: [...draft.tokens ?? [], token] }), targetKey);
    }).catch(error => { if (mounted.current && currentKey.current === targetKey) setError(message(error)); })
      .finally(() => checks.current.delete(check));
    checks.current.add(check);
  };
  const selectSuggestion = async (suggestion: Suggestion, completeOnly: boolean) => {
    if (!slash || composing.current || sending) return;
    if (!editable || !catalog.value.controlAllowed) { setError(disabledReason || t.denied); return; }
    setError("");
    if (suggestion.group !== "file" && suggestion.group !== "skill") {
      const value = draftRef.current.text;
      const rest = value.slice(slash.end);
      const standalone = !value.slice(0, slash.start).trim() && !rest.trim();
      replaceText(slash.start, slash.end, `/${suggestion.name}${/^\s/.test(rest) ? "" : " "}`);
      if (!completeOnly && standalone) await submit();
      return;
    }
    const item: InputItem = suggestion.group === "file" ? { type: "file", path: suggestion.path!, name: directoryName(suggestion.path!) }
      : { type: "skill", name: suggestion.name, path: suggestion.path! };
    replaceText(slash.start, slash.end);
    changeDraft(draft => ({ ...draft, tokens: [...draft.tokens ?? [], { id: newClientId(), name: suggestion.name, item, external: suggestion.source === "external" }] }));
  };
  const updateSettings = (patch: ComposerSettings) => setOverrides(value => ({ ...value, ...patch }));
  const close = (restore = true) => { setMenu(undefined); if (restore) trigger.current?.focus(); };
  const toggle = (next: NonNullable<typeof menu>, element: HTMLButtonElement) => {
    setSlash(undefined);
    trigger.current = element; setMenu(menu === next ? undefined : next);
  };
  /** `/goal` changes thread state directly, so it runs even while the goal's own turns are running. */
  const runGoal = async (sessionId: string, args?: string) => {
    const submittedKey = currentKey.current, typed = draftRef.current.text;
    const post = (value: string) => controlApi<{ goal?: { objective: string; status: string } | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/actions`, {
      method: "POST", body: JSON.stringify({ action: "goal", args: value }),
    });
    markSending(submittedKey, true); setError(""); setSlash(undefined); setNotice(undefined);
    try {
      let value = args ?? "";
      if (!value) {
        const { goal } = await post("");
        value = window.prompt(goal ? `${a.goalPrompt} (${goal.status})` : a.goalPrompt, goal?.objective ?? "")?.trim() ?? "";
        if (value === goal?.objective) value = "";
      }
      if (value) await post(value);
      changeDraft(draft => ({ ...draft, text: draft.text === typed ? "" : draft.text }), submittedKey);
      const command = value.toLowerCase();
      if (value && mounted.current) setNotice({ key: submittedKey, text: command === "pause" ? a.goalPaused : command === "clear" ? a.goalCleared : command === "resume" ? a.goalResumed : a.goalSet });
    } catch (failure) {
      if (mounted.current && currentKey.current === submittedKey) setError(message(failure));
    } finally { markSending(submittedKey, false); }
  };
  const submit = async (confirmed = false, immediate = false, resend?: Job) => {
    if (inFlight.current.has(key) || composing.current) return;
    if (resend) {
      changeDraft(() => ({ text: resend.prompt, tokens: resend.items?.map((item, index) => inputItemToken(item, `${resend.id}-${index}`)) }));
      setOverrides(requestSettings(kind, resend));
    }
    const command = hubActionText(draftRef.current.text, kind);
    if (!allowed || disabledReason && !(session && command && disabledReason === t.approvalFirst) || terminalBusy || !catalog.value.controlAllowed || (!session && !cwd)) return;
    const localCommand = /^\/(model|permission|new)\s*$/i.exec(draftRef.current.text.trim())?.[1]?.toLowerCase();
    if (localCommand) {
      updateDraft(""); setSlash(undefined);
      if (localCommand === "new") location.hash = newConversationHash(cwd, kind, machine?.local ? undefined : machine?.name, session?.controlSettings?.profile ?? profile);
      else {
        const chip = localCommand === "model" ? modelChip.current : permissionChip.current;
        if (chip) toggle(localCommand as "model" | "permission", chip);
      }
      return;
    }
    if (command && !session) { setError(a.actionNeedsSession); return; }
    if (command?.args && command.action !== "rename" && command.action !== "review" && command.action !== "goal") { setError(a.actionNoArgs.replace("{name}", command.action)); return; }
    if (command?.action === "rename" && !command.args) {
      const name = window.prompt(a.rename, session?.title ?? "")?.trim();
      if (!name) return;
      updateDraft(`/rename ${name}`);
    }
    if (command?.action === "goal" && session) { await runGoal(session.sessionId, command.args); return; }
    if (!confirmed && session && (serverTerminalOpen || terminalNeedsConfirmation(session))) { setConfirm(true); return; }
    const interrupt = immediate && session && !catalog.value.jobs.some(job => job.sessionId === session.sessionId && job.state === "running" && job.retry);
    const submittedKey = currentKey.current;
    const commandText = command ? draftRef.current.text : undefined;
    const requestId = newClientId();
    markSending(submittedKey, true); setError(""); setSlash(undefined); setActionJob(undefined);
    let pendingDraft: Draft | undefined;
    let accepted = false;
    try {
      if (!command) await Promise.all([...uploads.current.values()].filter(upload => upload.key === submittedKey).map(upload => upload.promise)
        .concat([...checks.current].filter(check => check.key === submittedKey).map(check => check.promise)));
      if (!mounted.current || currentKey.current !== submittedKey) return;
      const access = availability.current;
      if (!access.allowed || access.disabledReason && !(command && access.disabledReason === t.approvalFirst) || access.terminalBusy || !catalog.value.controlAllowed) return;
      const submitted = resend ? { text: resend.prompt, tokens: resend.items?.map((item, index) => inputItemToken(item, `${resend.id}-${index}`)) } : draftRef.current;
      const tokens = command ? [] : submitted.tokens ?? [];
      if (tokens.some(token => token.error || token.uploading || !token.item)) { setError(a.failedAttachments); return; }
      const prompt = commandText ?? submitted.text;
      const items = tokens.map(token => token.item!);
      if (!prompt.trim() && !items.length) return;
      const filePreview = !session && messageAttachments({ text: prompt, tokens, cwd }).images.some(image => image.src.startsWith("/api/files/image?"));
      const requestSettingsSource = resend ?? (session ? { ...effective, ...settings } : settings);
      const hasEffortOverride = Object.hasOwn(overrides, "effort");
      const deepseekEffortWasSet = Boolean(resend && Object.hasOwn(resend, "effort")) || hasEffortOverride || Boolean(session?.controlSettings?.effort);
      const deepseekEffort = resend && Object.hasOwn(resend, "effort") ? resend.effort
        : hasEffortOverride ? overrides.effort : session?.controlSettings?.effort;
      const deepseekRequestSettings: ComposerSettings = deepseek ? {
        ...requestSettingsSource,
        profile: "deepseek",
        effort: deepseekEffortWasSet && (session || typeof deepseekEffort === "string") ? deepseekEffort : undefined,
      } : {};
      const body: ComposerJobRequest = { ...(session ? { sessionId: session.sessionId } : { kind, cwd }), ...(session || filePreview ? { clientRequestId: requestId } : {}), prompt,
        // DeepSeek 会话在服务端保留其配置，而显式的 effort 更改会继续传递。
        ...(items.length ? { items } : {}), ...(session ? (({ profile: _profile, ...rest }) => rest)(requestSettings(kind, deepseek ? deepseekRequestSettings : { ...requestSettingsSource, profile: undefined }))
          : requestSettings(kind, deepseek ? deepseekRequestSettings : requestSettingsSource)),
        // Codex follow-ups resolve permissions from the global config unless the user picked them here.
        ...(kind === "codex" && session && !resend ? { approvalPolicy: overrides.approvalPolicy ?? null, sandbox: overrides.sandbox ?? null } : {}),
        ...(confirmed && session || session?.terminal?.state === "open" ? { confirmTerminal: true } : {}),
        ...(interrupt ? { interrupt: true } : {}) };
      if (!command || command.action === "compact") onStarting?.(prompt, tokens, requestId, Boolean(interrupt));
      pendingDraft = { text: prompt, tokens };
      const sentIds = new Set(tokens.map(token => token.id));
      changeDraft(draft => ({ ...draft, text: draft.text === prompt ? "" : draft.text, tokens: draft.tokens?.filter(token => !sentIds.has(token.id)) }), submittedKey);
      const job = await createJob(body, target);
      accepted = true;
      pendingDraft = undefined;
      if (session && (!command || command.action === "compact")) onSettled?.(requestId, job,
        shortcutAfterAck.current.get(submittedKey) === "queue" && mounted.current && currentKey.current === submittedKey);
      // 已有会话中的后续跟进不得替换为新对话选择的 agent。
      if (!session) rememberSettings(kind, settings);
      if (mounted.current && currentKey.current === submittedKey) {
        setServerTerminalOpen(false); onCreated?.(job);
        if (command) setActionJob({ id: job.id, name: command.action });
      }
    } catch (failure) {
      if (pendingDraft) {
        if (session && (!command || command.action === "compact")) onSettled?.(requestId);
        const unsent = pendingDraft;
        changeDraft(draft => ({ ...draft, text: [unsent.text, draft.text].filter(Boolean).join("\n"),
          tokens: [...new Map([...unsent.tokens ?? [], ...draft.tokens ?? []].map(token => [token.id, token])).values()] }), submittedKey);
      }
      if (!mounted.current || currentKey.current !== submittedKey) return;
      onFailed?.();
      if (failure instanceof ControlRequestError && failure.status === 409 && failure.code === "terminal_open") {
        setServerTerminalOpen(true); setConfirm(true);
      } else {
        const detail = message(failure);
        setError(detail, new Date().toISOString(), failure instanceof ControlRequestError ? failure.detail : detail);
      }
    } finally {
      const nextShortcut = shortcutAfterAck.current.get(submittedKey);
      shortcutAfterAck.current.delete(submittedKey);
      markSending(submittedKey, false);
      if (mounted.current && currentKey.current === submittedKey) {
        textarea.current?.focus({ preventScroll: true });
        if (accepted && nextShortcut === "draft") void submit(true, true);
      }
    }
  };
  const model = composerModel(displayed.model, models);
  const modelLabel = displayed.model ? model?.label ?? displayed.model : c.defaultModel;
  const efforts = model?.efforts ?? [];
  const effort = displayed.effort ?? model?.defaultEffort;
  const deepseekEfforts = ["low", "medium", "high", "xhigh", "max"] as const;
  const effortLabel = (value: string) => c[value as "low" | "medium" | "high" | "xhigh" | "max"] ?? value;
  const queueHint = [canSendQueued && t.sendQueuedHint, queuedJobId && t.queueRecallHint].filter(Boolean).join(" · ");
  const hint = sending && ([...uploads.current.values()].some(upload => upload.key === key) || [...checks.current].some(check => check.key === key)) ? a.waitingUploads
    : disabledReason && disabledReason !== blockedReason ? disabledReason : blockedReason ? c.sendHint : (queuedJobId || canSendQueued) && !draft.text.trim() && !draft.tokens?.length ? queueHint : c.sendHint;
  const ownError = error && error !== catalogState.controlError &&
    !failures.some(failure => errorFailure.current && sameFailure(failure, errorFailure.current)) ? error : undefined;
  const visibleError = ownError || operationError?.message || jobError;
  const showingJobError = !ownError && !operationError && Boolean(jobError);
  const dismissError = () => {
    if (ownError) setError("");
    else if (operationError) operationError.onDismiss();
    else onDismissJobError?.();
    textarea.current?.focus({ preventScroll: true });
  };
  const refreshSlash = (input: HTMLTextAreaElement) => {
    if (!target && !composing.current && !menu && input.selectionStart === input.selectionEnd) {
      setSlash(slashTrigger(input.value, input.selectionStart));
    } else setSlash(undefined);
  };
  return <div className="composer-stack" ref={root} onKeyDown={event => {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.stopPropagation(); event.preventDefault();
      if (slash) setSlash(undefined); else if (menu) close(); else (document.activeElement as HTMLElement)?.blur();
    }
    if (!menu && !slash && !composing.current && !event.nativeEvent.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && onShortcut?.(event.key)) event.preventDefault();
  }}>
    {slash && !menu && writable && !target ? <SlashMenu ref={slashMenu} trigger={slash} kind={kind} cwd={cwd} sessionId={session?.sessionId} listId={listId}
      anchor={form} input={textarea} value={draft.text}
      onActive={setActiveOption} onSelect={(suggestion, completeOnly) => void selectSuggestion(suggestion, completeOnly)} onClose={() => setSlash(undefined)} /> : null}
    <div className="composer-error-slot">
      {visibleError ? <div className="composer-error" role="status" title={visibleError}>
        <Icon name="alert" size={14} />
        <span className="composer-error-message">{visibleError.trim().toLowerCase() === "hub restarted" ? t.restartUnconfirmed : visibleError}</span>
        {showingJobError && resendJob && !draft.text && !draft.tokens?.length ? <button type="button" className="text-button" disabled={!allowed || Boolean(disabledReason) || sending || running} onClick={() => void submit(false, false, resendJob)}>{t.resend}</button> : null}
        {!ownError && operationError?.onRetry ? <button type="button" className="text-button" disabled={operationError.retryDisabled} onClick={operationError.onRetry}>{operationError.retryLabel}</button> : null}
        <button type="button" className="composer-error-dismiss" aria-label={t.dismissError} title={t.dismissError} onClick={dismissError}><Icon name="x" size={13} /></button>
      </div> : null}
    </div>
    <ComposerActionStatus session={session} jobs={catalogState.jobs} />
    {notice?.key === key ? <div className="composer-action-status action-completed" role="status"><Icon name="check" size={14} /><span className="composer-action-label">{notice.text}</span></div> : null}
    <ClaudeCacheNotice session={session} />
    <form ref={form} className={`composer ${dragging ? "composer-dragging" : ""}`} data-variant={variant} aria-label={session ? t.followUp : c.newConversation} onSubmit={event => { event.preventDefault(); void submit(); }}
      onMouseDown={event => {
        // The textarea is only one line tall; blank space anywhere in the box focuses it too.
        if (event.button !== 0 || !writable || (event.target as Element).closest("textarea, input, button, select, a, label, .attachment")) return;
        event.preventDefault();
        textarea.current?.focus({ preventScroll: true });
      }}
      onDragEnter={event => { if (writable && !sending && event.dataTransfer.types.includes("Files")) { event.preventDefault(); dragDepth.current++; setDragging(true); } }}
      onDragOver={event => { if (writable && !sending && event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }}
      onDragLeave={event => { event.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }}
      onDrop={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); dragDepth.current = 0; setDragging(false); if (writable) addFiles([...event.dataTransfer.files]); }}>
      {dragging ? <div className="composer-drop" role="status">{a.drop}</div> : null}
      {draft.tokens?.length ? <div className="attachment-strip" aria-label={a.attachments}>{draft.tokens.map(token => <div key={token.id} className={`attachment ${token.src ? "attachment-image" : "attachment-token"} ${token.error ? "attachment-error" : ""}`}>
        {token.src ? <button type="button" className="attachment-preview" aria-label={a.previewAttachment.replace("{name}", token.name)}
          onClick={() => setImagePreview(token.id)}>
          <AttachmentImage src={token.src} alt={token.name} /></button> : <><Icon name={token.item?.type === "skill" ? "sparkles" : token.item?.type === "command" ? "terminal" : "file"} /><span className="attachment-name" title={token.item?.type === "file" ? token.item.path + lineSuffix(messageFile(token.item).lines) : token.item && "path" in token.item ? token.item.path : token.name}>{token.name}</span>
          {token.size !== undefined ? <small>{token.size < 1024 ? `${token.size} B` : token.size < 1024 * 1024 ? `${(token.size / 1024).toFixed(1)} KiB` : `${(token.size / 1024 / 1024).toFixed(1)} MiB`}</small> : null}</>}
        {token.external ? <small className="attachment-source">{a.external}</small> : null}
        {token.uploading ? <span className="attachment-progress" role="status"><Spinner /><span>{a.uploading.replace("{n}", String(token.progress ?? 0))}</span></span> : null}
        {token.error ? <span className="attachment-failure" role="status">{token.error}{localFiles.current.has(token.id) && token.size! <= 20 * 1024 * 1024 ? <button type="button" disabled={sending || !editable} aria-label={a.retry.replace("{name}", token.name)} onClick={() => startUpload(localFiles.current.get(token.id)!, token.id, currentKey.current)}><Icon name="refresh" /></button> : null}</span> : null}
        <button type="button" className="attachment-remove" disabled={sending || !editable} aria-label={a.remove.replace("{name}", token.name)} onClick={() => removeToken(token.id)}
          onKeyDown={event => { if (event.key === "Backspace" || event.key === "Delete") { event.preventDefault(); removeToken(token.id); } }}><Icon name="x" size={12} /></button>
      </div>)}</div> : null}
      {imagePreview && previewImages.some(token => token.id === imagePreview) ? <ImageViewer images={previewImages.map(token => ({ src: token.src!, alt: token.name }))}
        initial={previewImages.findIndex(token => token.id === imagePreview)} onClose={() => setImagePreview(undefined)} /> : null}
      <div className="composer-input-row">
      {blockedReason ? <div className="terminal-hint composer-blocked" role="status"><Icon name="alert" />
        <span>{blockedReason}{session?.terminal?.codexSource === "subagent" && session.parentSessionId ? <> <a href={`#/s/${encodeURIComponent(session.parentSessionId)}`}>{c.codexParentSession}</a></> : null}</span>
      </div> : null}
      <textarea key={key} ref={textarea} value={draft.text} rows={1} aria-label={session ? t.followUp : t.prompt} aria-describedby={hintId}
        aria-controls={slash ? listId : undefined} aria-expanded={Boolean(slash)} aria-autocomplete="list" aria-activedescendant={slash ? activeOption : undefined}
        placeholder={!editable ? disabledReason : kind === "codex" ? c.messageCodex : kind === "claude" ? c.messageClaude : c.messageAgy}
        disabled={!writable} hidden={Boolean(blockedReason)} onChange={event => { updateDraft(event.target.value); refreshSlash(event.currentTarget); }}
        onClick={event => refreshSlash(event.currentTarget)}
        onSelect={event => {
          const { value, selectionStart, selectionEnd } = event.currentTarget;
          if (slash && (selectionStart !== slash.caret || selectionEnd !== slash.caret || value.slice(slash.start, slash.caret) !== slash.prefix + slash.query)) refreshSlash(event.currentTarget);
        }}
        onPaste={event => {
          const files = [...event.clipboardData.files];
          if (files.length) { event.preventDefault(); addFiles(files); return; }
          const value = event.clipboardData.getData("text/plain");
          const path = value.trim().replace(/^"(.*)"$/, "$1");
          if (!sending && absolutePath(path) && !/[\r\n]/.test(path)) {
            event.preventDefault();
            const start = event.currentTarget.selectionStart;
            replaceText(start, event.currentTarget.selectionEnd, value);
            pastedPath(path, start, start + value.length);
          }
        }}
        onCompositionStart={() => { composing.current = true; setSlash(undefined); }} onCompositionEnd={event => {
          composing.current = false;
          // IMEs such as Microsoft Pinyin still report the caret from inside the composition here, which
          // would match a shorter query ("/a" for "/ai"). Read the caret again once the commit has settled.
          const input = event.currentTarget;
          refreshSlash(input);
          setTimeout(() => { if (!composing.current && document.activeElement === input) refreshSlash(input); }, 0);
        }}
        onKeyDown={event => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter" && event.repeat && !event.shiftKey && !event.altKey) { event.preventDefault(); return; }
          if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && slash && slashMenu.current?.keyDown(event.key)) { event.preventDefault(); event.stopPropagation(); return; }
          if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) setSlash(undefined);
          if (event.key === "ArrowUp" && queuedJobId && allowed && !disabledReason && !sending && !menu && !slash &&
            !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.repeat &&
            !event.currentTarget.value && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0 && !draftRef.current.tokens?.length) {
            event.preventDefault(); void pullQueued(queuedJobId); return;
          }
          if (event.key === "Backspace" && !sending && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0 && draft.tokens?.length) {
            event.preventDefault(); removeToken(draft.tokens.at(-1)!.id); return;
          }
          if (event.key === "Enter" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
            event.preventDefault(); setSlash(undefined);
            if (!draftRef.current.text.trim() && !draftRef.current.tokens?.length) {
              if (inFlight.current.has(key)) shortcutAfterAck.current.set(key, "queue");
              else onSendQueued?.();
            } else if (inFlight.current.has(key)) shortcutAfterAck.current.set(key, "draft");
            else void submit(true, true);
            return;
          }
          if (sendsPrompt({ ...event, isComposing: event.nativeEvent.isComposing || composing.current })) { event.preventDefault(); setSlash(undefined); void submit(); }
        }} />
      </div>
      <div className="composer-toolbar">
        <div className="composer-chips">
          {variant !== "embedded" && (session || target) ? <MachineBadge machine={machine} compact /> : null}
          {showControls ? <><input ref={picker} className="attachment-picker" type="file" multiple tabIndex={-1} aria-label={a.attach} onChange={event => { addFiles([...event.target.files ?? []]); event.target.value = ""; }} />
            <button type="button" className="composer-chip" disabled={!writable || sending} aria-label={a.attach} title={a.attach} onClick={() => picker.current?.click()}>📎</button></> : null}
          {showControls && onLocation ? <>
            <button type="button" className="composer-chip" disabled={sending} aria-label={t.kind} aria-haspopup="menu" aria-expanded={menu === "agent"} onClick={event => toggle("agent", event.currentTarget)}><KindIcon kind={kind} />{agentDisplayNames[deepseek ? "deepseek" : kind] ?? kind}</button>
            <button type="button" className="composer-chip directory-chip" disabled={sending} aria-label={c.chooseDirectory} title={cwd} aria-haspopup="dialog" aria-expanded={directoryOpen} onClick={() => { setMenu(undefined); setSlash(undefined); setDirectoryOpen(true); }}><Icon name="folder" /><span>{directoryName(cwd)}</span></button>
          </> : null}
          {session && deepseek ? <span className="composer-chip composer-profile-badge" title={c.deepseek}><span aria-hidden="true"><KindIcon kind="claude" /></span><span>{c.deepseek}</span></span> : null}
          {showControls && kind !== "agy" ? <>
            <button ref={permissionChip} type="button" className={`composer-chip ${preset === "fullAccess" ? "full-access" : ""}`} aria-label={`${c.permission} · ${permissionKnown ? c[preset] : c.defaultOption}`} aria-haspopup="menu" aria-expanded={menu === "permission"} onClick={event => toggle("permission", event.currentTarget)}><Icon name="shield" /><span>{permissionKnown ? c[preset] : c.defaultOption}</span></button>
            {deepseek ? <button type="button" className="composer-chip" aria-label={`${c.effort} · ${settings.effort ? effortLabel(settings.effort) : c.defaultEffort}`} aria-haspopup="menu" aria-expanded={menu === "effort"} onClick={event => toggle("effort", event.currentTarget)}><span>{settings.effort ? effortLabel(settings.effort) : c.defaultEffort}</span></button>
              : <button ref={modelChip} type="button" className="composer-chip" aria-label={c.model} aria-haspopup="menu" aria-expanded={menu === "model"} onClick={event => toggle("model", event.currentTarget)}><span>{`${modelLabel}${effort ? ` · ${effortLabel(effort)}` : ""}`}</span></button>}
          </> : null}
        </div>
        <span className="composer-hint" id={hintId} role="status" title={hint}>{hint}</span>
        {showControls ? <div className="composer-actions">
          {canInterrupt ? <button type="button" className="composer-send composer-stop" disabled={interruptDisabled} aria-label={t.interrupt} title={t.interrupt} onClick={onInterrupt}><Icon name="stop" size={16} /></button> : null}
          {!canInterrupt || !disabledReason || approvalCommand ? <button type="submit" className="composer-send" disabled={sendDisabled} aria-label={t.send} title={t.send}><Icon name="arrowUp" size={18} /></button> : null}
        </div> : null}
      </div>
    </form>
    {menu ? <ComposerMenu key={menu} anchor={form} chip={trigger}label={menu === "permission" ? c.permission : menu === "model" ? c.model : menu === "effort" ? c.effort : t.kind} close={close}>
      {menu === "permission" ? <>
        {permissionPresets(kind).map(value => <RadioItem key={value} checked={value === "custom" ? custom || preset === value : !custom && preset === value}
          description={c[`${value}Description`]} onClick={() => {
            if (value === "custom") { setCustom(true); return; }
            updateSettings(presetSettings(kind, value)); setCustom(false); close();
          }}>{c[value]}</RadioItem>)}
        {kind === "codex" && custom ? <>
          <div role="group" aria-label={t.approval} className="composer-menu-group"><span>{t.approval}</span>
            {(["on-request", "untrusted", "never", "ask-rules"] as const).map(value => <RadioItem key={value} checked={JSON.stringify(settings.approvalPolicy) === JSON.stringify(value === "ask-rules" ? rulesPolicy : value)} onClick={() => updateSettings({ approvalPolicy: value === "ask-rules" ? rulesPolicy : value })}>
              {value === "on-request" ? t.approvalOnRequest : value === "untrusted" ? t.approvalUntrusted : value === "never" ? t.approvalNever : t.approvalRules}</RadioItem>)}
          </div>
          <div role="group" aria-label={t.sandbox} className="composer-menu-group"><span>{t.sandbox}</span>
            {(["read-only", "workspace-write", "danger-full-access"] as const).map(value => <RadioItem key={value} checked={settings.sandbox === value} onClick={() => updateSettings({ sandbox: value })}>{value === "read-only" ? t.sandboxReadOnly : value === "workspace-write" ? t.sandboxWorkspaceWrite : t.sandboxFullAccess}</RadioItem>)}
          </div>
        </> : null}
      </> : menu === "effort" ? <div role="group" aria-label={c.effort} className="composer-menu-group"><span>{c.effort}</span>
        <RadioItem checked={!settings.effort} onClick={() => { updateSettings({ effort: null }); close(); }}>{c.defaultOption}</RadioItem>
        {deepseekEfforts.map(value => <RadioItem key={value} checked={settings.effort === value} onClick={() => { updateSettings({ effort: value }); close(); }}>{effortLabel(value)}</RadioItem>)}
      </div> : menu === "model" ? <>
        <RadioItem checked={!settings.model} onClick={() => { updateSettings({ model: null, effort: null }); close(); }}>{c.defaultOption}</RadioItem>
        {models.map(model => <RadioItem key={model.id} checked={settings.model === model.id} onClick={() => { updateSettings({ model: model.id, effort: model.efforts?.includes(settings.effort ?? "") ? settings.effort : null }); close(); }}>{model.label}</RadioItem>)}
        <div role="group" aria-label={c.effort} className="composer-menu-group"><span>{c.effort}</span>
          <RadioItem checked={!settings.effort} onClick={() => { updateSettings({ effort: null }); close(); }}>{c.defaultOption}</RadioItem>
          {efforts.map(effort => <RadioItem key={effort} checked={settings.effort === effort} onClick={() => { updateSettings({ effort }); close(); }}>{effortLabel(effort)}</RadioItem>)}
        </div>
      </> : (["codex", "claude", "deepseek"] as const).map(value => {
        const nextKind = value === "deepseek" ? "claude" : value;
        const nextProfile = value === "deepseek" ? "deepseek" : undefined;
        return <RadioItem key={value} icon={<KindIcon kind={nextKind} />} checked={value === "deepseek" ? deepseek : !deepseek && value === kind} onClick={() => {
          rememberSettings(nextKind, nextProfile ? { profile: nextProfile } : {});
          if (nextKind !== kind || nextProfile !== profile) onLocation?.(cwd, nextKind, nextProfile);
          close();
        }}>{agentDisplayNames[value] ?? value}</RadioItem>;
      })}
      {running && (menu === "permission" || menu === "model" || menu === "effort") ? <footer>{c.nextTurn}</footer> : null}
    </ComposerMenu> : null}
    {directoryOpen ? <DirectoryDialog cwd={cwd} recent={directories} target={target}
      onChoose={path => { setDirectoryOpen(false); onLocation?.(path, kind, profile); }} onCancel={() => setDirectoryOpen(false)} /> : null}
    {confirm && allowed && !terminalBusy ? <TerminalConfirm fork={kind === "codex" && session?.terminal?.holder === "other"} onCancel={() => setConfirm(false)} onConfirm={remember => {
      if (remember && session) rememberTerminalConsent(session.sessionId);
      setConfirm(false); void submit(true);
    }} /> : null}
  </div>;
}
