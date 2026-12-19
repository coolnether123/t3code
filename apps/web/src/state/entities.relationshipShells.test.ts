import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { selectThreadRelationshipShells } from "./entities";

const shell = (id: string, parentThreadId: string | null = null, rootThreadId?: string) =>
  ({
    id,
    forkedFrom: null,
    lineage: {
      rootThreadId: rootThreadId ?? (parentThreadId === null ? id : "root"),
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "fork",
    },
  }) as unknown as OrchestrationV2ThreadShell;

const threadId = "current" as OrchestrationV2ThreadShell["id"];

describe("selectThreadRelationshipShells", () => {
  it("keeps the thread, its ancestry (parent/grandparent/root), siblings, children, and projection-named threads", () => {
    const threads = [
      shell("root", null, "root"),
      shell("grandparent", "root", "root"),
      shell("parent", "grandparent", "root"),
      shell("current", "parent", "root"),
      shell("sibling", "parent", "root"),
      shell("child", "current", "root"),
      shell("subagent-child", null, "subagent-child"),
      shell("workflow-member", null, "workflow-member"),
      shell("transfer-source", null, "transfer-source"),
      shell("unrelated", null, "unrelated"),
      shell("grandchild", "child", "root"),
    ];
    const projection = {
      thread: threads[3],
      subagents: [
        {
          childThreadId: "subagent-child",
          workflow: { agents: [{ childThreadId: "workflow-member" }, {}] },
        },
        { childThreadId: null },
      ],
      contextTransfers: [{ sourceThreadId: "transfer-source", targetThreadId: "current" }],
    } as unknown as Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "subagents" | "contextTransfers"
    >;

    expect(
      selectThreadRelationshipShells(threadId, projection, threads).map((thread) => thread.id),
    ).toEqual([
      "root",
      "grandparent",
      "parent",
      "current",
      "sibling",
      "child",
      "subagent-child",
      "workflow-member",
      "transfer-source",
    ]);
  });
});
