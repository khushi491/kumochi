import { test } from "node:test";
import assert from "node:assert/strict";
import { flattenStreamLine, toDeviceMessage } from "../bridge/eve-link.ts";

test("flattens eve dev batched stream lines and maps replies", () => {
  const line = {
    at: "2026-12-15T21:53:55.272Z",
    facts: [
      { data: { kind: "text", value: "Hi there", phase: "reply" }, type: "content.completed" },
      { data: { kind: "reasoning", value: "...", phase: "narration" }, type: "content.completed" },
    ],
  };
  const flat = flattenStreamLine(line);
  assert.equal(flat.length, 2);
  assert.deepEqual(toDeviceMessage(flat[0]), { type: "assistant_text", text: "Hi there", final: true });
  assert.equal(toDeviceMessage(flat[1]), undefined);
  assert.deepEqual(flattenStreamLine({ $eve: "heartbeat" }), []);
  assert.equal(flattenStreamLine({ type: "turn.settled", data: {} }).length, 1);
});
