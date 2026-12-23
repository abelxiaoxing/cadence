# Admission, lifetimes, Stop and self-healing

## Gateway preparation concurrency and failure bounds

### Gateway preparation serializes per project root and runs up to 4 projects concurrently

Replacing the old global boolean lock, `gateway.ts` queues pre-admission waiters per canonical project root without counting them (`effect: "none"` on pre-admission refusal, disconnect abort or Stop), coalesces cold-to-warm tabs onto the warm fast-path without extra `commands/*.json`, runs up to `MAX_CONCURRENT_PREPARATIONS` (4) distinct projects at once, lets concurrent readonly `workbenchRead` polls wait via `awaitInFlightPreparation` instead of flashing 503 during startup, and evicts settled preparation failures past `MAX_SETTLED_PREP_FAILURES` (64 FIFO) while keeping disk intent receipts fail-closed.

Anchors: `src/service/gateway.ts#MAX_CONCURRENT_PREPARATIONS`, `src/service/gateway.ts#MAX_SETTLED_PREP_FAILURES`, `src/service/gateway.ts#awaitInFlightPreparation`, `src/service/gateway.ts#associatedWork`, `test/gateway-prepare.test.ts`

### waitForRegistry retries live contention and transient lock reads without reclaiming

Synchronous acquisition stays fail-closed.
On `registry-locked`, `waitForRegistry` retries if the holder is live or the lock has already disappeared (default 2s at 30ms intervals).
An empty or unreadable lock gets at most two consecutive retries to allow for creation or unlink; a decoded absent or ambiguous holder is refused immediately.
The waiter never removes the lock.
Separately, `RegistryHealer` can recover a torn or unreadable lock older than a minute when it names no holder; age does not expire a live holder.

Anchors: `src/service/coordination.ts#waitForRegistry`, `src/service/self-heal.ts#RegistryHealer`, `test/audit-regressions.test.ts#waitForRegistry tolerates a brief transient empty lock`, `test/gateway-prepare.test.ts`

## Checkout gate, auth queues and workflow lifetimes

### The checkout is held only while its working files are written; landing order is per branch

`CheckoutGate` is one FIFO holder per checkout directory with uncounted waiters: a working-copy delivery for its whole run, a local-merge delivery only for a target-placement setup command and for the fast-forward of the worktree that has its branch checked out.
Research and isolated work hold nothing; deliveries to one branch finish in `MergeQueue` ticket order, and a run that steps aside re-enters first with its own ticket.
`HostCapacity` admits shell steps of all runs from live core count and available memory and queues the rest; cancellation removes waiters only, never an unsettled holder.

Anchors: `src/service/checkout-gate.ts#CheckoutGate`, `src/service/merge-queue.ts#MergeQueue`, `src/service/host-capacity.ts#HostCapacity`, `test/checkout-gate.test.ts`, `test/merge-queue.test.ts`, `test/host-capacity.test.ts`

### Repository Git leases wait in arrival order and only for a provably running holder

`RepositoryCoordination.mutate` takes turns inside one process and polls another process's lease only while its holder is live, without a deadline.
A decoded dead, foreign or unknown holder is refused immediately; an unreadable record gets three transient polls to allow for concurrent creation or unlink.
Neither case grants the waiter ownership.
A lease this owner kept after uncertain settlement refuses until restart; only the holder's healer settles a dead epoch.

Anchors: `src/service/repository-coordination.ts#assertWaitable`, `src/service/repository-coordination.ts#recoverDeliveryResources`, `test/repository-coordination.test.ts`

### Model-request retries stay inside one SDK session and auth preparations queue cleanly

Unattended workflow workers apply `UNATTENDED_RETRY` as a floor over Pi retry settings unless retries are disabled, retrying only failed responses inside the original worker without replaying commands or steps (except one lone retry for a failed readonly research question).
Overlapping SDK startup auth resolutions serialize through the worker auth bridge and the owner's preparation queue, which runs one at a time and does not count its waiters, rather than failing on concurrent preflight.

Anchors: `src/worker-model.ts#UNATTENDED_RETRY`, `src/service/model-context.ts#prepareTracked`, `test/worker-model.test.mjs`, `test/workflow-research.test.ts`

## Stop, maintenance units and startup self-healing

### Service commands refuse inside their own unit; WebUI restarts outside the service

Stopping a systemd unit kills every process in its cgroup regardless of `nohup`/`setsid`, so `server install|restart|stop|uninstall|upgrade` compare `/proc/self/cgroup` against `ControlGroup` and refuse inside it.
WebUI restart/upgrade proves its service (`systemd` `InvocationID` or Windows `windows-run` `cadence.vbs` + config/stateHome) and runs outside it — via `systemd-run --collect` on Linux, or a detached process outside the package tree tracked by `maintenance.lock` (`jobRunningAsync`, `claimMaintenanceLock`, `waitForProcessExit`) on Windows — after confirming stopped work; rollbacks stop the new owner first.

Anchors: `src/service/maintenance.ts#insideUnit`, `src/service/maintenance.ts#jobRunningAsync`, `src/service/maintenance.ts#waitForProcessExit`, `src/service/installation.ts#resolvePackageCommand`, `test/service-maintenance.test.ts`

### Startup self-healing uses exact identity, scoped grants and conflict checks

`inspect*` (`InspectOutcome`) is split from `heal*` (`HealExecutionOutcome`) so `reclaimable` never substitutes for real recovery.
`inspectProjectEpoch` runs unconditionally across all entries, surfacing `state-conflict` on active contradictions while preserving stopped-registration windows and legacy missing marks.
`ScopedGrant` + `AuthorityGuard` replace boolean takeovers (`collectScopedGrants` groups by scope/root/action/machine; `recoverDeliveryResources` checks exact resource snapshots).
`ProcessLedger.inspect` checks `absent`/`ok`/`corrupt`, `LiveLedger` write faults quarantine, and `stopProcessGroup` re-checks `ProcessMark` before signaling.

Anchors: `src/service/self-heal.ts#ScopedGrant`, `src/service/process-ledger.ts#ProcessLedger`, `src/service/liveness.ts#stopProcessGroup`, `test/lifecycle-recovery-hardening.test.ts`

### Per-project Stop settlement and service admission fail closed

`stopService` treats only protocol `effect:"none"` or pre-connect `ECONNREFUSED` as `stop-refused`; bare 503, disconnects, timeouts or wrong-epoch replies stay `stop-ack-lost`.
Workbench Stop writes bounded `stop-settlement-v1/<epoch>.json` (<=128 deduped targets, `targetsSha256` with `ownerMark`) while `gateway.json` stays <16 KiB; sibling `control.lock` serializes updates, clears and `GatewayStore.acquire`.
Legacy multi-project `stopFailure` refuses (`associations-unreadable`); `stop-history-v1/` (<=20) keeps `request:"unknown"`; `stop --workspace` checks `findPendingProjectStop`.
All service adapters and `upgrade`/rollback share `admitServiceMutation` (inactive units enforce settlement; target switches preflight first).

Anchors: `src/service/stop-settlement.ts#decodeStopSettlement`, `src/service/gateway-store.ts#withControlLock`, `src/service/owner-control.ts#admitServiceMutationWithControl`, `test/lifecycle-recovery-hardening.test.ts`

### Backup references of uncommitted changes age from settlement and go by exact commit

Each `refs/cadence/wip-backup/<run-id>` has a record under `workflows-v1/wip-backups`, written before the reference and again once it is read back; settlement stamps it.
At every start `expireBackups` deletes a reference 30 days after that, only while it still holds the recorded commit; one that holds another commit is left and its record says so, and a record that is not a backup record is moved to the recovery archive with a `storage` event.
An interrupted landing's notice names the reference, because the files may already have been set aside.

Anchors: `src/service/workflows/store.ts#expireBackups`, `src/service/workflows/store.ts#settleBackup`, `src/service/workflow-landing.ts#wipBackupRef`, `test/workflow-backup-expiry.test.ts`
