import { useLayoutEffect, useRef, useState } from "react";
import { text } from "./strings";

/** Content taller than this pushes its own toggle far enough away to need a second one below. */
const MIN_HEIGHT = 320;

/** Collapse control placed right after expanded content. It activates the block's own toggle, so state and scroll anchoring stay in one place. */
export function CollapseBelow() {
  const root = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  useLayoutEffect(() => {
    const content = root.current!.previousElementSibling;
    if (!content) return;
    const measure = () => setTall(content.getBoundingClientRect().height > MIN_HEIGHT);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  return <div ref={root} className="collapse-below">
    {tall ? <button type="button" className="text-button" onClick={() => {
      const toggle = root.current!.closest("details, article, .status-marker")?.querySelector<HTMLElement>("summary, [aria-expanded]");
      toggle?.click();
      toggle?.focus({ preventScroll: true });
    }}>{text.collapse}</button> : null}
  </div>;
}
