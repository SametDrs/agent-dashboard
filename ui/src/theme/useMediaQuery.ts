import { useEffect, useState } from 'react';

function matches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false;
}

/** Live `matchMedia(query).matches`; false where `matchMedia` is missing (jsdom). */
export function useMediaQuery(query: string): boolean {
  const [value, setValue] = useState(() => matches(query));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') { setValue(false); return; }
    const list = window.matchMedia(query);
    const onChange = () => setValue(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return value;
}

/** Layout breakpoints (CONST.md): wide > 1100 px, medium 901-1100 px, narrow <= 900 px; short height <= 600 px. */
export const NARROW_QUERY = '(max-width: 900px)';
export const SHORT_QUERY = '(max-height: 600px)';
