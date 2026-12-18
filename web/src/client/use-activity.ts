import { useEffect, useState } from "react";
import type { ActivityDiscovery } from "../../../src/service/contracts/activity.ts";
import { observeActivity } from "./activity";
import type { GatewayStreamClient } from "./gateway-stream";

export function useActivity(
  epoch: string | undefined,
  changedEpoch: () => void,
  stream?: GatewayStreamClient,
) {
  const [value, setValue] = useState<ActivityDiscovery>();
  const [error, setError] = useState("");
  useEffect(() => {
    setValue(undefined);
    setError("");
    if (!epoch) return;
    return observeActivity(
      epoch,
      (value, error) => {
        setValue(value);
        setError(error);
      },
      changedEpoch,
      undefined,
      stream,
    );
  }, [epoch, changedEpoch, stream]);
  return { value, error };
}
