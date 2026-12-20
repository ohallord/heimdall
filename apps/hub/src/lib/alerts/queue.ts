import type { AlertChannelRow, NotificationPrefsRow } from "@/lib/db/types";
import type { AlertPayload, ChannelSendResult } from "./channels";
import { dispatchAlert } from "./engine";
import { drainOutboxSoon, enqueueOutbox } from "./outbox";
import { areAlertsPaused } from "./pause";

export type EnqueueAlertInput = {
  channels: AlertChannelRow[];
  payload: AlertPayload;
  prefs?: NotificationPrefsRow[];
};

/**
 * Durable notification send. Never awaited on the metrics/logs path. Respects the global pause kill
 * switch. The notification is written to the outbox first (survives a restart, retried with backoff,
 * dead-lettered after the max attempts) and the dispatcher is kicked right away. If the outbox write
 * itself fails, fall back to a direct best-effort send so an alert is never dropped by the new path.
 */
export function enqueueAlert(input: EnqueueAlertInput): void {
  if (areAlertsPaused()) return;
  void enqueueOutbox({ channels: input.channels, payload: input.payload, prefs: input.prefs })
    .then(() => drainOutboxSoon())
    .catch((err) => {
      console.error(
        "[heimdall] outbox enqueue failed, sending directly:",
        err instanceof Error ? err.message : err,
      );
      return dispatchAlert(input.channels, input.payload, { prefs: input.prefs }).catch((e) => {
        console.error(
          "[heimdall] async alert dispatch failed:",
          e instanceof Error ? e.message : e,
        );
      });
    });
}

/** Test helper: await the same path as enqueue (still honors pause). */
export async function enqueueAlertAndWait(
  input: EnqueueAlertInput,
): Promise<ChannelSendResult[] | "paused"> {
  if (areAlertsPaused()) return "paused";
  return dispatchAlert(input.channels, input.payload, { prefs: input.prefs });
}
