import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  VcsProcessExitError,
  WorkspaceFoldersError,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointService from "./CheckpointService.ts";

const root = "/workspace";
const child = "/workspace/child";
const missingProject = new WorkspaceFoldersError({
  operation: "list",
  detail: "Project project:provider-switch was not found.",
});
const unreadableHead = new VcsProcessExitError({
  operation: "resolveCleanHead",
  command: "git",
  cwd: child,
  exitCode: 128,
  detail: "unreadable HEAD",
});

const capture = (
  forThread: WorkspaceFolders.WorkspaceFolders["Service"]["forThread"],
  store: Partial<CheckpointStore.CheckpointStore["Service"]>,
) =>
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = yield* checkpoints.prepareRootRunScope({
      threadId: ThreadId.make("thread:discovery"),
      runId: RunId.make("run:discovery"),
      rootNodeId: NodeId.make("node:discovery"),
      providerThreadId: ProviderThreadId.make("provider-thread:discovery"),
      cwd: root,
      createdAt: yield* DateTime.now,
    });
    return yield* checkpoints.captureBaseline({
      scope,
      ordinalWithinScope: 0,
      thread: { projectId: ProjectId.make("project:provider-switch"), worktreePath: null },
    });
  }).pipe(
    Effect.provide(
      CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread,
              submodules: () => Effect.succeed([]),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)(store),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );

it.effect.each([
  { name: "unresolved project", missing: true, rootRepository: false },
  { name: "plain directory", missing: false, rootRepository: false },
  { name: "root repository without a project record", missing: true, rootRepository: true },
])("uses the root baseline for $name", ({ missing, rootRepository }) =>
  Effect.gen(function* () {
    const probed: string[] = [];
    const captured: string[] = [];
    yield* capture(
      () =>
        missing ? Effect.fail(missingProject) : Effect.succeed({ folders: [], extraRoots: [] }),
      {
        isGitRepository: (cwd) =>
          Effect.sync(() => {
            probed.push(cwd);
            return rootRepository;
          }),
        hasCheckpointRef: () => Effect.succeed(false),
        captureCheckpoint: ({ cwd }) =>
          Effect.sync(() => {
            captured.push(cwd);
            return null;
          }),
      },
    );
    assert.deepEqual(probed, [root]);
    assert.deepEqual(captured, rootRepository ? [root] : []);
  }),
);

it.effect.each(["scan fails", "baseline fails", "dirty baseline succeeds"] as const)(
  "protects a newly discovered repository when its %s",
  (scenario) =>
    Effect.gen(function* () {
      const captured: string[] = [];
      const result = yield* Effect.result(
        capture(
          ({ onDiscovered }) => {
            onDiscovered?.(child);
            return scenario === "scan fails"
              ? Effect.fail(
                  new WorkspaceFoldersError({ operation: "scan", detail: "Incomplete scan." }),
                )
              : Effect.succeed({
                  folders: [{ name: "child", path: child, isGitRepository: true }],
                  extraRoots: [],
                });
          },
          {
            isGitRepository: () => Effect.succeed(false),
            resolveCleanHead: () =>
              scenario === "baseline fails" ? Effect.fail(unreadableHead) : Effect.succeed(null),
            hasCheckpointRef: () => Effect.succeed(false),
            captureCheckpoint: ({ cwd }) =>
              Effect.sync(() => {
                captured.push(cwd);
                return null;
              }),
          },
        ),
      );
      if (scenario === "dirty baseline succeeds") {
        assert.strictEqual(result._tag, "Success");
        assert.deepEqual(captured, [child]);
      } else {
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.instanceOf(result.failure, CheckpointService.DiscoveredRepositoryBaselineError);
          assert.strictEqual(result.failure.cwd, child);
          if (scenario === "baseline fails")
            assert.strictEqual(result.failure.cause, unreadableHead);
        }
      }
    }),
);
