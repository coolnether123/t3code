import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type WorkspaceListFoldersResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ThreadRepositorySections } from "./ThreadRepositorySections";

const state = vi.hoisted(() => ({ listFolders: vi.fn() }));
vi.mock("~/state/filesystem", () => ({
  filesystemEnvironment: {
    listFolders: state.listFolders,
    addTaskFolderRepository: { permissionAtom: () => Atom.make(false) },
  },
  useFilesystemReadAccess: () => ({ canReadFiles: true }),
}));
vi.mock("~/state/entities", () => ({ useQuietThreadProjection: () => null }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => () => {} }));
vi.mock("~/threadRepositoryPinsStore", () => ({
  useThreadRepositoryPins: () => [],
  useThreadRepositoryPinsStore: () => () => {},
}));
vi.mock("../GitActionsControl", () => ({ GitActionsControl: () => null }));

it("discovers repositories when the picker opens and waits before offering stale choices", async () => {
  state.listFolders.mockReset();
  const environmentId = EnvironmentId.make("test-environment");
  const projectId = ProjectId.make("test-project");
  const threadId = ThreadId.make("test-thread");
  const answer = Atom.make<AsyncResult.AsyncResult<WorkspaceListFoldersResult>>(
    AsyncResult.success<WorkspaceListFoldersResult>(
      { folders: [{ name: "removed", path: "/project/removed", state: "git" }] },
      { waiting: true },
    ),
  );
  state.listFolders.mockReturnValue(answer);
  const registry = AtomRegistry.make();
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadRepositorySections
        environmentId={environmentId}
        threadId={threadId}
        projectId={projectId}
        isServerThread
        threadCwd="/project"
        taskFolder={null}
        reachesTracked
        onTaskFolderChange={() => {}}
        explainsEmpty={false}
        showActions={false}
      />
    </RegistryContext.Provider>,
  );
  expect(state.listFolders).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Other repositories..." }).click();
  await expect
    .element(screen.getByRole("menuitem", { name: "Loading repositories..." }))
    .toBeVisible();
  expect(state.listFolders).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, discovery: "scan" },
  });
  await expect.element(screen.getByRole("menuitem", { name: "removed" })).not.toBeInTheDocument();

  await act(() =>
    registry.set(
      answer,
      AsyncResult.success<WorkspaceListFoldersResult>({
        folders: [{ name: "new clone", path: "/project/new-clone", state: "git" }],
      }),
    ),
  );
  await expect.element(screen.getByRole("menuitem", { name: "new clone" })).toBeEnabled();
});
