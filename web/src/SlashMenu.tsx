import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import type { RefObject } from "react";
import { createPortal } from "react-dom";
import { api, controlApi } from "./data";
import { useComposerCommands } from "./composerCatalog";
import { absolutePath, filterCommands, fuzzyPositions, sortSuggestions, type SlashTrigger, type Suggestion } from "./composerSuggestions";
import { attachmentText as a } from "./strings";
import { useComposerPopover } from "./ComposerPopover";

export interface SlashMenuHandle { keyDown: (key: string) => boolean }

export const SlashMenu = forwardRef<SlashMenuHandle, {
  trigger: SlashTrigger; kind: string; cwd: string; sessionId?: string; listId: string;
  anchor: RefObject<HTMLFormElement | null>;
  input: RefObject<HTMLTextAreaElement | null>; value: string;
  onSelect: (suggestion: Suggestion, completeOnly: boolean) => void; onClose: () => void; onActive: (id?: string) => void;
}>(function SlashMenu({ trigger, kind, cwd, sessionId, listId, onSelect, onClose, onActive, anchor, input, value }, ref) {
  const { value: commands = [], error: commandError } = useComposerCommands(kind, cwd, sessionId);
  const [files, setFiles] = useState<Suggestion[]>([]);
  const [selected, setSelected] = useState<number>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const style = useComposerPopover(anchor, true, input, value, trigger.caret);
  const rows = sortSuggestions([...filterCommands(commands, trigger), ...files], trigger.query);
  useEffect(() => {
    const controller = new AbortController();
    setFiles([]); setSelected(undefined); setError("");
    const query = trigger.query;
    if (trigger.prefix === "$" || !/[\\/.]|^[a-z]:/i.test(query)) { setLoading(false); return; }
    setLoading(true);
    const timer = setTimeout(() => {
      const request = absolutePath(query)
        ? controlApi<{ exists: boolean; absolute: string; outsideCwd: boolean }>("/api/paths/stat", {
          method: "POST", signal: controller.signal, body: JSON.stringify({ path: query, cwd: cwd || undefined }),
        }).then(result => result.exists ? [{ name: result.absolute, path: result.absolute, description: result.absolute,
          group: "file" as const, source: result.outsideCwd ? "external" as const : "file" as const }] : [])
        : cwd ? api<{ path: string; relative: string; kind: string }[]>(`/api/files/search?${new URLSearchParams({ cwd, q: query, limit: "50" })}`, controller.signal)
          .then(values => values.map(file => ({ name: file.relative, path: file.path, description: file.path, group: "file" as const, source: "file" as const })))
          : Promise.resolve([]);
      void request.then(values => { if (!controller.signal.aborted) setFiles(values); }).catch(error => {
        if (!controller.signal.aborted) setError(error.message);
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 120);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [trigger.query, trigger.prefix, cwd]);
  const exact = rows.findIndex(row => row.name.toLowerCase() === trigger.query.toLowerCase());
  const index = Math.min(selected ?? Math.max(0, exact), Math.max(0, rows.length - 1));
  useEffect(() => {
    onActive(rows.length ? `${id}-${index}` : undefined);
    const element = list.current;
    const option = element?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (element && option) {
      const bounds = element.getBoundingClientRect(), rect = option.getBoundingClientRect();
      if (rect.top < bounds.top) element.scrollTop += rect.top - bounds.top;
      else if (rect.bottom > bounds.bottom) element.scrollTop += rect.bottom - bounds.bottom;
    }
  }, [index, rows.length, id, onActive]);
  useImperativeHandle(ref, () => ({ keyDown(key) {
    if (key === "Escape") { onClose(); return true; }
    if ((key === "ArrowDown" || key === "ArrowUp") && rows.length) {
      setSelected((index + (key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length); return true;
    }
    if ((key === "Home" || key === "End") && rows.length) { setSelected(key === "Home" ? 0 : rows.length - 1); return true; }
    const accept = key === "Tab" || key === "Enter" && (trigger.prefix !== "/" || selected !== undefined || exact >= 0);
    if (accept && rows.length) { onSelect(rows[index], key === "Tab"); return true; }
    return false;
  } }));
  return createPortal(<div className="slash-menu" style={style} ref={list} id={listId} role="listbox" aria-label={a.suggestions}>
    {rows.map((row, position) => {
      const matches = fuzzyPositions(row.name, trigger.query.replace(/^\.\//, "")) ?? [];
      return <div key={`${row.group}-${row.source}-${row.path ?? row.name}`}>
      {position === 0 || rows[position - 1].source !== row.source ? <div className="slash-group">{a[row.source]}</div> : null}
      <div role="option" id={`${id}-${position}`} aria-selected={position === index} className="slash-option"
        onMouseDown={event => event.preventDefault()} onMouseMove={event => { if (event.movementX || event.movementY) setSelected(position); }} onClick={() => onSelect(row, false)}>
        <div className="slash-name"><span>{[...row.name].map((character, offset) => <span key={offset} className={matches.includes(offset) ? "slash-match" : undefined}>{character}</span>)}</span>
          {row.args ? <small>{row.args}</small> : null}</div>
        <span className="slash-source">{a[row.source]}</span><span className="slash-description">{row.description}</span>
      </div>
    </div>;
    })}
    {!rows.length ? <div className="slash-empty" role="status">{error || commandError || (loading ? a.searching : a.noMatches)}</div> : null}
  </div>, document.body);
});
