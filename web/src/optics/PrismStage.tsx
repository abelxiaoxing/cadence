/* Interactive WebGL2 Optical Prism Stage shell for desktop empty new
 * conversations. Renders the synchronous <Crystal /> fallback for SSR, mobile,
 * reduced motion and forced colors, and lazily loads `PrismEngine` (WebGL2
 * shaders + physics in `assets/prism.js`) only when the viewport is eligible. */

import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Crystal } from "./Crystal";
import "./prism-stage.css";

const DESKTOP_QUERY = "(min-width: 901px)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const FORCED_COLORS_QUERY = "(forced-colors: active)";

const RIM_PROPS = [
  "--prism-composer-x",
  "--prism-composer-p",
  "--prism-left-y",
  "--prism-left-p",
  "--prism-right-y",
  "--prism-right-p",
] as const;

function stageEnvironmentEligible(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return false;
  return (
    window.matchMedia(DESKTOP_QUERY).matches &&
    !window.matchMedia(REDUCED_MOTION_QUERY).matches &&
    !window.matchMedia(FORCED_COLORS_QUERY).matches
  );
}

function clearHostStageState(app: HTMLElement | null): void {
  if (!app) return;
  delete app.dataset.prismStage;
  for (const prop of RIM_PROPS) app.style.removeProperty(prop);
}

export function PrismStage({
  active,
  cadence = false,
  children,
}: {
  /** True on desktop visible empty new conversations. */
  active: boolean;
  /** True when Cadence mode is active or armed for this conversation. */
  cadence?: boolean;
  /** Optional fallback glyph; defaults to <Crystal />. */
  children?: ReactNode;
}) {
  const slotRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cadenceRef = useRef(cadence);
  cadenceRef.current = cadence;

  const [eligible, setEligible] = useState(false);
  const [appHost, setAppHost] = useState<HTMLElement | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [contextGen, setContextGen] = useState(0);

  // Track viewport/motion/forced-colors eligibility live without re-rendering on frames.
  useEffect(() => {
    if (!active || typeof window === "undefined") {
      setEligible(false);
      setAppHost(null);
      setReady(false);
      setFailed(false);
      return;
    }
    const update = () => setEligible(stageEnvironmentEligible());
    update();
    setFailed(false);
    setAppHost(slotRef.current?.closest(".app") as HTMLElement | null);
    if (typeof window.matchMedia !== "function") return;
    const queries = [
      window.matchMedia(DESKTOP_QUERY),
      window.matchMedia(REDUCED_MOTION_QUERY),
      window.matchMedia(FORCED_COLORS_QUERY),
    ];
    for (const mq of queries) mq.addEventListener("change", update);
    return () => {
      for (const mq of queries) mq.removeEventListener("change", update);
    };
  }, [active]);

  // Lazily load and mount the WebGL2 engine only while active and eligible.
  useEffect(() => {
    void contextGen;
    const slot = slotRef.current;
    const canvas = canvasRef.current;
    if (!active || !eligible || failed || !slot || !canvas || !appHost) {
      setReady(false);
      setDragging(false);
      clearHostStageState(appHost);
      return;
    }

    let canceled = false;
    let dispose: (() => void) | undefined;
    void import("./PrismEngine")
      .then(({ mountPrismEngine }) => {
        if (canceled) return;
        dispose = mountPrismEngine({
          slot,
          canvas,
          appHost,
          cadenceRef,
          onReady: setReady,
          onFailed: () => setFailed(true),
          onDragging: setDragging,
          onContextRestored: () => setContextGen((g) => g + 1),
        });
      })
      .catch(() => {
        if (canceled) return;
        setReady(false);
        setFailed(true);
        clearHostStageState(appHost);
      });

    return () => {
      canceled = true;
      dispose?.();
    };
  }, [active, eligible, failed, appHost, contextGen]);

  const showCanvas = active && eligible && !failed && appHost !== null;

  return (
    <>
      {showCanvas &&
        createPortal(
          <canvas ref={canvasRef} className="prism-stage-canvas" />,
          appHost,
        )}
      <span
        ref={slotRef}
        className={`empty-logo${active ? " prism-crystal-slot" : ""}`}
        aria-hidden="true"
        data-prism-ready={ready ? "true" : undefined}
        data-prism-dragging={dragging ? "true" : undefined}
      >
        {children ?? <Crystal />}
      </span>
    </>
  );
}
