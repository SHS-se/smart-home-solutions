import { useLayoutEffect, useState } from 'react';

/**
 * How far down the page's own sticky bars reach, in pixels, for a bar of a page's own to stick right under
 * them. The shell marks them with `data-shell-sticky`; the customer-view banner wraps on a phone, so its
 * height is measured and not assumed.
 */
export function useShellTop(): number {
  const [top, setTop] = useState(56);
  useLayoutEffect(() => {
    const bars = [...document.querySelectorAll<HTMLElement>('[data-shell-sticky]')];
    if (!bars.length) return;
    const measure = () => setTop(bars.reduce((sum, bar) => sum + bar.offsetHeight, 0));
    measure();
    const observer = new ResizeObserver(measure);
    bars.forEach(bar => observer.observe(bar));
    return () => observer.disconnect();
  }, []);
  return top;
}
