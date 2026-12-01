// The Loop Mode notifier. Only a stub ships: it appends a line to a log file next
// to the push answers and records LOOP_NOTIFY_SENT once per key, so a rerun never
// notifies twice. The real channels (WhatsApp through Twilio, a phone push) are NOT
// implemented here. Hook: build a `Notifier` that delivers `text` and register it
// where the runner calls `createFileNotifier`; keep the "record first, then send"
// order so a crash can lose a message but never repeat one.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendOnce } from "./ledger.ts";
import { responsesDir } from "./paths.ts";

export interface Notification {
  /** Dedup key: one notification per key in the whole ledger. */
  key: string;
  runId: string;
  text: string;
  /** Channel names from `push.notify`; the stub only logs them. */
  channels: string[];
}

export interface Notifier {
  /** Sends `n` unless its key was already sent; returns whether it was sent now. */
  notify(n: Notification, now: Date): boolean;
}

/** The stub's log, a sibling of the responses folder (outside the project). */
export function notifyLogPath(pd: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(responsesDir(pd, env)), "notifications.log");
}

export function createFileNotifier(pd: string, env: NodeJS.ProcessEnv = process.env): Notifier {
  return {
    notify(n, now) {
      const recorded = appendOnce(
        pd,
        {
          v: 1,
          key: n.key,
          kind: "LOOP_NOTIFY_SENT",
          at: now.toISOString(),
          runId: n.runId,
          origin: "runner",
          data: { channels: n.channels, text: n.text },
        },
        { writer: "runner" },
      );
      if (!recorded) return false;
      const path = notifyLogPath(pd, env);
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${now.toISOString()} [${n.channels.join(",") || "log"}] ${n.text.replace(/\s+/g, " ")}\n`);
      return true;
    },
  };
}
