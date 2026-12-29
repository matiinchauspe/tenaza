import { type Action, actionDecidedEvent, approvalResolvedEvent, type Capability } from "./contract/event";
import { isHeartbeatFresh, readAlive } from "./daemonlink";
import { matchBuiltInFence } from "./fence";
import { inboxIdentityHash, shortHashAt } from "./identity";
import { deriveInboxReport } from "./inbox";
import { appendEventAtLine, appendHumanEvent } from "./log";
import { buildExpiryDenyMessage, GENERIC_REJECT_REASON, waitForLiveAnswer } from "./live";
import { notifyNewInboxItem } from "./notify";
import { effectiveWaitSeconds, loadPolicy, matchRule, type Rule } from "./policy";

export type DecisionResult =
  | { decision: "allow"; logged: false }
  | {
      decision: "allow";
      logged: true;
      rule: Rule;
      inboxId?: string;
      skippedLines?: number;
      /**
       * Only a live approve sends an explicit hook `allow`: it skips Claude
       * Code's auto-mode classifier, which would be less safe for any other
       * allow. An approve with no message still needs it.
       */
      live?: true;
      /** The human's message, forwarded as PreToolUse `additionalContext`; never an empty string. */
      additionalContext?: string;
    }
  | {
      decision: "deny";
      logged: true;
      rule: Rule;
      inboxId?: string;
      skippedLines?: number;
      /** Set when only the command's text matched, because it could not be parsed. */
      matchReason?: "parse_error";
      /** Set only on a live deny; it replaces the adapter's generic `denyMessage`. */
      reason?: string;
    };

async function logHumanMatchAndNotify(
  home: string,
  session: string,
  action: Action,
  decision: "allow" | "deny" | "held",
  rule: Rule,
  reason: "parse_error" | undefined,
): Promise<{ line?: number; eventTs?: string; inboxId?: string; skippedLines?: number }> {
  let line: number | undefined;
  let eventTs: string | undefined;
  try {
    const appended = appendEventAtLine(home, actionDecidedEvent(session, action, decision, rule, reason));
    line = appended.line;
    eventTs = appended.event.ts;
  } catch {}

  let inboxId: string | undefined;
  let skippedLines: number | undefined;
  if (line !== undefined) {
    const fullId = inboxIdentityHash(session, line);
    try {
      const { skipped, allIds } = deriveInboxReport(home);
      if (skipped > 0) skippedLines = skipped;
      const idx = allIds.indexOf(fullId);
      inboxId = idx === -1 ? fullId : shortHashAt(allIds, idx);
      notifyNewInboxItem(home, fullId, inboxId);
    } catch {
      // Without an id, the adapter's `denyMessage` still points the agent at `tenaza status`.
    }
  }

  return { line, eventTs, inboxId, skippedLines };
}

/**
 * A short id is the shortest prefix unique when it was taken, and new ids
 * can arrive during a hold of minutes, so a message the agent reads after
 * the wait recomputes it.
 */
function freshShortId(home: string, fullId: string, fallback: string): string {
  try {
    const { allIds } = deriveInboxReport(home);
    const idx = allIds.indexOf(fullId);
    return idx === -1 ? fullId : shortHashAt(allIds, idx);
  } catch {
    return fallback;
  }
}

/**
 * A caller without the `block` Capability cannot make a deny stick, so its
 * `human` match is allowed but still recorded in the Inbox: logging "deny"
 * there would be a lie. The default keeps older callers denying.
 *
 * Logging, and the Inbox id with its notification, run behind catches, so a
 * failure never turns a decided deny into an allow.
 *
 * Expiry, or a heartbeat gone stale mid-wait, denies without closing the item,
 * so it stays pending.
 */
export async function decideAction(
  home: string,
  session: string,
  action: Action,
  capabilities: Capability[] = ["observe", "block"],
): Promise<DecisionResult> {
  const policy = loadPolicy(home);
  const outcome = (await matchBuiltInFence(action)) ?? (await matchRule(action, policy));
  if (!outcome) return { decision: "allow", logged: false };
  const { rule, reason } = outcome;

  if (rule.effect !== "human") {
    try {
      appendEventAtLine(home, actionDecidedEvent(session, action, "allow", rule, reason));
    } catch {}
    return { decision: "allow", logged: true, rule };
  }

  const canDeny = capabilities.includes("block");
  if (!canDeny) {
    const { inboxId, skippedLines } = await logHumanMatchAndNotify(home, session, action, "allow", rule, reason);
    return { decision: "allow", logged: true, rule, inboxId, skippedLines };
  }

  const heartbeatFresh = isHeartbeatFresh(readAlive(home), new Date());
  if (!heartbeatFresh) {
    const { inboxId, skippedLines } = await logHumanMatchAndNotify(home, session, action, "deny", rule, reason);
    return { decision: "deny", logged: true, rule, matchReason: reason, inboxId, skippedLines };
  }

  const { line, eventTs, inboxId, skippedLines } = await logHumanMatchAndNotify(
    home,
    session,
    action,
    "held",
    rule,
    reason,
  );
  if (line === undefined || eventTs === undefined || inboxId === undefined) {
    // A hold with no identity could never be answered, so it denies at once.
    return { decision: "deny", logged: true, rule, matchReason: reason, inboxId, skippedLines };
  }

  const fullId = inboxIdentityHash(session, line);
  const deadlineAtMs = new Date(eventTs).getTime() + effectiveWaitSeconds(policy) * 1000;
  const holdOutcome = await waitForLiveAnswer(home, fullId, deadlineAtMs);

  if (holdOutcome.kind === "approved") {
    try {
      appendHumanEvent(home, approvalResolvedEvent(session, fullId, "done", "live"));
    } catch {}
    const message = holdOutcome.message;
    return {
      decision: "allow",
      logged: true,
      rule,
      inboxId,
      skippedLines,
      live: true,
      additionalContext: message && message.length > 0 ? message : undefined,
    };
  }

  if (holdOutcome.kind === "rejected") {
    try {
      appendHumanEvent(home, approvalResolvedEvent(session, fullId, "dismissed", "live"));
    } catch {}
    const message = holdOutcome.message;
    return {
      decision: "deny",
      logged: true,
      rule,
      inboxId,
      skippedLines,
      reason: message && message.length > 0 ? message : GENERIC_REJECT_REASON,
    };
  }

  // Still open for the human to `run` it from the view.
  return {
    decision: "deny",
    logged: true,
    rule,
    inboxId,
    skippedLines,
    reason: buildExpiryDenyMessage(freshShortId(home, fullId, inboxId), rule, reason),
  };
}
