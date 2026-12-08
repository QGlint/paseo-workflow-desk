/// <reference lib="dom" />

import { useEffect, useRef, type RefObject } from "react";
import { Platform, type View } from "react-native";

export type Point = { x: number; y: number };

type Drag = {
  blocked: string;
  start?(): void;
  move(delta: Point): void;
  end?(delta: Point | null): void;
};

export function useWebDrag(ref: RefObject<View | null>, drag?: Drag) {
  const latest = useRef(drag);
  latest.current = drag;
  const enabled = Boolean(drag);
  useEffect(() => {
    if (!enabled || Platform.OS !== "web" || !ref.current) return;
    const element = ref.current as unknown as HTMLElement;
    const document = element.ownerDocument;
    let origin: { pointer: number; x: number; y: number } | undefined;
    let moved = false;
    let releaseClick: ReturnType<typeof setTimeout> | undefined;

    const delta = (event: PointerEvent) => ({ x: event.clientX - origin!.x, y: event.clientY - origin!.y });
    function suppressClick(event: MouseEvent) { event.preventDefault(); event.stopImmediatePropagation(); }
    function down(event: PointerEvent) {
      if (origin || event.button !== 0 || event.pointerType !== "mouse" || !latest.current
        || (event.target as Element | null)?.closest?.(latest.current.blocked)) return;
      origin = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
      moved = false;
      document.addEventListener("pointermove", move, { passive: false });
      document.addEventListener("pointerup", finish);
      document.addEventListener("pointercancel", finish);
    }
    function move(event: PointerEvent) {
      if (origin?.pointer !== event.pointerId) return;
      const distance = delta(event);
      if (!moved && Math.hypot(distance.x, distance.y) < 5) return;
      if (!moved) {
        moved = true;
        element.style.cursor = "grabbing";
        element.setPointerCapture(event.pointerId);
        latest.current?.start?.();
      }
      event.preventDefault();
      latest.current?.move(distance);
    }
    function detach() {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", finish);
      origin = undefined;
      element.style.cursor = "grab";
    }
    function finish(event: PointerEvent) {
      if (origin?.pointer !== event.pointerId) return;
      if (moved) {
        document.addEventListener("click", suppressClick, true);
        clearTimeout(releaseClick);
        releaseClick = setTimeout(() => document.removeEventListener("click", suppressClick, true), 0);
        latest.current?.end?.(event.type === "pointerup" ? delta(event) : null);
      }
      detach();
    }
    element.style.cursor = "grab";
    const userSelect = element.style.userSelect;
    element.style.userSelect = "none";
    element.addEventListener("pointerdown", down);
    return () => {
      detach();
      clearTimeout(releaseClick);
      document.removeEventListener("click", suppressClick, true);
      element.removeEventListener("pointerdown", down);
      element.style.cursor = "";
      element.style.userSelect = userSelect;
    };
  }, [enabled, ref]);
}
