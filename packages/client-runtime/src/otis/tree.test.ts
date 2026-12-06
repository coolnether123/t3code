import { describe, expect, it } from "@effect/vitest";
import { OtisNode } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  applyFleetEvent,
  applyTreeBatch,
  flattenFleet,
  fleetNeedsYou,
  fleetParentCost,
  fleetRowLabels,
  groupSidebarWorkers,
  offlineFleet,
} from "./tree.ts";

const decodeOtisNode = Schema.decodeUnknownSync(OtisNode);

const lane: OtisNode = {
  id: "parent",
  parent: null,
  lane: "work",
  kind: "lane",
  mode: null,
  origin: "host",
  order: 1,
  title: "Work",
  provider: "fixture",
  model: "Test model",
  modelEvidence: "requested",
  effort: null,
  state: "idle",
  stateReason: null,
  stateBy: null,
  observedAt: "2026-11-23T03:14:00Z",
  lastKnown: false,
  waiting: 0,
  tokens: { in: 2, out: 2, cached: 0, total: 4 },
  tokensReason: null,
  costUsd: null,
  costSource: "unpriced",
  sub: { nodes: 0, running: 0, waiting: 0, failedUnseen: 0, tokens: 0 },
  budget: null,
  chat: { host: "t3", environmentId: "home", threadId: "thread" },
  can: ["message"],
  startedAt: "2026-11-23T03:14:00Z",
  endedAt: null,
  seenAt: null,
  settled: false,
  rev: 1,
  tailSeq: 0,
};
describe("fleet rows", () => {
  it("keeps usage records without tokens and historical failures on the wire", () => {
    const decoded = decodeOtisNode({
      ...lane,
      tokens: { in: 0, out: 0, cached: 0, total: 0 },
      apiUsage: { records: 1, pricedRecords: 0, costUsd: null },
      sub: { ...lane.sub, failed: 9 },
    });
    expect(fleetParentCost(decoded)).toEqual({ kind: "unpriced" });
    expect(decoded.sub.failed).toBe(9);
  });

  it.each([
    ["positive tokens", {}, { kind: "unpriced" }],
    [
      "zero measured tokens",
      { tokens: { in: 0, out: 0, cached: 0, total: 0 } },
      { kind: "no-usage" },
    ],
    ["missing tokens", { tokens: null }, { kind: "unknown" }],
    [
      "priced zero",
      { costSource: "api-equivalent-t3", costUsd: 0 },
      { kind: "api-equivalent-t3", usd: 0 },
    ],
    [
      "provider period unknown",
      { costSource: "provider", costUsd: 4 },
      { kind: "provider", usd: 4 },
    ],
    ["model-rate period unknown", { costSource: "priced", costUsd: 4 }, { kind: "priced", usd: 4 }],
  ] satisfies [string, Partial<OtisNode>, ReturnType<typeof fleetParentCost>][])(
    "classifies parent cost with %s",
    (_label, fields, expected) => {
      expect(fleetParentCost({ ...lane, ...fields })).toEqual(expected);
    },
  );

  it("attaches worker chats to their parent or lane and keeps unassigned chats out of the tree", () => {
    const root = { ...lane, id: "lane:work" };
    const child: OtisNode = { ...lane, id: "child", kind: "run", parent: root.id };
    const nested = { ...child, id: "nested", parent: child.id };
    const past = { ...child, id: "past", parent: "missing", settled: true };
    const orphan = { ...past, id: "orphan", lane: "elsewhere" };
    const alias = { ...lane, id: "lane:alias", provider: "t3" };
    const live = new Map([alias, root, child, nested].map((node) => [node.id, node]));
    const { nodes, unassigned } = groupSidebarWorkers(live, [
      past,
      orphan,
      { ...child, title: "stale" },
    ]);
    expect(flattenFleet(nodes, new Set()).map(({ node }) => node.id)).toEqual([root.id]);
    expect(
      flattenFleet(nodes, new Set([root.id, child.id])).map(({ node, depth }) => [node.id, depth]),
    ).toEqual([
      [root.id, 0],
      [child.id, 1],
      [nested.id, 2],
      [past.id, 1],
    ]);
    expect(nodes.get(child.id)).toBe(child);
    expect(unassigned).toEqual([orphan]);
  });
  it("keeps all 499 children behind their fold, then promotes the child needing attention without scrambling its peers", () => {
    const children = Array.from({ length: 499 }, (_, index): OtisNode => ({
      ...lane,
      id: `run-${index}`,
      kind: "run",
      parent: lane.id,
      order: null,
      mode: "task",
      chat: { host: "otis" },
    }));
    const nodes = applyTreeBatch(new Map(), { seq: 1, nodes: [...children.toReversed(), lane] });
    expect(flattenFleet(nodes, new Set()).map((row) => row.node.id)).toEqual([lane.id]);
    const expanded = new Set([lane.id]);
    const before = flattenFleet(nodes, expanded);
    const changed = {
      ...children[2]!,
      rev: 2,
      waiting: 1,
      tokens: { in: 84, out: 16, cached: 4, total: 100 },
    };
    const after = applyTreeBatch(nodes, { seq: 2, nodes: [changed] });
    expect(flattenFleet(after, expanded).map((row) => row.node.id)).toEqual([
      lane.id,
      changed.id,
      ...before.map((row) => row.node.id).filter((id) => id !== lane.id && id !== changed.id),
    ]);
    expect(after.get(children[0]!.id)).toBe(nodes.get(children[0]!.id));
    expect(
      fleetNeedsYou(after, [
        { environmentId: "remote", threadId: "thread", pendingRuntimeRequest: { id: "q" } },
      ]),
    ).toEqual(new Set([changed.id]));
    expect(
      fleetNeedsYou(after, [
        { environmentId: "home", threadId: "thread", pendingRuntimeRequest: { id: "q" } },
      ]),
    ).toEqual(new Set([changed.id, lane.id]));
  });
  it("drops settled nodes, ignores duplicate frames and accepts lower sequences after reset", () => {
    const first = applyFleetEvent(offlineFleet, {
      type: "snapshot",
      nodes: [lane],
      seq: 10,
      load: null,
      waiting: null,
    });
    const second = applyFleetEvent(first, {
      type: "delta",
      nodes: [{ ...lane, rev: 2, settled: true }],
      seq: 11,
    });
    expect(second.nodes.size).toBe(0);
    expect(applyFleetEvent(second, { type: "delta", seq: 10, nodes: [lane] })).toBe(second);
    expect(
      applyFleetEvent(second, { type: "delta", seq: 1, reset: true, nodes: [lane] }).nodes.get(
        lane.id,
      ),
    ).toBe(lane);
  });
  it("labels stopped, failed and last-known rows with their evidence", () => {
    const nodes = new Map([[lane.id, lane]]);
    expect(
      fleetRowLabels({ ...lane, state: "stopped", stateBy: "jared" }, nodes, false).state,
    ).toBe("Stopped by you");
    expect(
      fleetRowLabels({ ...lane, state: "stopped", stateBy: lane.id }, nodes, false).state,
    ).toBe("Stopped by Work");
    expect(
      fleetRowLabels({ ...lane, state: "failed", stateReason: "Process ended" }, nodes, false)
        .state,
    ).toBe("Process ended");
    expect(
      fleetRowLabels({ ...lane, state: "running", lastKnown: true }, nodes, false).state,
    ).toMatch(/Running · last seen 9:14/);
    expect(
      fleetRowLabels(
        { ...lane, tokens: null, tokensReason: "still-running", chat: null },
        nodes,
        false,
      ),
    ).toMatchObject({ tokens: "Still running", chat: "No chat attached" });
  });
});
