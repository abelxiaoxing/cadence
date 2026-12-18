/** Lightweight lazy component boundary with an explicit `preload()` handle.
 * Locks the sync vs. Suspense branch per mount instance so an async first load
 * never swaps root element types (unmounting child state/focus) on subsequent
 * parent re-renders, while preloaded SSR tests and repeat opens render
 * synchronously. */
import { type ComponentType, lazy, Suspense, useState } from "react";

export type LazyComponent<P extends object> = ((
  props: P,
) => React.JSX.Element) & {
  preload(): Promise<void>;
};

export function lazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
): LazyComponent<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  let Lazy: ReturnType<typeof lazy<ComponentType<P>>> | null = null;

  const resolve = (): Promise<ComponentType<P>> => {
    if (loaded) return Promise.resolve(loaded);
    if (!pending) {
      pending = load().then(
        (component) => {
          loaded = component;
          return component;
        },
        (error) => {
          pending = null;
          Lazy = null;
          throw error;
        },
      );
    }
    return pending;
  };

  function LazyBoundary(props: P) {
    // Capture whether the module was already loaded at mount time so a
    // Suspense-mounted instance never flips to a direct element mid-lifecycle.
    const [Sync] = useState<ComponentType<P> | null>(() => loaded);
    if (Sync) return <Sync {...props} />;
    if (!Lazy) {
      Lazy = lazy(() =>
        resolve().then((component) => ({ default: component })),
      );
    }
    const Current = Lazy;
    return (
      <Suspense fallback={null}>
        <Current {...props} />
      </Suspense>
    );
  }

  LazyBoundary.preload = () => resolve().then(() => {});
  return LazyBoundary;
}
