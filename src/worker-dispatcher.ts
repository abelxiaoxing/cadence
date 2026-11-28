// Worker-side undici dispatcher. The SDK child installs this as the global
// dispatcher so every model request flows through it, and closes it in its
// finally cleanup.
//
// undici's Client/Pool emits 'error' when a request cannot be settled
// (errorRequest in undici's core/util.js). An EventEmitter 'error' with no
// listener crashes the process with ERR_UNHANDLED_ERROR, which would skip
// this child's finally cleanup (dispatcher close, capture drain, exit code).
// Every dispatcher created here therefore carries an inert 'error' listener:
// request failures still settle through their dispatch handler, and the
// process stays alive for its cleanup path.
import type { EventEmitter } from "node:events";
import { Agent, Client, EnvHttpProxyAgent, Pool } from "undici";

/** undici's Dispatcher types narrow `on` to their own events, but the
 * runtime classes are EventEmitters that still emit 'error'; keep them
 * alive through the base type. Request failures still settle through
 * their dispatch handler. */
function keepAlive(dispatcher: EventEmitter): void {
  dispatcher.on("error", () => {});
}

/** Mirrors undici's defaultFactory: one Client for a single connection,
 * otherwise a Pool, each kept alive against unhandled socket errors. */
export function workerDispatcherFactory(
  origin: string | URL,
  opts: object,
): Client | Pool {
  const dispatcher =
    (opts as { connections?: number }).connections === 1
      ? new Client(origin, opts as Client.Options)
      : new Pool(origin, opts as Pool.Options);
  keepAlive(dispatcher as EventEmitter);
  return dispatcher;
}

export interface WorkerDispatcherProxy {
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

/** The worker's only dispatcher shape: direct Agent or proxy-routed
 * EnvHttpProxyAgent, with the same idle timeouts on both paths. */
export function createWorkerDispatcher(
  proxy: WorkerDispatcherProxy | undefined,
  timeouts: { headersTimeout: number; bodyTimeout: number },
): Agent | EnvHttpProxyAgent {
  const dispatcher = proxy
    ? new EnvHttpProxyAgent({
        ...proxy,
        ...timeouts,
        factory: workerDispatcherFactory,
        // ProxyAgent's proxy-connection client is created by clientFactory,
        // not factory; give it the same inert error handling.
        clientFactory: workerDispatcherFactory,
      })
    : new Agent({ ...timeouts, factory: workerDispatcherFactory });
  keepAlive(dispatcher as EventEmitter);
  return dispatcher;
}
