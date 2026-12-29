import { useEffect, useState } from 'react';

/** Portrait-phone width: side-by-side columns stop fitting (#930). */
export const NARROW_QUERY = '(max-width: 640px)';
/** A phone either way up: too little height for a pinned panel that can't be folded. */
export const SMALL_QUERY = '(max-width: 640px), (max-height: 500px)';

export function useMedia(query: string): boolean {
  const [on, setOn] = useState<boolean>(() =>
    typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(query).matches);
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia(query);
    const update = () => setOn(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [query]);
  return on;
}

/** True on a phone held upright; follows rotation. */
export const useNarrow = (): boolean => useMedia(NARROW_QUERY);
