import { useLayoutEffect, useRef, useState } from "react";
import { text } from "./strings";

/** 内容高于此值时，会把自身的切换按钮推得过远，因此需要在下方再放一个。 */
const MIN_HEIGHT = 320;

/** 紧跟在展开内容之后的收起控件。它激活该块自己的切换按钮，因此状态和滚动锚定都保留在一处。 */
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
