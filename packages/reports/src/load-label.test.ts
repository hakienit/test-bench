import assert from "node:assert/strict";
import test from "node:test";
import { gateCheckText } from "./model.ts";

test("TB-082: the load check reads with its own label, '0 breached', '<n> breached' or 'No thresholds'", () => {
  assert.deepEqual(gateCheckText({ rule: "loadThresholds", limit: 0, actual: 0, met: true }), ["Load thresholds breached at most", "0 breached", "0 breached", "Met"]);
  assert.deepEqual(gateCheckText({ rule: "loadThresholds", limit: 0, actual: 3, met: false }), ["Load thresholds breached at most", "0 breached", "3 breached", "Not met"]);
  assert.deepEqual(gateCheckText({ rule: "loadThresholds", limit: 0, actual: null, met: false }), ["Load thresholds breached at most", "0 breached", "No thresholds", "Not met"]);
  // Other rules keep their text.
  assert.deepEqual(gateCheckText({ rule: "maxFailed", limit: 0, actual: null, met: true }), ["Blocking failures at most", "0", "—", "Met"]);
});
