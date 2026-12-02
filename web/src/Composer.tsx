import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import type { ComposerConfiguration, ComposerJobRequest, ComposerSettings, InputItem, Job, JobKind, SessionMeta } from "./model";
import { catalog, ControlRequestError, controlApi, createJob, unqueueJob } from "./data";
import { useComposerConfiguration, useComposerModels } from "./composerCatalog";
import { composerModel, defaultSettings, directoryName, draftKey, effectiveComposerSettings, inputItemToken, loadDraft, newConversationHash, permissionPreset, permissionPresets, presetSettings, rememberSettings, rememberTerminalConsent, requestSettings, rulesPolicy, sendsPrompt, storeDraft, terminalNeedsConfirmation } from "./controlState";
import type { ComposerToken, Draft } from "./controlState";
import { attachmentText as a, composerText as c, controlText as t } from "./strings";
import { KindIcon } from "./brandIcons";
import { Icon, Spinner } from "./icons";
import { absolutePath, slashTrigger, type SlashTrigger, type Suggestion } from "./composerSuggestions";
import { SlashMenu, type SlashMenuHandle } from "./SlashMenu";
import { uploadFile } from "./composerUploads";
import { useComposerPopover } from "./ComposerPopover";
import type { MachineMeta } from "./model";
import { MachineBadge } from "./MachineBadge";

function message(error: unknown) { return error instanceof Error ? error.message : t.requestFailed; }

function ComposerMenu({ label, children, close, anchor }: { label: string; children: ReactNode; close: (restore?: boolean) => void; anchor: RefObject<HTMLFormElement | null> }) {
  const menu = useRef<HTMLDivElement>(null);
  const style = useComposerPopover(anchor);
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

function RadioItem({ checked, children, description, onClick }: { checked: boolean; children: ReactNode; description?: string; onClick: () => void }) {
  return <button type="button" role="menuitemradio" aria-checked={checked} onClick={onClick}>
    <span className="menu-check">{checked ? <Icon name="check" /> : null}</span>
    <span className="menu-item-copy"><span>{children}</span>{description ? <small>{description}</small> : null}</span>
  </button>;
}

function TerminalConfirm({ fork, onCancel, onConfirm }: { fork: boolean; onCancel: () => void; onConfirm: (remember: boolean) => void }) {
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
  session?: SessionMeta;
  kind: JobKind;
  cwd: string;
  directories?: string[];
  allowed: boolean;
  disabledReason?: string;
  jobError?: string;
  editable?: boolean;
  running?: boolean;
  canInterrupt?: boolean;
  interruptDisabled?: boolean;
  onInterrupt?: () => void;
  onLocation?: (cwd: string, kind: JobKind) => void;
  onStarting?: (prompt: string, tokens: ComposerToken[]) => void;
  onCreated?: (job: Job) => void;
  onFailed?: () => void;
  onShortcut?: (key: string) => boolean;
  queuedJobId?: string;
  autoFocus?: boolean;
  machine?: MachineMeta;
}

export function Composer({ session, kind, cwd, directories = [], allowed, disabledReason, jobError, editable = allowed, running = false,
  canInterrupt, interruptDisabled, onInterrupt, onLocation, onStarting, onCreated, onFailed, onShortcut, queuedJobId, autoFocus, machine }: ComposerProps) {
  const key = draftKey(session?.sessionId, cwd);
  const [draft, setDraft] = useState(() => loadDraft(key));
  const draftRef = useRef(draft);
  const drafts = useRef(new Map<string, Draft>([[key, draft]]));
  const currentKey = useRef(key);
  const [overrides, setOverrides] = useState<ComposerSettings>({});
  const settings = { ...(session ? session.controlSettings : defaultSettings(kind)), ...overrides };
  const [menu, setMenu] = useState<"permission" | "model" | "agent" | "directory">();
  const [custom, setCustom] = useState(false);
  const modelCatalog = useComposerModels(kind, allowed && kind !== "agy");
  const models = Array.isArray(modelCatalog) ? modelCatalog : [];
  const { configuration, defaults } = useComposerConfiguration(kind, cwd, session?.sessionId, allowed && kind !== "agy");
  const lastConfiguration = useRef<Partial<Record<JobKind, ComposerConfiguration>>>({});
  const [path, setPath] = useState(cwd);
  const [pathError, setPathError] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [sendingKeys, setSendingKeys] = useState(new Set<string>());
  const sending = sendingKeys.has(key);
  const [confirm, setConfirm] = useState(false);
  const [serverTerminalOpen, setServerTerminalOpen] = useState(false);
  const inFlight = useRef(new Set<string>());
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
  const [activeOption, setActiveOption] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState("");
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
  const sendDisabled = !allowed || Boolean(disabledReason) || terminalBusy || (!draft.text.trim() && !draft.tokens?.length) || sending || (!session && !cwd);
  const availability = useRef({ allowed, disabledReason, terminalBusy });
  availability.current = { allowed, disabledReason, terminalBusy };

  useLayoutEffect(() => {
    if (currentKey.current === key) return;
    currentKey.current = key;
    const next = drafts.current.get(key) ?? loadDraft(key);
    drafts.current.set(key, next);
    draftRef.current = next; setDraft(next); setError(""); setSlash(undefined); setMenu(undefined);
    setNotice(""); setConfirm(false); setServerTerminalOpen(false); setDragging(false);
    dragDepth.current = 0; composing.current = false;
  }, [key]);
  useLayoutEffect(() => { setOverrides({}); setCustom(false); }, [kind, session?.sessionId]);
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
    const grow = () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(input.scrollHeight, parseFloat(getComputedStyle(input).maxHeight))}px`;
    };
    grow();
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => { if (width !== input.clientWidth) { width = input.clientWidth; grow(); } });
    observer.observe(input);
    return () => observer.disconnect();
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
  useEffect(() => { if (session?.terminal?.state === "closed") setServerTerminalOpen(false); }, [session?.terminal?.state]);
  useEffect(() => { if (terminalBusy) setConfirm(false); }, [terminalBusy]);
  const changeDraft = (change: (value: Draft) => Draft, targetKey = currentKey.current) => {
    const value = !mounted.current ? loadDraft(targetKey) : targetKey === currentKey.current ? draftRef.current : drafts.current.get(targetKey) ?? loadDraft(targetKey);
    const next = change(value);
    drafts.current.set(targetKey, next); storeDraft(targetKey, next);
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
      const id = crypto.randomUUID();
      const src = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
      if (src) previews.current.set(id, src);
      localFiles.current.set(id, file);
      changeDraft(draft => ({ ...draft, tokens: [...draft.tokens ?? [], { id, name: file.name, size: file.size, src, uploading: true, progress: 0 }] }));
      startUpload(file, id, currentKey.current);
    }
  };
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
    check.promise = controlApi<{ exists: boolean; kind?: string; absolute: string; size?: number }>("/api/paths/stat", {
      method: "POST", body: JSON.stringify({ path, cwd: cwd || undefined }),
    }).then(result => {
      if (!result.exists || result.kind !== "file" || !mounted.current) return;
      const value = drafts.current.get(targetKey);
      // Preserve text edited while the path check was in flight.
      if (value?.text !== expected) return;
      const token: ComposerToken = { id: crypto.randomUUID(), name: directoryName(result.absolute), size: result.size, external: true,
        item: { type: "file", path: result.absolute, name: directoryName(result.absolute) } };
      if (targetKey === currentKey.current) replaceText(start, end);
      changeDraft(draft => ({ ...draft, text: expected.slice(0, start) + expected.slice(end), tokens: [...draft.tokens ?? [], token] }), targetKey);
    }).catch(error => { if (mounted.current && currentKey.current === targetKey) setError(message(error)); })
      .finally(() => checks.current.delete(check));
    checks.current.add(check);
  };
  const selectSuggestion = async (suggestion: Suggestion) => {
    if (!slash || composing.current || sending || !editable || !catalog.value.controlAllowed) return;
    setError(""); setNotice("");
    if (suggestion.source === "hub") {
      if (suggestion.name === "model" || suggestion.name === "permission") {
        replaceText(slash.start, slash.end);
        const chip = suggestion.name === "model" ? modelChip.current : permissionChip.current;
        if (chip) toggle(suggestion.name, chip);
        return;
      }
      if (suggestion.name === "new") { replaceText(slash.start, slash.end); location.hash = newConversationHash(cwd, kind); return; }
      if (!session) { setError(a.actionNeedsSession); return; }
      if (disabledReason || running || inFlight.current.has(key)) return;
      const args = suggestion.name === "rename" ? window.prompt(a.rename, session.title ?? "") : undefined;
      if (args === null || suggestion.name === "rename" && !args?.trim()) return;
      const action = suggestion.name;
      const actionKey = currentKey.current;
      const actionText = draftRef.current.text;
      setSlash(undefined); markSending(actionKey, true);
      try {
        const result = await controlApi<{ sessionId?: string }>(`/api/sessions/${encodeURIComponent(session.sessionId)}/actions`, {
          method: "POST", body: JSON.stringify({ action, ...(args ? { args } : {}) }),
        });
        if (!mounted.current) return;
        if (currentKey.current !== actionKey) return;
        if (draftRef.current.text === actionText) replaceText(slash.start, slash.end);
        setNotice(a.actionDone.replace("{name}", action));
        if (result.sessionId) location.hash = `#/s/${encodeURIComponent(result.sessionId)}`;
      } catch (error) { if (mounted.current && currentKey.current === actionKey) setError(message(error)); }
      finally { markSending(actionKey, false); }
      return;
    }
    const item: InputItem = suggestion.group === "file" ? { type: "file", path: suggestion.path!, name: directoryName(suggestion.path!) }
      : suggestion.group === "skill" ? { type: "skill", name: suggestion.name, path: suggestion.path! }
      : { type: "command", name: suggestion.name };
    replaceText(slash.start, slash.end);
    changeDraft(draft => ({ ...draft, tokens: [...draft.tokens ?? [], { id: crypto.randomUUID(), name: suggestion.name, item, external: suggestion.source === "external" }] }));
  };
  const updateSettings = (patch: ComposerSettings) => setOverrides(value => ({ ...value, ...patch }));
  const close = (restore = true) => { setMenu(undefined); if (restore) trigger.current?.focus(); };
  const toggle = (next: typeof menu, element: HTMLButtonElement) => {
    setSlash(undefined);
    trigger.current = element; setMenu(menu === next ? undefined : next); setPath(cwd); setPathError("");
  };
  const submit = async (confirmed = false) => {
    if (sendDisabled || inFlight.current.has(key) || composing.current || !catalog.value.controlAllowed) return;
    if (!confirmed && session && (serverTerminalOpen || terminalNeedsConfirmation(session))) { setConfirm(true); return; }
    const submittedKey = currentKey.current;
    markSending(submittedKey, true); setError("");
    try {
      await Promise.all([...uploads.current.values()].filter(upload => upload.key === submittedKey).map(upload => upload.promise)
        .concat([...checks.current].filter(check => check.key === submittedKey).map(check => check.promise)));
      if (!mounted.current || currentKey.current !== submittedKey) return;
      const access = availability.current;
      if (!access.allowed || access.disabledReason || access.terminalBusy || !catalog.value.controlAllowed) return;
      const submitted = draftRef.current;
      const tokens = submitted.tokens ?? [];
      if (tokens.some(token => token.error || token.uploading || !token.item)) { setError(a.failedAttachments); return; }
      const prompt = submitted.text;
      const items = tokens.map(token => token.item!);
      if (!prompt.trim() && !items.length) return;
      const body: ComposerJobRequest = { ...(session ? { sessionId: session.sessionId } : { kind, cwd }), prompt,
        ...(items.length ? { items } : {}), ...requestSettings(kind, session ? { ...effective, ...settings } : settings), ...(confirmed || session?.terminal?.state === "open" ? { confirmTerminal: true } : {}) };
      onStarting?.(prompt, tokens);
      const job = await createJob(body);
      // Preserve edits made while the POST was in flight.
      const sentIds = new Set(tokens.map(token => token.id));
      changeDraft(draft => ({ ...draft, text: draft.text === prompt ? "" : draft.text, tokens: draft.tokens?.filter(token => !sentIds.has(token.id)) }), submittedKey);
      rememberSettings(kind, settings);
      if (mounted.current && currentKey.current === submittedKey) { setServerTerminalOpen(false); onCreated?.(job); }
    } catch (failure) {
      if (!mounted.current || currentKey.current !== submittedKey) return;
      onFailed?.();
      if (failure instanceof ControlRequestError && failure.status === 409 && failure.code === "terminal_open") {
        setServerTerminalOpen(true); setConfirm(true);
      } else setError(message(failure));
    } finally {
      markSending(submittedKey, false);
      if (mounted.current && currentKey.current === submittedKey) textarea.current?.focus({ preventScroll: true });
    }
  };
  const checkDirectory = async () => {
    if (!path.trim() || checking) return;
    setChecking(true); setPathError("");
    try {
      const result = await controlApi<{ exists: boolean; kind?: string; absolute: string }>("/api/paths/stat", { method: "POST", body: JSON.stringify({ path: path.trim(), cwd }) });
      if (!result.exists || result.kind !== "dir") { setPathError(c.invalidDirectory); return; }
      onLocation?.(result.absolute, kind); close();
    } catch (failure) { setPathError(message(failure)); }
    finally { setChecking(false); }
  };
  const defaultModel = displayConfiguration?.defaultModel;
  const defaultEntry = defaultModel ? composerModel(defaultModel, models) : undefined;
  const defaultModelText = defaultModel ? `${c.defaultOption} (${defaultEntry?.label ?? defaultModel})` : c.defaultOption;
  const model = displayed.model ? composerModel(displayed.model, models) : defaultEntry;
  const modelLabel = displayed.model ? model?.label ?? displayed.model : defaultModel ? defaultModelText : "";
  const efforts = model?.efforts ?? [];
  const effort = displayed.effort ?? model?.defaultEffort;
  const effortLabel = (value: string) => c[value as "low" | "medium" | "high" | "xhigh"] ?? value;
  const hint = sending && ([...uploads.current.values()].some(upload => upload.key === key) || [...checks.current].some(check => check.key === key)) ? a.waitingUploads
    : disabledReason === c.terminalRunning ? "" : disabledReason || (queuedJobId && !draft.text && !draft.tokens?.length ? t.queueRecallHint : c.sendHint);
  return <div className="composer-stack" ref={root} onKeyDown={event => {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.stopPropagation(); event.preventDefault();
      if (slash) setSlash(undefined); else if (menu) close(); else (document.activeElement as HTMLElement)?.blur();
    }
    if (!menu && !slash && !composing.current && !event.nativeEvent.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && onShortcut?.(event.key)) event.preventDefault();
  }}>
    {slash && !menu && editable ? <SlashMenu ref={slashMenu} trigger={slash} kind={kind} cwd={cwd} sessionId={session?.sessionId} listId={listId}
      anchor={form}
      onActive={setActiveOption} onSelect={suggestion => void selectSuggestion(suggestion)} onClose={() => setSlash(undefined)} /> : null}
    <form ref={form} className={`composer ${dragging ? "composer-dragging" : ""}`} aria-label={session ? t.followUp : c.newConversation} onSubmit={event => { event.preventDefault(); void submit(); }}
      onDragEnter={event => { if (editable && !sending && event.dataTransfer.types.includes("Files")) { event.preventDefault(); dragDepth.current++; setDragging(true); } }}
      onDragOver={event => { if (editable && !sending && event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }}
      onDragLeave={event => { event.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }}
      onDrop={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); dragDepth.current = 0; setDragging(false); addFiles([...event.dataTransfer.files]); }}>
      {dragging ? <div className="composer-drop" role="status">{a.drop}</div> : null}
      {draft.tokens?.length ? <div className="attachment-strip" aria-label={a.attachments}>{draft.tokens.map(token => <div key={token.id} className={`attachment ${token.src ? "attachment-image" : "attachment-token"} ${token.error ? "attachment-error" : ""}`}>
        {token.src ? <img src={token.src} alt={token.name} /> : <><Icon name={token.item?.type === "skill" ? "sparkles" : token.item?.type === "command" ? "terminal" : "file"} /><span className="attachment-name" title={token.item && "path" in token.item ? token.item.path : token.name}>{token.name}</span>
          {token.size !== undefined ? <small>{token.size < 1024 ? `${token.size} B` : token.size < 1024 * 1024 ? `${(token.size / 1024).toFixed(1)} KiB` : `${(token.size / 1024 / 1024).toFixed(1)} MiB`}</small> : null}</>}
        {token.external ? <small className="attachment-source">{a.external}</small> : null}
        {token.uploading ? <span className="attachment-progress" role="status"><Spinner /><span>{a.uploading.replace("{n}", String(token.progress ?? 0))}</span></span> : null}
        {token.error ? <span className="attachment-failure" role="status">{token.error}{localFiles.current.has(token.id) && token.size! <= 20 * 1024 * 1024 ? <button type="button" disabled={sending || !editable} aria-label={a.retry.replace("{name}", token.name)} onClick={() => startUpload(localFiles.current.get(token.id)!, token.id, currentKey.current)}><Icon name="refresh" /></button> : null}</span> : null}
        <button type="button" className="attachment-remove" disabled={sending || !editable} aria-label={a.remove.replace("{name}", token.name)} onClick={() => removeToken(token.id)}
          onKeyDown={event => { if (event.key === "Backspace" || event.key === "Delete") { event.preventDefault(); removeToken(token.id); } }}><Icon name="x" size={12} /></button>
      </div>)}</div> : null}
      <textarea key={key} ref={textarea} value={draft.text} rows={1} aria-label={session ? t.followUp : t.prompt} aria-describedby={hintId}
        aria-controls={slash ? listId : undefined} aria-expanded={Boolean(slash)} aria-autocomplete="list" aria-activedescendant={slash ? activeOption : undefined}
        placeholder={!editable ? disabledReason : kind === "codex" ? c.messageCodex : kind === "claude" ? c.messageClaude : c.messageAgy}
        disabled={!editable} onChange={event => { updateDraft(event.target.value); setNotice(""); if (!composing.current && !sending) setSlash(slashTrigger(event.target.value, event.target.selectionStart)); }}
        onClick={event => { if (!sending && !menu) setSlash(slashTrigger(event.currentTarget.value, event.currentTarget.selectionStart)); }}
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
        onCompositionStart={() => { composing.current = true; setSlash(undefined); }} onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={event => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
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
          if (sendsPrompt({ ...event, isComposing: event.nativeEvent.isComposing || composing.current })) { event.preventDefault(); setSlash(undefined); void submit(); }
        }} />
      <div className="composer-toolbar">
        <div className="composer-chips">
          {session ? <MachineBadge machine={machine} compact /> : null}
          {showControls ? <><input ref={picker} className="attachment-picker" type="file" multiple tabIndex={-1} aria-label={a.attach} onChange={event => { addFiles([...event.target.files ?? []]); event.target.value = ""; }} />
            <button type="button" className="composer-chip" disabled={!editable || sending} aria-label={a.attach} title={a.attach} onClick={() => picker.current?.click()}>📎</button></> : null}
          {showControls && onLocation ? <>
            <button type="button" className="composer-chip" disabled={sending} aria-label={t.kind} aria-haspopup="menu" aria-expanded={menu === "agent"} onClick={event => toggle("agent", event.currentTarget)}><KindIcon kind={kind} />{kind}</button>
            <button type="button" className="composer-chip directory-chip" disabled={sending} aria-label={c.chooseDirectory} title={cwd} aria-haspopup="menu" aria-expanded={menu === "directory"} onClick={event => toggle("directory", event.currentTarget)}><Icon name="folder" /><span>{directoryName(cwd)}</span></button>
          </> : null}
          {showControls && kind !== "agy" ? <>
            <button ref={permissionChip} type="button" className={`composer-chip ${preset === "fullAccess" ? "full-access" : ""}`} aria-label={`${c.permission} · ${permissionKnown ? c[preset] : c.defaultOption}`} aria-haspopup="menu" aria-expanded={menu === "permission"} onClick={event => toggle("permission", event.currentTarget)}><Icon name="shield" /><span>{permissionKnown ? c[preset] : c.defaultOption}</span></button>
            <button ref={modelChip} type="button" className="composer-chip" aria-label={c.model} aria-haspopup="menu" aria-expanded={menu === "model"} onClick={event => toggle("model", event.currentTarget)}><span>{`${modelLabel || c.defaultModel}${effort ? ` · ${effortLabel(effort)}` : ""}`}</span></button>
          </> : null}
        </div>
        <span className="composer-hint" id={hintId} role="status">{hint}</span>
        {showControls ? <div className="composer-actions">
          {canInterrupt ? <button type="button" className="composer-send composer-stop" disabled={interruptDisabled} aria-label={t.interrupt} title={t.interrupt} onClick={onInterrupt}><Icon name="stop" size={16} /></button> : null}
          {!canInterrupt || !disabledReason ? <button type="submit" className="composer-send" disabled={sendDisabled} aria-label={t.send} title={t.send}><Icon name="arrowUp" size={18} /></button> : null}
        </div> : null}
      </div>
    </form>
    {error || jobError ? <div className="inline-error composer-error" role="status">{error || jobError}</div> : null}
    {notice ? <div className="composer-notice" role="status">{notice}</div> : null}
    {menu ? <ComposerMenu key={menu} anchor={form} label={menu === "permission" ? c.permission : menu === "model" ? c.model : menu === "agent" ? t.kind : c.chooseDirectory} close={close}>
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
      </> : menu === "model" ? <>
        <RadioItem checked={!settings.model} onClick={() => { updateSettings({ model: null, effort: null }); close(); }}>{defaultModelText}</RadioItem>
        {models.map(model => <RadioItem key={model.id} checked={settings.model === model.id} onClick={() => { updateSettings({ model: model.id, effort: model.efforts?.includes(settings.effort ?? "") ? settings.effort : null }); close(); }}>{model.label}</RadioItem>)}
        <div role="group" aria-label={c.effort} className="composer-menu-group"><span>{c.effort}</span>
          <RadioItem checked={!settings.effort} onClick={() => { updateSettings({ effort: null }); close(); }}>{c.defaultOption}</RadioItem>
          {efforts.map(effort => <RadioItem key={effort} checked={settings.effort === effort} onClick={() => { updateSettings({ effort }); close(); }}>{effortLabel(effort)}</RadioItem>)}
        </div>
      </> : menu === "agent" ? (["codex", "claude", "agy"] as const).map(value => <RadioItem key={value} checked={value === kind} onClick={() => {
        if (value !== kind) onLocation?.(cwd, value);
        close();
      }}><span aria-hidden="true"><KindIcon kind={value} /></span> {value}</RadioItem>) : <>
        {directories.map(directory => <RadioItem key={directory} checked={directory === cwd} onClick={() => { onLocation?.(directory, kind); close(); }}><span className="mono" title={directory}>{directory}</span></RadioItem>)}
        <div className="composer-path"><label htmlFor={`${hintId}-path`}>{c.path}</label><input id={`${hintId}-path`} value={path} aria-invalid={Boolean(pathError)} onChange={event => setPath(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void checkDirectory(); } }} />
          <button type="button" className="composer-primary" disabled={checking || !path.trim()} onClick={() => void checkDirectory()}>{checking ? c.checkingPath : c.useDirectory}</button>
          {pathError ? <p className="inline-error" role="status">{pathError}</p> : null}
        </div>
      </>}
      {running && (menu === "permission" || menu === "model") ? <footer>{c.nextTurn}</footer> : null}
    </ComposerMenu> : null}
    {confirm && allowed && !terminalBusy ? <TerminalConfirm fork={kind === "codex" && session?.terminal?.holder === "other"} onCancel={() => setConfirm(false)} onConfirm={remember => {
      if (remember && session) rememberTerminalConsent(session.sessionId);
      setConfirm(false); void submit(true);
    }} /> : null}
  </div>;
}
