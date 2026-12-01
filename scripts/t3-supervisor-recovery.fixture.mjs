import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { shouldRestartChild, startupRelease } from "./t3-supervisor.mjs";

NodeTest.test("supervisor startup leaves incomplete userdata offline", () => {
  for (const phase of ["stopping", "switching", "rolling-back"])
    NodeAssert.equal(startupRelease({ current: "candidate", pending: { phase } }), null);
  NodeAssert.equal(
    startupRelease({ current: "previous", pending: { phase: "restarting" } }),
    "previous",
  );
  NodeAssert.equal(startupRelease({ current: "previous", pending: null }), "previous");
});

NodeTest.test("an unpaused owner can restart its crashed child", () => {
  NodeAssert.equal(shouldRestartChild(false, { exitCode: 1, signalCode: null }), true);
  NodeAssert.equal(shouldRestartChild(true, { exitCode: 1, signalCode: null }), false);
  NodeAssert.equal(shouldRestartChild(false, { exitCode: null, signalCode: null }), false);
});
