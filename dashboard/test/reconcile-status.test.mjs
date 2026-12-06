import assert from "node:assert/strict";
import test from "node:test";
import { classifyFailure } from "../app/reconcile-status.ts";

test("clears unqueued 402 quote expiry without charging", () => {
  const outcome = classifyFailure(402, undefined, false);
  assert.equal(outcome.kind, "clear");
  assert.match(outcome.status, /Nothing was charged/i);
});

test("clears unqueued 402 verification failure", () => {
  const outcome = classifyFailure(402, "payment verification failed", false);
  assert.equal(outcome.kind, "clear");
  assert.match(outcome.status, /failed verification/i);
});

test("clears unqueued 400 and 410 rejections", () => {
  assert.equal(classifyFailure(400, "bad authorization", false).kind, "clear");
  assert.equal(classifyFailure(410, "pool rent balance exhausted", false).kind, "clear");
});

test("clears 409 terminal states", () => {
  assert.equal(classifyFailure(409, "reader already joined this epoch", true).kind, "clear");
  assert.equal(classifyFailure(409, "authorization expired without a settled transfer", true).kind, "clear");
  assert.equal(classifyFailure(409, "price changed before settlement", false).kind, "clear");
});

test("retains and explains 502 cold GPU and 503 pending outcomes", () => {
  const cold = classifyFailure(502, "inference unavailable", false);
  assert.equal(cold.kind, "retry");
  assert.match(cold.status, /GPU is waking up/i);

  const pending = classifyFailure(503, "settlement outcome unknown", true);
  assert.equal(pending.kind, "retry");
  assert.match(pending.status, /settlement outcome unknown/i);
});

test("keeps queued statusUrl operations alive if a transient 402/503 arrives", () => {
  const outcome = classifyFailure(402, undefined, true);
  assert.equal(outcome.kind, "retry");
});
