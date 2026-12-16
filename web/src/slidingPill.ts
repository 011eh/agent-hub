/** Gives segmented controls a highlight that slides to the selected button.
 *  The pill is a ::before drawn by motion.css from the custom properties set here, so the
 *  components keep their own selected-state markup (.selected, aria-pressed or aria-checked). */
const groups = ".view-switch, .theme-switch, .segmented, .board-scope";
const selected = "button.selected, button[aria-pressed=true], button[aria-checked=true]";
const attached = new WeakSet<HTMLElement>();

function place(group: HTMLElement) {
  const target = group.querySelector<HTMLElement>(selected);
  if (!target || !group.offsetWidth) {
    group.dataset.pill = "off";
    return;
  }
  // offset* ignores transforms, so the press-scale on a button does not skew the pill.
  group.style.setProperty("--pill-x", target.offsetLeft + "px");
  group.style.setProperty("--pill-y", target.offsetTop + "px");
  group.style.setProperty("--pill-w", target.offsetWidth + "px");
  group.style.setProperty("--pill-h", target.offsetHeight + "px");
  group.dataset.pill = "on";
}

function attach(group: HTMLElement) {
  if (attached.has(group)) return;
  attached.add(group);
  place(group);
  // Enable the transition only after the first placement, so a new control never slides in from the corner.
  requestAnimationFrame(() => requestAnimationFrame(() => { group.dataset.pillReady = ""; }));
  const update = () => place(group);
  new MutationObserver(update).observe(group, {
    subtree: true, childList: true, attributes: true, attributeFilter: ["class", "aria-pressed", "aria-checked"],
  });
  new ResizeObserver(update).observe(group);
  document.fonts?.ready.then(update);
}

export function installSlidingPill() {
  const scan = (root: ParentNode) => root.querySelectorAll<HTMLElement>(groups).forEach(attach);
  scan(document);
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches(groups)) attach(node);
        scan(node);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}
