export type PendingOutcome =
  | { kind: "clear"; status: string }
  | { kind: "retry"; status: string };

/**
 * Decide whether a failed settlement/poll HTTP response can safely discard the
 * saved authorization or must preserve it and retry with a specific message.
 */
export function classifyFailure(
  httpStatus: number,
  serverError: string | undefined,
  hasOperationUrl: boolean,
): PendingOutcome {
  const clean = serverError?.trim();
  if (httpStatus === 409) {
    if (clean === "reader already joined this epoch") {
      return {
        kind: "clear",
        status:
          "This wallet already joined this pool in this epoch, and each wallet joins once. Nothing was charged. Connect a different wallet to buy again.",
      };
    }
    if (
      clean === "authorization expired without a settled transfer" ||
      clean === "authorization expired without a recorded read"
    ) {
      return {
        kind: "clear",
        status: "The quote expired and no payment settled. You can request a fresh quote.",
      };
    }
    if (clean === "payment already bound to another request") {
      return {
        kind: "clear",
        status: "This authorization was already bound to another request. Request a fresh price.",
      };
    }
    if (clean === "price changed before settlement" && !hasOperationUrl) {
      return {
        kind: "clear",
        status: "The pool price changed before settlement started. Nothing was charged. Request a fresh price.",
      };
    }
  }

  // An unqueued POST (before a 202 statusUrl is issued) rejected with 400, 402,
  // or 410 never reached settlement, so nothing was charged.
  if (!hasOperationUrl && (httpStatus === 402 || httpStatus === 400 || httpStatus === 410)) {
    if (httpStatus === 402) {
      return {
        kind: "clear",
        status:
          clean === "payment verification failed"
            ? "The payment authorization failed verification. Nothing was charged. Request a fresh price."
            : "Your quote expired or the price changed before settlement started. Nothing was charged. Request a fresh price.",
      };
    }
    if (httpStatus === 410) {
      return {
        kind: "clear",
        status: clean
          ? `Pool unavailable (${clean}). Nothing was charged.`
          : "This pool is closed or exhausted. Nothing was charged.",
      };
    }
    return {
      kind: "clear",
      status: clean
        ? `The gateway refused the request (${clean}). Nothing was charged.`
        : "The gateway refused the request. Nothing was charged. Request a fresh price.",
    };
  }

  if (hasOperationUrl && httpStatus === 404) {
    return {
      kind: "retry",
      status:
        "Operation status was not found on the gateway (HTTP 404). Retrying, or dismiss below to start over.",
    };
  }

  if (httpStatus === 502) {
    if (clean === "inference unavailable" || clean === "invalid inference response") {
      return {
        kind: "retry",
        status:
          "The inference GPU is waking up or unavailable (HTTP 502). Retrying automatically, or cancel below to try again later.",
      };
    }
    if (clean === "payment verification unavailable") {
      return {
        kind: "retry",
        status:
          "The x402 payment verifier is temporarily unreachable (HTTP 502). Retrying with your saved authorization.",
      };
    }
  }

  if (httpStatus === 503) {
    return {
      kind: "retry",
      status: clean
        ? `Settlement is still pending (${clean}). Keeping your saved authorization and retrying.`
        : "Settlement is still pending onchain. Keeping your saved authorization and retrying.",
    };
  }

  return {
    kind: "retry",
    status: clean
      ? `Gateway returned HTTP ${httpStatus} (${clean}). Retrying with your saved authorization.`
      : `Payment status is unavailable (HTTP ${httpStatus}). Retrying using your saved authorization.`,
  };
}
