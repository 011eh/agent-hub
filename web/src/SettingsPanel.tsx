import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { SettingsErrorResponse, SettingsView, PeerSettingsEntry } from "../../src/model/system";
import type { PeerTestResult } from "../../src/model/system";
import { Icon } from "./icons";
import { machineDisplayName } from "./MachineBadge";
import { builtInMachineIcons, defaultMachineColor, isBuiltInMachineIcon } from "./model";
import { settingsText as t } from "./strings";

type WindowRow = { id: number; key: string; value: string };
type Draft = {
  machineLabel: string;
  machineColor: string;
  machineIcon: string;
  collapse: string;
  hide: string;
  windows: WindowRow[];
  codexStalledMinutes: string;
  recentWindowHours: string;
  olderAfterDays: string;
  directorySessionLimit: string;
  collapseInactiveDirectories: boolean;
};
type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "error"; message: string };
type TestState = { kind: "idle" } | { kind: "testing" } | { kind: "done"; result: PeerTestResult };


let rowId = 0;
const lines = (value: string) => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
function toDraft(view: SettingsView): Draft {
  const value = view.editable;
  return {
    machineLabel: value.machineLabel, machineColor: value.machineColor, machineIcon: value.machineIcon,
    collapse: value.directoryFilters.collapse.join("\n"),
    hide: value.directoryFilters.hide.join("\n"),
    windows: Object.entries(value.contextWindows).map(([key, tokens]) => ({ id: ++rowId, key, value: String(tokens) })),
    codexStalledMinutes: String(value.codexStalledMinutes),
    recentWindowHours: String(value.recentWindowHours),
    olderAfterDays: String(value.olderAfterDays),
    directorySessionLimit: String(value.directorySessionLimit),
    collapseInactiveDirectories: value.collapseInactiveDirectories,
  };
}
/** Numbers stay strings when they do not parse, so the server reports them as field errors. */
const numeric = (value: string) => /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value;
function toBody(draft: Draft) {
  return {
    machineLabel: draft.machineLabel,
    machineColor: draft.machineColor, machineIcon: draft.machineIcon,
    directoryFilters: { collapse: lines(draft.collapse), hide: lines(draft.hide) },
    contextWindows: Object.fromEntries(draft.windows.filter(row => row.key.trim() || row.value.trim()).map(row => [row.key.trim(), numeric(row.value)])),
    codexStalledMinutes: numeric(draft.codexStalledMinutes),
    recentWindowHours: numeric(draft.recentWindowHours),
    olderAfterDays: numeric(draft.olderAfterDays),
    directorySessionLimit: numeric(draft.directorySessionLimit),
    collapseInactiveDirectories: draft.collapseInactiveDirectories,
  };
}
const comparable = (draft: Draft) => JSON.stringify(toBody(draft));
const format = (template: string, values: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));

/** Localized message for a field error returned by the server. */
function fieldMessage(field: string, message: string): string {
  if (field === "codexStalledMinutes") return format(t.errInteger, { min: 1, max: 1440 });
  if (field === "recentWindowHours") return format(t.errInteger, { min: 1, max: 720 });
  if (field === "olderAfterDays") return format(t.errInteger, { min: 1, max: 365 });
  if (field === "directorySessionLimit") return format(t.errInteger, { min: 1, max: 50 });
  if (field === "collapseInactiveDirectories") return t.errBoolean;
  if (field === "machineLabel") return t.errLabel;
  if (field === "machineColor") return t.errColor;
  if (field === "machineIcon") return t.errIcon;
  if (field === "contextWindows") return t.errWindows;
  return message;
}

function Field({ id, label, hint, error, children, wide = false }: { id: string; label: string; hint?: ReactNode; error?: string; children: ReactNode; wide?: boolean }) {
  return <div className={`settings-field ${wide ? "is-wide" : ""} ${error ? "has-error" : ""}`}>
    <label htmlFor={id}>{label}</label>
    {children}
    {error ? <p className="settings-error" id={`${id}-error`}>{error}</p> : hint ? <p className="system-secondary settings-hint" id={`${id}-hint`}>{hint}</p> : null}
  </div>;
}

const swatchColor = (color: string) => color.startsWith("#") ? color : `var(--machine-${color})`;
const colorName = (color: string) => color.startsWith("#") ? color : t.colorNames[color] ?? color;
const swatchStyle = (color: string) => ({ "--swatch": swatchColor(color) }) as CSSProperties;

/** A short pick list; other presets and #rrggbb values from the config file still appear when set. */
const pickerColors: readonly string[] = ["blue", "teal", "purple", "orange", "pink"];

/** Same-size round swatches: "default" (empty value, assigned by the hub) and a few distinct colors. */
function ColorPicker({ id, label, value, auto, invalid, onChange }: { id: string; label: string; value: string; auto: string; invalid?: boolean; onChange: (value: string) => void }) {
  const options = value && !pickerColors.includes(value) ? [...pickerColors, value] : pickerColors;
  return <div id={id} className="color-picker" role="radiogroup" aria-label={label} aria-invalid={invalid || undefined}>
    <button type="button" role="radio" aria-checked={!value} aria-label={t.colorAuto} title={format(t.colorAutoTitle, { color: colorName(auto) })} className={`color-swatch is-auto ${value ? "" : "is-selected"}`} style={swatchStyle(auto)} onClick={() => onChange("")}><span aria-hidden="true" /></button>
    {options.map(color => <button key={color} type="button" role="radio" aria-checked={value === color} aria-label={colorName(color)} title={colorName(color)} className={`color-swatch ${value === color ? "is-selected" : ""}`} style={swatchStyle(color)} onClick={() => onChange(color)} />)}
  </div>;
}

/** Built-in SVG icons plus a free-text field for an emoji or up to 4 characters. */
function IconPicker({ id, label, value, fallback, invalid, onChange }: { id: string; label: string; value: string; fallback: string; invalid?: boolean; onChange: (value: string) => void }) {
  const effective = value.trim() || fallback;
  const builtIn = isBuiltInMachineIcon(effective);
  return <div id={id} className="icon-picker" role="group" aria-label={label}>
    {builtInMachineIcons.map(name => <button key={name} type="button" className={`icon-choice ${effective === name ? "is-selected" : ""}`} aria-pressed={effective === name} aria-label={t.iconNames[name]} title={t.iconNames[name]} onClick={() => onChange(name)}><Icon name={name} size={15} /></button>)}
    <input className={`settings-input icon-custom ${builtIn ? "" : "is-selected"}`} value={builtIn ? "" : value} placeholder={t.iconCustomPlaceholder} maxLength={16} spellCheck={false} aria-label={t.iconCustom} title={t.iconCustom} aria-invalid={invalid || undefined} onChange={event => onChange(event.target.value || fallback)} />
  </div>;
}

function ReadOnlyRow({ label, children, env }: { label: string; children: ReactNode; env?: string }) {
  return <div className="settings-readonly-row">
    <dt>{label}</dt>
    <dd>{children}{env ? <span className="settings-env">{format(t.envNote, { name: env })}</span> : null}</dd>
  </div>;
}

type PeerResult = { kind: "ok"; view: SettingsView } | { kind: "invalid"; fields: Record<string, string> } | { kind: "error"; message: string };

/** Sends one peer change (add, edit, enable/disable or delete) through PUT /api/system/settings. */
async function putPeer(peer: Record<string, unknown>): Promise<PeerResult> {
  try {
    const response = await fetch("/api/system/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ peers: [peer] }) });
    if (response.status === 400) {
      const body = await response.json() as SettingsErrorResponse;
      return { kind: "invalid", fields: body.fields ?? { peers: body.error } };
    }
    if (!response.ok) return { kind: "error", message: `${t.saveFailed} · HTTP ${response.status}` };
    return { kind: "ok", view: await response.json() as SettingsView };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : t.saveFailed };
  }
}

type PeerInput = "name" | "url" | "token" | "label" | "color" | "icon";
/** Maps server field errors (peers.<name>.<key>) to the inputs of a peer form, localized. */
function peerFieldErrors(fields: Record<string, string>): Partial<Record<PeerInput, string>> {
  const result: Partial<Record<PeerInput, string>> = {};
  for (const [field, message] of Object.entries(fields)) {
    const key = /\.(name|url|token|label|color|icon)$/.exec(field)?.[1] as PeerInput | undefined;
    if (key === "url") result.url ??= t.errPeerUrl;
    else if (key === "token") result.token ??= t.errPeerToken;
    else if (key === "label") result.label ??= t.errLabel;
    else if (key === "color") result.color ??= t.errColor;
    else if (key === "icon") result.icon ??= t.errIcon;
    else if (key === "name") result.name ??= /already exists/i.test(message) ? t.errPeerDuplicate : t.errPeerName;
    else result.name ??= message;
  }
  return result;
}

function localizedTestResult(result: PeerTestResult): string {
  if (result.ok) return t.peerTestOk;
  return { timeout: t.peerTestTimeout, refused: t.peerTestRefused, unauthorized: t.peerTestUnauthorized, bad_response: t.peerTestBadResponse, ok: t.peerTestOk }[result.category] ?? t.peerTestBadResponse;
}

/** Test-connection button; for a saved peer an empty token makes the server use the stored token. */
function TestButton({ url, token, name }: { url: string; token: string; name?: string }) {
  const [state, setState] = useState<TestState>({ kind: "idle" });
  useEffect(() => setState({ kind: "idle" }), [url, token]);
  const test = async () => {
    setState({ kind: "testing" });
    try {
      const response = await fetch("/api/system/peers/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: url.trim(), token, name }) });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        setState({ kind: "done", result: { ok: false, category: "bad_response", raw: body.error ?? `HTTP ${response.status}` } });
        return;
      }
      setState({ kind: "done", result: await response.json() as PeerTestResult });
    } catch (error) { setState({ kind: "done", result: { ok: false, category: "refused", raw: error instanceof Error ? error.message : "" } }); }
  };
  const result = state.kind === "done" ? state.result : undefined;
  return <span className="peer-test">
    <button type="button" className="text-button" disabled={state.kind === "testing" || !url.trim()} title={url.trim() ? undefined : t.peerTestNeedsUrl} onClick={() => void test()}>
      {state.kind === "testing" ? t.peerTesting : t.peerTestBtn}
    </button>
    <span className={`peer-test-result ${result ? result.ok ? "is-ok" : "is-error" : ""}`} role="status" aria-live="polite" title={result?.raw}>{result ? localizedTestResult(result) : ""}</span>
  </span>;
}

const emptyAdd = { name: "", url: "", token: "", label: "", color: "", icon: "server" };

function AddPeerForm({ onSaved }: { onSaved: (view: SettingsView) => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(emptyAdd);
  const [errors, setErrors] = useState<Partial<Record<PeerInput, string>>>({});
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const close = () => { setDraft(emptyAdd); setErrors({}); setMessage(""); setOpen(false); };
  const submit = async () => {
    setSaving(true);
    const result = await putPeer({ _action: "add", name: draft.name.trim(), url: draft.url.trim(), token: draft.token.trim(), ...(draft.label.trim() ? { label: draft.label.trim() } : {}), ...(draft.color.trim() ? { color: draft.color.trim() } : {}), icon: draft.icon });
    setSaving(false);
    if (result.kind === "ok") { onSaved(result.view); close(); return; }
    if (result.kind === "invalid") { setErrors(peerFieldErrors(result.fields)); setMessage(t.invalid); }
    else { setErrors({}); setMessage(result.message); }
  };
  if (!open) return <button type="button" className="text-button settings-add" onClick={() => setOpen(true)}>+ {t.addPeer}</button>;
  const input = (key: PeerInput, label: string, hint: string | undefined, props: Record<string, unknown> = {}) =>
    <Field id={`peer-add-${key}`} label={label} hint={hint} error={errors[key]}>
      <input id={`peer-add-${key}`} className="settings-input" value={draft[key]} maxLength={key === "url" || key === "token" ? 500 : 100} aria-invalid={Boolean(errors[key])} aria-describedby={errors[key] ? `peer-add-${key}-error` : hint ? `peer-add-${key}-hint` : undefined} spellCheck={false} onChange={event => setDraft(value => ({ ...value, [key]: event.target.value }))} {...props} />
    </Field>;
  return <form className="peer-form" noValidate aria-label={t.addPeer} onSubmit={event => { event.preventDefault(); if (!saving) void submit(); }}>
    <fieldset disabled={saving}>
      <div className="settings-grid">
        {input("name", t.peerName, t.peerNameHint, { autoFocus: true })}
        {input("url", t.peerUrl, t.peerUrlHint, { placeholder: "http://192.168.1.20:4711", inputMode: "url" })}
        {input("token", t.peerToken, t.peerTokenHint, { type: "password", autoComplete: "new-password" })}
        {input("label", t.peerLabel, undefined)}
        <Field id="peer-add-color" label={t.machineColor} hint={t.machineColorHint} error={errors.color}>
          <ColorPicker id="peer-add-color" label={t.machineColor} value={draft.color} auto={defaultMachineColor(draft.name.trim())} invalid={Boolean(errors.color)} onChange={color => setDraft(value => ({ ...value, color }))} />
        </Field>
        <Field id="peer-add-icon" label={t.machineIcon} hint={t.machineIconHint} error={errors.icon}>
          <IconPicker id="peer-add-icon" label={t.machineIcon} value={draft.icon} fallback="server" invalid={Boolean(errors.icon)} onChange={icon => setDraft(value => ({ ...value, icon }))} />
        </Field>
      </div>
      <div className="settings-actions">
        <button type="submit" className="settings-save">{saving ? t.saving : t.peerAdd}</button>
        <button type="button" className="text-button" onClick={close}>{t.peerCancel}</button>
        <TestButton url={draft.url} token={draft.token} />
        <span className="settings-status is-error" role="status" aria-live="polite">{message}</span>
      </div>
    </fieldset>
  </form>;
}

function PeerRow({ peer, readOnly, onSaved }: { peer: PeerSettingsEntry; readOnly: boolean; onSaved: (view: SettingsView) => void }) {
  const [mode, setMode] = useState<"view" | "edit" | "delete">("view");
  const [draft, setDraft] = useState({ url: peer.url, token: "", label: peer.label, color: peer.color, icon: peer.icon });
  const [errors, setErrors] = useState<Partial<Record<PeerInput, string>>>({});
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const id = `peer-${peer.name.replace(/[^\w-]/g, "_")}`;
  const displayName = machineDisplayName({ name: peer.name, label: peer.label, online: peer.enabled });
  const run = async (change: Record<string, unknown>, done: () => void) => {
    setSaving(true);
    setMessage("");
    const result = await putPeer({ name: peer.name, ...change });
    setSaving(false);
    if (result.kind === "ok") { setErrors({}); done(); onSaved(result.view); return; }
    if (result.kind === "invalid") { setErrors(peerFieldErrors(result.fields)); setMessage(t.invalid); }
    else setMessage(result.message);
  };
  const edit = () => { setDraft({ url: peer.url, token: "", label: peer.label, color: peer.color, icon: peer.icon }); setErrors({}); setMessage(""); setMode("edit"); };
  const save = () => {
    const change: Record<string, unknown> = { label: draft.label.trim(), color: draft.color.trim(), icon: draft.icon };
    if (draft.url.trim() !== peer.url) change.url = draft.url.trim();
    if (draft.token.trim()) change.token = draft.token.trim();
    void run(change, () => setMode("view"));
  };
  const heading = <div className="peer-row-main">
    <div className="peer-row-title">
      <strong>{displayName}</strong>
      {peer.label ? <code className="system-secondary">{peer.name}</code> : null}
      {peer.enabled ? null : <span className="peer-badge">{t.peerDisabled}</span>}
    </div>
    <div className="peer-row-meta system-secondary">
      <code title={peer.url}>{peer.url}</code>
      <span>{t.peerToken} · {peer.tokenSet ? t.peerTokenSet : t.peerTokenUnset}</span>
    </div>
  </div>;
  if (mode === "delete") return <div className="peer-row is-confirm" role="group" aria-labelledby={`${id}-confirm`}>
    <p id={`${id}-confirm`}>{format(t.peerDeleteConfirm, { name: peer.label ? `${displayName} (${peer.name})` : displayName })}</p>
    <div className="peer-row-actions">
      <button type="button" className="settings-save is-danger" disabled={saving} onClick={() => void run({ _action: "delete" }, () => setMode("view"))}>{saving ? t.saving : t.peerDeleteConfirmOk}</button>
      <button type="button" className="text-button" disabled={saving} onClick={() => setMode("view")}>{t.peerDeleteCancel}</button>
      <span className="settings-status is-error" role="status">{message}</span>
    </div>
  </div>;
  if (mode === "edit") return <form className="peer-row peer-form" noValidate aria-label={`${t.peerEdit} ${peer.name}`} onSubmit={event => { event.preventDefault(); if (!saving) save(); }}>
    <fieldset disabled={saving}>
      {heading}
      <p className="system-secondary settings-hint">{t.peerRenameNote}</p>
      <div className="settings-grid">
        <Field id={`${id}-url`} label={t.peerUrl} hint={t.peerUrlHint} error={errors.url}>
          <input id={`${id}-url`} className="settings-input" value={draft.url} maxLength={500} spellCheck={false} inputMode="url" aria-invalid={Boolean(errors.url)} onChange={event => setDraft(value => ({ ...value, url: event.target.value }))} />
        </Field>
        <Field id={`${id}-token`} label={`${t.peerToken} · ${peer.tokenSet ? t.peerTokenSet : t.peerTokenUnset}`} hint={t.peerTokenPlaceholder} error={errors.token}>
          <input id={`${id}-token`} className="settings-input" type="password" autoComplete="new-password" value={draft.token} maxLength={500} placeholder={t.peerTokenPlaceholder} aria-invalid={Boolean(errors.token)} onChange={event => setDraft(value => ({ ...value, token: event.target.value }))} />
        </Field>
        <Field id={`${id}-label`} label={t.peerLabel} error={errors.label}>
          <input id={`${id}-label`} className="settings-input" value={draft.label} maxLength={100} aria-invalid={Boolean(errors.label)} onChange={event => setDraft(value => ({ ...value, label: event.target.value }))} />
        </Field>
        <Field id={`${id}-color`} label={t.machineColor} hint={t.machineColorHint} error={errors.color}>
          <ColorPicker id={`${id}-color`} label={t.machineColor} value={draft.color} auto={defaultMachineColor(peer.name)} invalid={Boolean(errors.color)} onChange={color => setDraft(value => ({ ...value, color }))} />
        </Field>
        <Field id={`${id}-icon`} label={t.machineIcon} hint={t.machineIconHint} error={errors.icon}>
          <IconPicker id={`${id}-icon`} label={t.machineIcon} value={draft.icon} fallback="server" invalid={Boolean(errors.icon)} onChange={icon => setDraft(value => ({ ...value, icon }))} />
        </Field>
      </div>
      <div className="settings-actions">
        <button type="submit" className="settings-save">{saving ? t.saving : t.peerSave}</button>
        <button type="button" className="text-button" onClick={() => setMode("view")}>{t.peerCancel}</button>
        <TestButton url={draft.url} token={draft.token} name={peer.name} />
        <span className="settings-status is-error" role="status" aria-live="polite">{errors.name ?? message}</span>
      </div>
    </fieldset>
  </form>;
  return <div className="peer-row">
    {heading}
    {readOnly ? null : <div className="peer-row-actions">
      <TestButton url={peer.url} token="" name={peer.name} />
      <button type="button" className="text-button" disabled={saving} onClick={() => void run({ enabled: !peer.enabled }, () => {})}>{peer.enabled ? t.peerDisable : t.peerEnable}</button>
      <button type="button" className="text-button" disabled={saving} onClick={edit}>{t.peerEdit}</button>
      <button type="button" className="text-button is-danger" disabled={saving} onClick={() => { setMessage(""); setMode("delete"); }}>{t.peerDelete}</button>
      {message ? <span className="settings-status is-error" role="status">{message}</span> : null}
    </div>}
  </div>;
}

function PeerSection({ view, onSaved }: { view: SettingsView; onSaved: (view: SettingsView) => void }) {
  const envName = view.envOverrides.peers;
  const readOnly = Boolean(envName) || !view.writable;
  return <section className="system-section" aria-labelledby="settings-peers-heading">
    <div className="system-section-heading"><h2 id="settings-peers-heading">{t.peers}</h2></div>
    <p className="system-secondary system-note">{envName ? format(t.envNote, { name: envName }) : view.writable ? t.editableHint : t.noConfigFile}</p>
    <div className="peer-list">
      {view.peers.length ? view.peers.map(peer => <PeerRow key={peer.name} peer={peer} readOnly={readOnly} onSaved={onSaved} />) : <p className="system-secondary">{t.noPeers}</p>}
    </div>
    {readOnly ? null : <AddPeerForm onSaved={onSaved} />}
  </section>;
}

export function SettingsPanel({ view, onSaved }: { view: SettingsView; onSaved: (view: SettingsView) => void }) {
  const [draft, setDraft] = useState(() => toDraft(view));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(savedTimer.current), []);
  const dirty = comparable(draft) !== comparable(toDraft(view));
  const editable = view.writable;
  const env = view.envOverrides;
  const update = (patch: Partial<Draft>) => { setDraft(value => ({ ...value, ...patch })); if (save.kind === "saved") setSave({ kind: "idle" }); };
  const setWindow = (id: number, patch: Partial<WindowRow>) => update({ windows: draft.windows.map(row => row.id === id ? { ...row, ...patch } : row) });
  const reset = () => { setDraft(toDraft(view)); setErrors({}); setSave({ kind: "idle" }); };
  const submit = async () => {
    const keys = draft.windows.map(row => row.key.trim()).filter(Boolean);
    if (new Set(keys).size !== keys.length) { setErrors({ contextWindows: t.errDuplicate }); setSave({ kind: "error", message: t.invalid }); return; }
    setSave({ kind: "saving" });
    try {
      const response = await fetch("/api/system/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(toBody(draft)) });
      if (response.status === 400) {
        const body = await response.json() as SettingsErrorResponse;
        const fields = body.fields ?? {};
        setErrors(Object.fromEntries(Object.entries(fields).map(([field, message]) => [field, fieldMessage(field, message)])));
        setSave({ kind: "error", message: Object.keys(fields).every(field => field in fieldIds) ? t.invalid : `${t.saveFailed} · ${Object.values(fields).join("; ") || body.error}` });
        return;
      }
      if (!response.ok) throw new Error(`${t.saveFailed} · HTTP ${response.status}`);
      const next = await response.json() as SettingsView;
      setErrors({});
      setDraft(toDraft(next));
      onSaved(next);
      setSave({ kind: "saved" });
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSave(value => value.kind === "saved" ? { kind: "idle" } : value), 4000);
    } catch (error) {
      setSave({ kind: "error", message: error instanceof Error ? error.message : t.saveFailed });
    }
  };
  const fieldIds: Record<string, true> = { machineLabel: true, machineColor: true, machineIcon: true, contextWindows: true, codexStalledMinutes: true, recentWindowHours: true, olderAfterDays: true, directorySessionLimit: true, collapseInactiveDirectories: true, "directoryFilters.collapse": true, "directoryFilters.hide": true };
  const describedBy = (id: string, field: string) => errors[field] ? `${id}-error` : `${id}-hint`;
  const readOnly = view.readOnly;
  const localMachine = { name: readOnly.machine, label: draft.machineLabel, online: true };
  const localMachineDisplayName = machineDisplayName(localMachine);
  return <div className="system-stack settings-panel">
    <section className="system-section" aria-labelledby="settings-editable">
      <div className="system-section-heading"><h2 id="settings-editable">{t.editable}</h2>{dirty ? <span className="settings-dirty">{t.unsaved}</span> : null}</div>
      <p className="system-secondary system-note">{editable ? t.editableHint : t.noConfigFile}</p>
      <form className="settings-form" noValidate onSubmit={event => { event.preventDefault(); if (dirty && editable && save.kind !== "saving") void submit(); }}>
        <fieldset disabled={!editable || save.kind === "saving"}>
          <div className="settings-grid">
            <Field id="settings-machine-label" label={t.machineLabel} hint={format(t.machineLabelHint, { name: readOnly.machine })} error={errors.machineLabel}>
              <input id="settings-machine-label" className="settings-input" value={draft.machineLabel} placeholder={readOnly.machine} maxLength={200} aria-invalid={Boolean(errors.machineLabel)} aria-describedby={describedBy("settings-machine-label", "machineLabel")} onChange={event => update({ machineLabel: event.target.value })} />
            </Field>
            <Field id="settings-machine-color" label={t.machineColor} hint={t.machineColorHint} error={errors.machineColor}>
              <ColorPicker id="settings-machine-color" label={t.machineColor} value={draft.machineColor} auto={defaultMachineColor(readOnly.machine, true)} invalid={Boolean(errors.machineColor)} onChange={machineColor => update({ machineColor })} />
            </Field>
            <Field id="settings-machine-icon" label={t.machineIcon} hint={t.machineIconHint} error={errors.machineIcon}>
              <IconPicker id="settings-machine-icon" label={t.machineIcon} value={draft.machineIcon} fallback={readOnly.device ?? "desktop"} invalid={Boolean(errors.machineIcon)} onChange={machineIcon => update({ machineIcon })} />
            </Field>
            <Field id="settings-stalled" label={t.stalled} hint={t.stalledHint} error={errors.codexStalledMinutes}>
              <span className="settings-number"><input id="settings-stalled" className="settings-input" type="number" inputMode="numeric" min={1} max={1440} step={1} value={draft.codexStalledMinutes} aria-invalid={Boolean(errors.codexStalledMinutes)} aria-describedby={describedBy("settings-stalled", "codexStalledMinutes")} onChange={event => update({ codexStalledMinutes: event.target.value })} /><span>{t.minutesSuffix}</span></span>
            </Field>
            <Field id="settings-recent" label={t.recentWindow} hint={t.recentWindowHint} error={errors.recentWindowHours}>
              <span className="settings-number"><input id="settings-recent" className="settings-input" type="number" inputMode="numeric" min={1} max={720} step={1} value={draft.recentWindowHours} aria-invalid={Boolean(errors.recentWindowHours)} aria-describedby={describedBy("settings-recent", "recentWindowHours")} onChange={event => update({ recentWindowHours: event.target.value })} /><span>{t.hoursSuffix}</span></span>
            </Field>
            <Field id="settings-older" label={t.olderAfterDays} hint={t.olderAfterDaysHint} error={errors.olderAfterDays}>
              <span className="settings-number"><input id="settings-older" className="settings-input" type="number" inputMode="numeric" min={1} max={365} step={1} value={draft.olderAfterDays} aria-invalid={Boolean(errors.olderAfterDays)} aria-describedby={describedBy("settings-older", "olderAfterDays")} onChange={event => update({ olderAfterDays: event.target.value })} /><span>{t.daysSuffix}</span></span>
            </Field>
            <Field id="settings-directory-limit" label={t.directorySessionLimit} hint={t.directorySessionLimitHint} error={errors.directorySessionLimit}>
              <span className="settings-number"><input id="settings-directory-limit" className="settings-input" type="number" inputMode="numeric" min={1} max={50} step={1} value={draft.directorySessionLimit} aria-invalid={Boolean(errors.directorySessionLimit)} aria-describedby={describedBy("settings-directory-limit", "directorySessionLimit")} onChange={event => update({ directorySessionLimit: event.target.value })} /></span>
            </Field>
            <Field id="settings-collapse-inactive" label={t.inactiveDirectories} hint={t.collapseInactiveDirectoriesHint} error={errors.collapseInactiveDirectories}>
              <label className="settings-checkbox"><input id="settings-collapse-inactive" type="checkbox" aria-label={t.collapseInactiveDirectories} checked={draft.collapseInactiveDirectories} aria-invalid={Boolean(errors.collapseInactiveDirectories)} aria-describedby={describedBy("settings-collapse-inactive", "collapseInactiveDirectories")} onChange={event => update({ collapseInactiveDirectories: event.target.checked })} /><span>{t.collapseByDefault}</span></label>
            </Field>
          </div>
          <div className="settings-grid settings-grid-two">
            <Field id="settings-collapse" label={t.collapse} hint={t.collapseHint} error={errors["directoryFilters.collapse"]}>
              <textarea id="settings-collapse" className="settings-input settings-textarea" rows={4} spellCheck={false} value={draft.collapse} placeholder="**/tmp/**" aria-invalid={Boolean(errors["directoryFilters.collapse"])} aria-describedby={describedBy("settings-collapse", "directoryFilters.collapse")} onChange={event => update({ collapse: event.target.value })} />
            </Field>
            <Field id="settings-hide" label={t.hide} hint={t.hideHint} error={errors["directoryFilters.hide"]}>
              <textarea id="settings-hide" className="settings-input settings-textarea" rows={4} spellCheck={false} value={draft.hide} placeholder="**/private/**" aria-invalid={Boolean(errors["directoryFilters.hide"])} aria-describedby={describedBy("settings-hide", "directoryFilters.hide")} onChange={event => update({ hide: event.target.value })} />
            </Field>
          </div>
          <div className={`settings-group ${errors.contextWindows ? "has-error" : ""}`} role="group" aria-labelledby="settings-windows-title" aria-describedby="settings-windows-note">
            <h3 id="settings-windows-title">{t.contextWindows}</h3>
            {draft.windows.length ? <div className="settings-windows">
              <div className="settings-window-head" aria-hidden="true"><span>{t.modelKey}</span><span>{t.tokens}</span><span /></div>
              {draft.windows.map((row, index) => <div className="settings-window-row" key={row.id}>
                <input className="settings-input mono" aria-label={`${t.modelKey} ${index + 1}`} value={row.key} spellCheck={false} aria-invalid={Boolean(errors.contextWindows)} onChange={event => setWindow(row.id, { key: event.target.value })} />
                <input className="settings-input mono" aria-label={`${t.tokens} ${index + 1}`} type="number" inputMode="numeric" min={1} step={1} value={row.value} aria-invalid={Boolean(errors.contextWindows)} onChange={event => setWindow(row.id, { value: event.target.value })} />
                <button type="button" className="settings-icon-button" aria-label={format(t.removeWindow, { key: row.key || String(index + 1) })} title={format(t.removeWindow, { key: row.key || String(index + 1) })} onClick={() => update({ windows: draft.windows.filter(item => item.id !== row.id) })}><Icon name="x" size={14} /></button>
              </div>)}
            </div> : <p className="system-secondary">{t.noWindows}</p>}
            {errors.contextWindows ? <p className="settings-error" id="settings-windows-note">{errors.contextWindows}</p> : <p className="system-secondary settings-hint" id="settings-windows-note">{t.contextWindowsHint}</p>}
            <button type="button" className="text-button settings-add" onClick={() => update({ windows: [...draft.windows, { id: ++rowId, key: "", value: "" }] })}>+ {t.addWindow}</button>
          </div>
          <div className="settings-actions">
            <button type="submit" className="settings-save" disabled={!dirty || save.kind === "saving"}>{save.kind === "saving" ? t.saving : t.save}</button>
            <button type="button" className="text-button" disabled={!dirty || save.kind === "saving"} onClick={reset}>{t.reset}</button>
            <span className={`settings-status ${save.kind === "error" ? "is-error" : ""}`} role="status" aria-live="polite">{save.kind === "saved" ? <><Icon name="check" size={13} />{t.saved}</> : save.kind === "error" ? save.message : ""}</span>
          </div>
        </fieldset>
      </form>
    </section>

    <PeerSection view={view} onSaved={onSaved} />

    <section className="system-section" aria-labelledby="settings-readonly">
      <div className="system-section-heading"><h2 id="settings-readonly">{t.readOnly}</h2></div>
      <p className="system-secondary system-note">{t.restartNote}</p>
      <dl className="settings-readonly">
        <ReadOnlyRow label={t.configFile}><code>{view.path ?? "—"}</code></ReadOnlyRow>
        <ReadOnlyRow label={t.machine} env={env.machine}>
          <strong>{localMachineDisplayName}</strong>
          {readOnly.hostname && readOnly.hostname !== localMachineDisplayName ? <span className="system-secondary">{readOnly.hostname}</span> : null}
          <code>{readOnly.machine}</code>
        </ReadOnlyRow>
        <ReadOnlyRow label={t.port} env={env.port}><code>{readOnly.port}</code></ReadOnlyRow>
        <ReadOnlyRow label={t.database} env={env.database}><code>{readOnly.database}</code></ReadOnlyRow>
        <ReadOnlyRow label={t.ringSize} env={env.ringSize}><code>{readOnly.ringSize}</code></ReadOnlyRow>
        <ReadOnlyRow label={t.logRetention}><code>{readOnly.logRetention}</code></ReadOnlyRow>
        <ReadOnlyRow label={t.mcpCallRetention}><code>{readOnly.mcpCallRetention}</code></ReadOnlyRow>
        <ReadOnlyRow label={t.lanListen} env={env["lan.listen"]}>{readOnly.lan ? <code>{readOnly.lan.listen}</code> : t.lanOff}</ReadOnlyRow>
        {readOnly.lan ? <ReadOnlyRow label={t.lanToken} env={env["lan.token"]}>{readOnly.lan.tokenSet ? t.tokenSet : t.tokenUnset}</ReadOnlyRow> : null}
        <ReadOnlyRow label={t.sources} env={env.sources ?? env.fake}>{readOnly.sources.length ? readOnly.sources.map(name => <code key={name}>{name}</code>) : t.noSources}</ReadOnlyRow>
        <ReadOnlyRow label={t.webRoot} env={env.webRoot}><code>{readOnly.webRoot}</code></ReadOnlyRow>
      </dl>
    </section>
  </div>;
}

export function SettingsLocalOnly() {
  return <section className="system-section settings-local-only"><p>{t.localOnly}</p></section>;
}
