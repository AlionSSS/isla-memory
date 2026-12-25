import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';

interface OverlayEntry {
  id: symbol;
  onEscapeRef: { current: () => void };
}

const overlayStack: OverlayEntry[] = [];
let listenerAttached = false;

function handleGlobalKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || overlayStack.length === 0) return;
  const top = overlayStack[overlayStack.length - 1];
  if (!top) return;
  e.preventDefault();
  e.stopPropagation();
  top.onEscapeRef.current();
}

function syncGlobalListener() {
  if (typeof window === 'undefined') return;
  if (overlayStack.length > 0 && !listenerAttached) {
    window.addEventListener('keydown', handleGlobalKeyDown, true);
    listenerAttached = true;
  } else if (overlayStack.length === 0 && listenerAttached) {
    window.removeEventListener('keydown', handleGlobalKeyDown, true);
    listenerAttached = false;
  }
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
  });
}

export function trapFocusInContainer(
  e: KeyboardEvent | ReactKeyboardEvent,
  container: HTMLElement | null,
) {
  if (e.key !== 'Tab' || !container) return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    e.preventDefault();
    container.focus();
    return;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement as HTMLElement | null;

  if (!active || !container.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }
  if (e.shiftKey && (active === first || active === container)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

export function useOverlayLayer(
  active: boolean,
  onEscape: () => void,
  containerRef?: RefObject<HTMLElement | null>,
  options?: { autoFocus?: boolean; restoreFocus?: boolean },
) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  const autoFocus = options?.autoFocus ?? true;
  const restoreFocus = options?.restoreFocus ?? true;

  useEffect(() => {
    if (!active) return;

    const entry: OverlayEntry = {
      id: Symbol('overlay'),
      onEscapeRef,
    };
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    overlayStack.push(entry);
    syncGlobalListener();

    let rafId = 0;
    if (autoFocus) {
      rafId = window.requestAnimationFrame(() => {
        const container = containerRef?.current;
        if (!container) return;
        if (document.activeElement && container.contains(document.activeElement)) return;
        const focusables = getFocusableElements(container);
        if (focusables.length > 0) {
          focusables[0]!.focus();
        } else {
          container.focus();
        }
      });
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      const container = containerRef?.current;
      const activeEl = document.activeElement;
      const focusInsideOrBody =
        !activeEl || activeEl === document.body || (container ? container.contains(activeEl) : false);

      const idx = overlayStack.findIndex((item) => item.id === entry.id);
      if (idx !== -1) {
        overlayStack.splice(idx, 1);
      }
      syncGlobalListener();

      if (restoreFocus && previousFocus && previousFocus.isConnected && focusInsideOrBody) {
        window.requestAnimationFrame(() => {
          if (previousFocus.isConnected) {
            previousFocus.focus();
          }
        });
      }
    };
  }, [active, autoFocus, restoreFocus, containerRef]);
}
