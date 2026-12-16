/** Track mounted dots so inserting an existing error never replays its shake. */
export function observeStatusMotion(root: HTMLElement) {
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  const statuses = new WeakMap<HTMLElement, string>();
  const active = new Map<HTMLElement, Animation>();
  const statusOf = (dot: HTMLElement) => [...dot.classList].find(name => name.startsWith("status-") && name !== "status-dot") ?? "";
  const remember = (node: Node) => {
    if (!(node instanceof Element)) return;
    if (node instanceof HTMLElement && node.matches(".status-dot")) statuses.set(node, statusOf(node));
    node.querySelectorAll<HTMLElement>(".status-dot").forEach(dot => statuses.set(dot, statusOf(dot)));
  };
  remember(root);
  const cancel = () => {
    for (const animation of active.values()) animation.cancel();
    active.clear();
  };
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "childList") {
        record.addedNodes.forEach(remember);
        continue;
      }
      const dot = record.target;
      if (!(dot instanceof HTMLElement) || !dot.matches(".status-dot")) continue;
      const previous = statuses.get(dot);
      const status = statusOf(dot);
      statuses.set(dot, status);
      if (previous === undefined || previous === status) continue;
      active.get(dot)?.cancel();
      if (preference.matches || !dot.isConnected || status !== "status-error" && status !== "status-waiting_approval") continue;
      const animation = dot.animate([
        { transform: "translateX(0)" },
        { transform: "translateX(-1.5px)" },
        { transform: "translateX(1.5px)" },
        { transform: "translateX(-1px)" },
        { transform: "translateX(0)" },
      ], { duration: 200, easing: "ease-out" });
      active.set(dot, animation);
      animation.onfinish = animation.oncancel = () => {
        if (active.get(dot) === animation) active.delete(dot);
      };
    }
  });
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
  preference.addEventListener("change", cancel);
  return () => {
    observer.disconnect();
    preference.removeEventListener("change", cancel);
    cancel();
  };
}
