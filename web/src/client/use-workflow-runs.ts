import { useCallback, useEffect, useMemo, useState } from "react";
import type { WorkflowRun } from "../../../src/service/contracts/workflow.ts";
import { type RunReader, watchRun } from "./workflow-observation";

type View = {
  runs: Map<string, WorkflowRun>;
  unreadable: Set<string>;
  failed: Set<string>;
  incomplete: boolean;
  error?: string;
};
const empty: View = {
  runs: new Map(),
  unreadable: new Set(),
  failed: new Set(),
  incomplete: true,
};

/** A conversation's links are hints, including links copied by a fork. Only
 * the recorded execution location attributes a run to this conversation. */
export function useWorkflowRuns(
  client: RunReader,
  conversationId: string,
  ids: readonly string[],
) {
  const scope = useMemo(
    () => ({
      client,
      conversationId,
      foreign: new Set<string>(),
      subscriptions: new Map<string, ReturnType<typeof watchRun>>(),
    }),
    [client, conversationId],
  );
  const key = JSON.stringify([...new Set(ids)]);
  const [state, setState] = useState<{ scope: typeof scope; view: View }>();
  useEffect(
    () => () => {
      for (const sub of scope.subscriptions.values()) sub.release();
      scope.subscriptions.clear();
    },
    [scope],
  );
  useEffect(() => {
    const wanted = new Set<string>(JSON.parse(key));
    const subs = scope.subscriptions;
    for (const id of scope.foreign)
      if (!wanted.has(id)) scope.foreign.delete(id);
    const publish = () => {
      const view: View = {
        runs: new Map(),
        unreadable: new Set(scope.foreign),
        failed: new Set(),
        incomplete: false,
      };
      for (const [id, sub] of subs) {
        const item = sub.snapshot();
        if (!item?.run) {
          view.incomplete = true;
          if (item?.error) {
            view.unreadable.add(id);
            view.failed.add(id);
          }
        } else if (
          item.run.execution?.version.conversation?.id === scope.conversationId
        )
          view.runs.set(id, item.run);
        else {
          view.unreadable.add(id);
          scope.foreign.add(id);
          sub.release();
          subs.delete(id);
          continue;
        }
        view.error ??= item?.error;
      }
      setState({ scope, view });
    };
    for (const [id, sub] of subs)
      if (!wanted.has(id)) {
        sub.release();
        subs.delete(id);
      }
    for (const id of [...wanted].reverse())
      if (!subs.has(id) && !scope.foreign.has(id))
        subs.set(id, watchRun(scope.client, id, publish));
    publish();
  }, [scope, key]);
  const refresh = useCallback(() => {
    for (const sub of scope.subscriptions.values()) sub.refresh();
  }, [scope]);
  const view =
    state?.scope === scope && (ids.length || !state.view.runs.size)
      ? state.view
      : empty;
  return useMemo(() => ({ ...view, refresh }), [view, refresh]);
}
