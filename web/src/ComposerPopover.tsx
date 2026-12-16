import { useLayoutEffect, useState } from "react";
import type { RefObject } from "react";

function caretBounds(input: HTMLTextAreaElement, value: string, caret: number) {
  const rect = input.getBoundingClientRect();
  const style = getComputedStyle(input);
  const mirror = document.createElement("div");
  Object.assign(mirror.style, {
    position: "fixed", visibility: "hidden", pointerEvents: "none", top: "0", left: "0",
    boxSizing: "border-box", width: `${input.clientWidth}px`, padding: style.padding,
    font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    tabSize: style.tabSize, whiteSpace: "pre-wrap", overflowWrap: "break-word",
  });
  const marker = document.createElement("span");
  marker.textContent = value.slice(caret) || "\u200b";
  mirror.append(value.slice(0, caret), marker);
  document.body.append(mirror);
  const line = marker.getClientRects()[0];
  mirror.remove();
  if (!line) return rect;
  const top = Math.max(rect.top, Math.min(rect.bottom, rect.top + line.top - input.scrollTop));
  return { top, bottom: Math.min(rect.bottom, top + line.height) };
}

export function useComposerPopover(anchor: RefObject<HTMLElement | null>, wide = false,
  input?: RefObject<HTMLTextAreaElement | null>, value = "", caret = 0) {
  const [style, setStyle] = useState({ left: 0, top: 0, width: 0, maxHeight: 0, transform: "none", visibility: "hidden" as "hidden" | "visible" });
  useLayoutEffect(() => {
    const element = anchor.current;
    if (!element) return;
    const position = () => {
      const rect = element.getBoundingClientRect();
      const line = input?.current ? caretBounds(input.current, value, caret) : rect;
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? innerWidth;
      const height = viewport?.height ?? innerHeight;
      const formAbove = rect.top - top - 16;
      const formBelow = top + height - rect.bottom - 16;
      // Prefer keeping the whole draft visible. Use the caret line when the
      // enlarged composer leaves little room on either side.
      const keepDraftVisible = Math.max(formAbove, formBelow) >= 120;
      const lineTop = Math.max(top + 8, Math.min(keepDraftVisible ? rect.top : line.top, top + height - 8));
      const lineBottom = Math.max(top + 8, Math.min(keepDraftVisible ? rect.bottom : line.bottom, top + height - 8));
      const above = lineTop - top - 16;
      const below = top + height - lineBottom - 16;
      const preferBelow = !!input && !!element.closest(".new-conversation") && below >= 144;
      const useAbove = !preferBelow && (above >= Math.min(wide ? 352 : 440, height * .5) || above >= below);
      const maxHeight = Math.max(0, Math.min(wide ? 352 : 440, useAbove ? above : below));
      const menuWidth = Math.min(wide ? rect.width : 280, width - 16);
      setStyle({ left: Math.max(left + 8, Math.min(rect.left, left + width - menuWidth - 8)),
        top: useAbove ? lineTop - 8 : lineBottom + 8, width: menuWidth, maxHeight, transform: useAbove ? "translateY(-100%)" : "none", visibility: "visible" });
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    // A chip moves without resizing when the composer around it grows.
    const form = element.closest("form");
    if (form && form !== element) observer.observe(form);
    if (input?.current) observer.observe(input.current);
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
  }, [anchor, wide, input, value, caret]);
  return style;
}
