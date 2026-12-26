import { useCallback, useLayoutEffect, useRef } from "react";

/** For stable UI handlers that follow the displayed view. Never use this to
 * retarget a command, reader or other capability bound to a specific ticket. */
export function useCommittedCallback<Args extends unknown[], Result>(
  handler: (...args: Args) => Result,
) {
  const committed = useRef(handler);
  useLayoutEffect(() => {
    committed.current = handler;
  }, [handler]);
  return useCallback((...args: Args) => committed.current(...args), []);
}
