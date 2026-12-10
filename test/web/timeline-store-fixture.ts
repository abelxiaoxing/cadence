import {
  useLayoutEffect,
  useRef,
  useState,
  type useSyncExternalStore,
} from "react";

// The timeline renderer draws explicitly. Notifications update its hook cell,
// but neither a notification nor a commit calls a component to draw it.
export const useTimelineStore: typeof useSyncExternalStore = (
  subscribe,
  getSnapshot,
) => {
  const value = getSnapshot();
  const [, setObserved] = useState(() => value);
  const reader = useRef(getSnapshot);
  useLayoutEffect(
    () => subscribe(() => setObserved(() => reader.current())),
    [subscribe],
  );
  useLayoutEffect(() => {
    reader.current = getSnapshot;
    setObserved(() => getSnapshot());
  });
  return value;
};
