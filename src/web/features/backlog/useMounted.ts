import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/** A ref that is true while the component is mounted (async results must not set state after). */
export function useMounted(): RefObject<boolean> {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
