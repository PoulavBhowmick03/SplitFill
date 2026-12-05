// The four steps of an x402 purchase, matching Stitch's Quote / Sign / Settle / Receipt tracker.
const labels = ["Quote", "Sign", "Settle", "Receipt"] as const;
const STEP_COUNT = 4;

/** Index of the step in progress, or 4 when everything is done. */
export function currentStep(state: { offer: boolean; purchase: boolean; result: boolean }): number {
  if (state.result) return STEP_COUNT;
  if (state.purchase) return 2;
  if (state.offer) return 1;
  return 0;
}

export function X402Steps({
  offer,
  purchase,
  result,
  busy,
}: {
  offer: boolean;
  purchase: boolean;
  result: boolean;
  busy: boolean;
  network?: string;
}) {
  const current = currentStep({ offer, purchase, result });

  return (
    <div className="sf-tracker-grid" role="list" aria-label="Payment progress">
      {labels.map((title, index) => {
        const isReceiptActive = result && index === 3;
        const isCurrent = !result && index === current;
        const isDone = result ? index < 3 : index < current;
        const active = isReceiptActive || isCurrent;
        return (
          <div
            key={title}
            role="listitem"
            className={`sf-tracker-step${active ? " active" : isDone ? " done" : ""}`}
            aria-current={active ? "step" : undefined}
          >
            {(isDone || isReceiptActive) && (
              <svg
                width={isReceiptActive ? 13 : 11}
                height={isReceiptActive ? 13 : 11}
                viewBox="0 0 12 12"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M2.5 6.2L4.8 8.5L9.5 3.5"
                  stroke={isReceiptActive ? "#042419" : "#12D890"}
                  strokeWidth={isReceiptActive ? 1.8 : 1.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
            <span>{isCurrent && busy ? `${title}…` : title}</span>
          </div>
        );
      })}
    </div>
  );
}
