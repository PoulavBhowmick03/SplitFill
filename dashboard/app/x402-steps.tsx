// The four steps of an x402 purchase, derived from the real state of the flow.
type Step = { title: string; body: string };

const steps = (network: string): Step[] => [
  { title: "Quote", body: "The gateway answers 402 with an exact price" },
  { title: "Sign", body: "Your wallet signs a USDC authorization. No gas for the payment" },
  { title: "Settle", body: `The transfer and the vault record confirm on ${network}` },
  { title: "Receipt", body: "You get the answer and both transaction links" },
];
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
  network,
}: {
  offer: boolean;
  purchase: boolean;
  result: boolean;
  busy: boolean;
  network: string;
}) {
  const current = currentStep({ offer, purchase, result });
  return (
    <ol className="x402" aria-label="Payment progress">
      {steps(network).map((step, index) => {
        const state = index < current ? "done" : index === current ? "current" : "todo";
        return (
          <li
            key={step.title}
            className={`x402-step ${state}`}
            aria-current={state === "current" ? "step" : undefined}
          >
            <span className="x402-dot" aria-hidden="true">
              {state === "done" ? "✓" : index + 1}
            </span>
            <span className="x402-text">
              <strong>
                {step.title}
                <span className="sr-only">{state === "done" ? " (done)" : state === "current" ? " (in progress)" : ""}</span>
              </strong>
              <small>{state === "current" && busy ? "Working…" : step.body}</small>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
