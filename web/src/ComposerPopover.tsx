import { useLayoutEffect, useState } from "react";
import type { RefObject } from "react";

/** Place composer menus outside scroll containers and keep them clear of the form. */
export function useComposerPopover(anchor: RefObject<HTMLFormElement | null>, wide = false) {
  const [style, setStyle] = useState({ left: 0, top: 0, width: 0, maxHeight: 0, transform: "none", visibility: "hidden" as "hidden" | "visible" });
  useLayoutEffect(() => {
    const element = anchor.current;
    if (!element) return;
    const position = () => {
      const rect = element.getBoundingClientRect();
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? innerWidth;
      const height = viewport?.height ?? innerHeight;
      const above = rect.top - top - 16;
      const below = top + height - rect.bottom - 16;
      const useAbove = above >= Math.min(wide ? 352 : 440, height * .5) || above >= below;
      const maxHeight = Math.max(0, Math.min(wide ? 352 : 440, useAbove ? above : below));
      const menuWidth = Math.min(wide ? rect.width : 280, width - 16);
      setStyle({ left: Math.max(left + 8, Math.min(rect.left, left + width - menuWidth - 8)),
        top: useAbove ? rect.top - 8 : rect.bottom + 8, width: menuWidth, maxHeight, transform: useAbove ? "translateY(-100%)" : "none", visibility: "visible" });
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    window.visualViewport?.addEventListener("resize", position);
    window.visualViewport?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      window.visualViewport?.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("scroll", position);
    };
  }, [anchor, wide]);
  return style;
}
