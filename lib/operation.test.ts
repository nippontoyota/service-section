import assert from "node:assert/strict";
import { test } from "node:test";
import { boundedRequest, RequestTimeoutError, uploadPercent, type OperationFile } from "./operation";

test("foreground deadlines abort once without retrying or claiming a failed write", async () => {
  let calls = 0;
  let aborted = false;
  await assert.rejects(boundedRequest(signal => {
    calls++;
    signal.addEventListener("abort", () => { aborted = true; });
    return new Promise(() => {});
  }, true, 10), error => error instanceof RequestTimeoutError && error.write && /uncertain.*Refresh status/.test(error.message));
  assert.equal(calls, 1);
  assert.equal(aborted, true);
  await assert.rejects(boundedRequest(() => new Promise(() => {}), false, 10), error => error instanceof RequestTimeoutError && !error.write);
  assert.equal(await boundedRequest(async () => "confirmed", true, 50), "confirmed");
  await assert.rejects(boundedRequest(async () => { throw new Error("Denied"); }, true, 50), /Denied/);
});

test("upload progress keeps moving, never goes back and never claims to be finished early", () => {
  const file = (state: OperationFile["state"], progress = 0, since = 0): OperationFile => ({ id: state, name: "a.pdf", state, progress, since });
  assert.equal(uploadPercent([], 0), 0);
  // One PDF from start to finish: waiting, sending, then reading, with no step backwards.
  const steps = [uploadPercent([file("selected")], 0), ...[0, 50, 100].map(p => uploadPercent([file("uploading", p)], 0)),
    ...[0, 1000, 4000, 8000, 30_000, 120_000].map(now => uploadPercent([file("reading", 100)], now)), uploadPercent([file("ready", 100)], 0)];
  assert.deepEqual([...steps].sort((a, b) => a - b), steps);
  assert.equal(steps[0], 0);
  assert.ok(steps.at(-2)! <= 95 && steps.at(-1) === 99);
  // At the usual reading time it is well along but not at the end.
  const usual = uploadPercent([file("reading", 100)], 7000);
  assert.ok(usual > 70 && usual < 90, String(usual));
  // A clock slightly behind the state change does not pull the bar back.
  assert.equal(uploadPercent([file("reading", 100, 500)], 300), 20);
  // Several PDFs share the bar; one that failed has nothing left to wait for.
  assert.equal(uploadPercent([file("ready"), file("failed"), file("selected"), file("selected")], 0), 50);
});
