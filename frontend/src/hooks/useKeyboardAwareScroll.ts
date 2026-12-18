import { useEffect } from 'react';

/**
 * On touch devices the on-screen keyboard can cover the field being typed in
 * (and the Save button under it). When a text field gains focus we wait for the
 * keyboard to open, then scroll the field into the middle of the *visible*
 * viewport. Scrolling the nearest scrollable ancestor also covers dialog
 * bodies. No-op on desktop (mouse pointers).
 */
export function useKeyboardAwareScroll() {
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia?.('(pointer: coarse)').matches) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el || !(el instanceof HTMLElement)) return;
      if (!el.matches('input:not([type=checkbox]):not([type=radio]):not([type=file]), textarea, select, [contenteditable="true"]')) return;
      clearTimeout(timer);
      // Wait for the keyboard animation to finish and visualViewport to shrink.
      timer = setTimeout(() => {
        if (document.activeElement !== el) return;
        const vv = window.visualViewport;
        const viewH = vv ? vv.height : window.innerHeight;
        const rect = el.getBoundingClientRect();
        if (rect.bottom > viewH - 16 || rect.top < 72) {
          try {
            el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          } catch {
            el.scrollIntoView();
          }
        }
      }, 320);
    };

    document.addEventListener('focusin', onFocusIn);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, []);
}
