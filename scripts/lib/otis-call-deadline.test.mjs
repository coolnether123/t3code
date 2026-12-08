import * as NodeAssert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { runAcceptanceWithDeadline } from "./otis-call-deadline.mjs";

afterEach(() => vi.useRealTimers());

test.each([
  ["an ordinary failure", false],
  ["stuck cleanup", true],
])("captures failure evidence before close with %s", async (_caseName, atDeadline) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const output = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "t3-call-screenshot-synthetic-"),
  );
  const order = [];
  const report = {};
  try {
    const running = runAcceptanceWithDeadline({
      output,
      report,
      timeoutMs: 50,
      run: async (expired) => {
        if (!atDeadline) throw new Error("Synthetic call alert");
        try {
          await expired;
        } finally {
          await new Promise(() => {});
        }
      },
      captureFailure: async () => {
        // Synthetic bytes prove ordering and persistence, not browser rendering.
        await NodeFSP.writeFile(
          NodePath.join(output, "phone-call.png"),
          "synthetic screenshot fixture",
        );
        order.push("saved");
      },
      close: () => {
        order.push("closed");
      },
    });
    await Promise.resolve();
    if (atDeadline) await vi.advanceTimersByTimeAsync(50);
    NodeAssert.equal(await running, false);
    NodeAssert.deepEqual(order, ["saved", "closed"]);
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(output, "phone-call.png"), "utf8"),
      "synthetic screenshot fixture",
    );
  } finally {
    await NodeFSP.rm(output, { recursive: true, force: true });
  }
});

test("bounds a stuck screenshot without losing the partial report or close request", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const output = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "t3-call-screenshot-synthetic-"),
  );
  const report = {};
  let capturing;
  const started = new Promise((resolve) => {
    capturing = resolve;
  });
  let closed = false;
  try {
    const running = runAcceptanceWithDeadline({
      output,
      report,
      timeoutMs: 5000,
      evidenceTimeoutMs: 100,
      run: async () => {
        throw new Error("Synthetic call failure");
      },
      captureFailure: () => {
        capturing();
        return new Promise(() => {});
      },
      close: () => {
        closed = true;
      },
    });
    await started;
    await vi.advanceTimersByTimeAsync(100);
    NodeAssert.equal(await running, false);
    NodeAssert.equal(closed, true);
    const saved = JSON.parse(await NodeFSP.readFile(NodePath.join(output, "report.json"), "utf8"));
    NodeAssert.equal(saved.status, "failed");
    NodeAssert.match(saved.failureEvidenceError, /evidence deadline expired/);
  } finally {
    await NodeFSP.rm(output, { recursive: true, force: true });
  }
});

test.each(["browser setup", "operator heard acknowledgment", "evidence cleanup"])(
  "deadline saves a partial report during stuck %s",
  async (stage) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const output = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-call-deadline-"));
    try {
      const report = { stages: { operatorResult: 123 }, waitingFor: stage };
      const running = runAcceptanceWithDeadline({
        output,
        report,
        timeoutMs: 50,
        run: async (expired) => {
          if (stage === "evidence cleanup") {
            try {
              await expired;
            } finally {
              await new Promise(() => {});
            }
          }
          await new Promise(() => {});
        },
        close: () => new Promise(() => {}),
      });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
      NodeAssert.equal(await running, false);
      const saved = JSON.parse(
        await NodeFSP.readFile(NodePath.join(output, "report.json"), "utf8"),
      );
      NodeAssert.equal(saved.status, "failed");
      NodeAssert.equal(saved.deadlineExpired, true);
      NodeAssert.match(saved.error, /^Acceptance deadline expired/);
      NodeAssert.equal(saved.waitingFor, stage);
      NodeAssert.equal(saved.stages.operatorResult, 123);
    } finally {
      await NodeFSP.rm(output, { recursive: true, force: true });
    }
  },
);

test.each([
  ["successful observations", false],
  ["setup failure", true],
])("checkpoints %s without waiting for the deadline", async (_caseName, failed) => {
  const output = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-call-deadline-"));
  const report = {};
  try {
    const accepted = await runAcceptanceWithDeadline({
      output,
      report,
      timeoutMs: 5000,
      run: async () => {
        const initial = JSON.parse(
          await NodeFSP.readFile(NodePath.join(output, "report.json"), "utf8"),
        );
        NodeAssert.equal(initial.status, "running");
        if (failed) throw new Error("Synthetic setup failure");
        report.status = "passed-observations-needs-parent-acceptance";
      },
      close: () => {},
    });
    NodeAssert.equal(accepted, !failed);
    const saved = JSON.parse(await NodeFSP.readFile(NodePath.join(output, "report.json"), "utf8"));
    NodeAssert.equal(saved.status, report.status);
    if (failed) NodeAssert.equal(saved.status, "failed");
  } finally {
    await NodeFSP.rm(output, { recursive: true, force: true });
  }
});
