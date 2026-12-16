import { useEffect, useRef, useState, type KeyboardEvent } from "react";

export type BoardLayout = { cols: number; rows: number };
export const layoutMax = 4;

type Copy = { layout: string; auto: string; colUnit: string; rowUnit: string };

const cells = Array.from({ length: layoutMax * layoutMax }, (_, i) => ({ cols: (i % layoutMax) + 1, rows: Math.floor(i / layoutMax) + 1 }));

/** Mini grid glyph: filled squares mirror the chosen layout, or all four corners in auto. */
function Glyph({ cols, rows }: { cols: number; rows: number }) {
  const size = 3, gap = 1.5;
  return <svg className="board-layout-glyph" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
    {cells.map(cell => <rect key={`${cell.cols}-${cell.rows}`} x={(cell.cols - 1) * (size + gap)} y={(cell.rows - 1) * (size + gap)} width={size} height={size} rx=".6"
      className={cell.cols <= cols && cell.rows <= rows ? "on" : undefined} />)}
  </svg>;
}

/**
 * Trigger plus a 4 x 4 hover grid: moving over a cell previews columns x rows, a click or Enter commits.
 * "Auto" sits beside the grid. Arrow keys move between cells, Escape closes and returns focus to the trigger.
 */
export function BoardLayoutPicker({ layout, onChange, copy }: { layout: BoardLayout; onChange: (next: BoardLayout) => void; copy: Copy }) {
  const auto = layout.cols === 0;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<BoardLayout>({ cols: 1, rows: 1 });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const focusCell = (next: BoardLayout) => {
    setActive(next);
    root.current?.querySelector<HTMLButtonElement>(`[data-cell="${next.cols}-${next.rows}"]`)?.focus();
  };
  const close = (restoreFocus: boolean) => { setOpen(false); if (restoreFocus) trigger.current?.focus(); };
  const commit = (next: BoardLayout) => { onChange(next); close(true); };

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const toggle = () => {
    if (open) return close(false);
    const start = auto ? { cols: 2, rows: layout.rows } : layout;
    setActive(start);
    setOpen(true);
    // The cell exists after this render; focus it so the arrow keys work at once.
    requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>(`[data-cell="${start.cols}-${start.rows}"]`)?.focus());
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); return; }
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!step || !(event.target as HTMLElement).dataset.cell) return;
    event.preventDefault();
    focusCell({ cols: Math.min(layoutMax, Math.max(1, active.cols + step[0])), rows: Math.min(layoutMax, Math.max(1, active.rows + step[1])) });
  };

  const preview = open ? active : auto ? undefined : layout;
  const label = auto ? copy.auto : `${layout.cols}×${layout.rows}`;
  return <div className="board-layout" ref={root} onKeyDown={onKeyDown}>
    <button type="button" ref={trigger} className="board-layout-trigger" aria-haspopup="true" aria-expanded={open} aria-label={`${copy.layout}: ${auto ? copy.auto : `${layout.cols} ${copy.colUnit} × ${layout.rows} ${copy.rowUnit}`}`}
      title={copy.layout} onClick={toggle}>
      <Glyph cols={auto ? layoutMax : layout.cols} rows={auto ? layoutMax : layout.rows} />{label}
    </button>
    {open && <div className="board-layout-pop" role="group" aria-label={copy.layout}>
      <div className="board-layout-grid">
        {cells.map(cell => <button key={`${cell.cols}-${cell.rows}`} type="button" data-cell={`${cell.cols}-${cell.rows}`} tabIndex={active.cols === cell.cols && active.rows === cell.rows ? 0 : -1}
          className={preview && cell.cols <= preview.cols && cell.rows <= preview.rows ? "on" : undefined}
          aria-label={`${cell.cols} ${copy.colUnit} × ${cell.rows} ${copy.rowUnit}`} aria-pressed={!auto && layout.cols === cell.cols && layout.rows === cell.rows}
          onPointerEnter={() => setActive(cell)} onClick={() => commit(cell)} />)}
      </div>
      <div className="board-layout-foot">
        <span aria-live="polite">{active.cols} {copy.colUnit} × {active.rows} {copy.rowUnit}</span>
        <button type="button" className="board-layout-auto" aria-pressed={auto} onClick={() => commit({ cols: 0, rows: layout.rows })}>{copy.auto}</button>
      </div>
    </div>}
  </div>;
}
