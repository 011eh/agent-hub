/** Name widths include the 5px gap after the icon. Measurements always reserve bold text. */
export function machineTabLayout(
  names: number[],
  available: number,
  selected: number,
  previous: ReadonlySet<number>,
): { widths: number[]; collapsed: Set<number> } {
  const hysteresis = 6;
  const minimum = (index: number) => Math.min(names[index]!, 45);
  const collapsed = new Set([...previous].filter(index => index > 0 && index < names.length));
  if (selected > 0 && available >= minimum(selected) + hysteresis) collapsed.delete(selected);
  const allocate = (budget = available) => {
    const widths = names.map(() => 0);
    let remaining = Math.max(0, budget);
    if (selected > 0 && !collapsed.has(selected)) {
      widths[selected] = Math.min(names[selected]!, remaining);
      remaining -= widths[selected]!;
    }
    // Water filling leaves short names at their natural width and gives longer ones an equal cap.
    const others = names.map((_, index) => index).filter(index => index > 0 && index !== selected && !collapsed.has(index))
      .sort((a, b) => names[a]! - names[b]!);
    others.forEach((index, position) => {
      widths[index] = Math.min(names[index]!, remaining / (others.length - position));
      remaining -= widths[index]!;
    });
    return widths;
  };
  let widths = allocate();
  const unreadable = () => names.map((_, index) => index).filter(index => index > 0 && !collapsed.has(index) && widths[index]! < minimum(index) - 0.01);
  let narrow = unreadable();
  while (narrow.length) {
    // Preserve the selected name until every unselected name has collapsed.
    const index = narrow.filter(index => index !== selected).at(-1) ?? selected;
    collapsed.add(index);
    widths = allocate();
    narrow = unreadable();
  }
  const candidates = [...collapsed].sort((a, b) => a - b);
  for (const index of candidates) {
    if (selected > 0 && collapsed.has(selected)) break;
    collapsed.delete(index);
    const expanded = allocate(available - hysteresis);
    // Six pixels of headroom keep a label from flickering at its collapse boundary.
    const fits = expanded.every((width, item) => item === 0 || collapsed.has(item) || width >= minimum(item) - 0.01);
    if (fits) widths = allocate();
    else collapsed.add(index);
  }
  return { widths, collapsed };
}
