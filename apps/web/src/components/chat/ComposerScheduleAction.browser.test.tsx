import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { ComposerScheduleAction } from "./ComposerFooterControls";

const permissions = new Map<string, Atom.Writable<boolean>>();
const environmentId = EnvironmentId.make("remote");
const projectId = ProjectId.make("current-project");

function setup() {
  permissions.clear();
  permissions.set(environmentId, Atom.make(true));
}

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
    },
  };
});

vi.mock(import("../settings/ScheduledTasksSettings"), () => ({
  ScheduledTaskCreateDialog: (props: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    sectionId?: string | null | undefined;
    prompt?: string | undefined;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label="Create scheduled task">
      <output aria-label="Destination">{`${props.environmentId}/${props.projectId}`}</output>
      <output aria-label="Section">{props.sectionId ?? "No section"}</output>
      <textarea aria-label="Scheduled prompt" value={props.prompt} readOnly />
      <button type="button" onClick={props.onClose}>
        Cancel
      </button>
    </div>
  ),
}));

it("opens the existing editor with the current draft and destination without submitting or clearing", async () => {
  setup();
  const submit = vi.fn((event: React.SubmitEvent<HTMLFormElement>) => event.preventDefault());
  const initialPrompt = "Earlier draft";
  const currentPrompt = "  Review open issues\nKeep this second line.  ";
  const composer = (prompt: string, selectedProject = projectId) => (
    <form onSubmit={submit}>
      <textarea aria-label="Draft" value={prompt} readOnly />
      <ComposerScheduleAction
        environmentId={environmentId}
        projectId={selectedProject}
        sectionId="client"
        prompt={prompt}
        disabled={false}
      />
    </form>
  );
  await using screen = await render(composer(initialPrompt, ProjectId.make("previous-project")));
  await screen.rerender(composer(currentPrompt));
  await userEvent.click(screen.getByRole("button", { name: "Make schedule" }));
  await expect.element(screen.getByRole("dialog")).toBeVisible();
  await expect.element(screen.getByRole("status", { name: "Section" })).toHaveTextContent("client");
  await expect
    .element(screen.getByRole("status", { name: "Destination" }))
    .toHaveTextContent(`${environmentId}/${projectId}`);
  await expect
    .element(screen.getByRole("textbox", { name: "Scheduled prompt" }))
    .toHaveValue(currentPrompt);
  await expect
    .element(screen.getByRole("textbox", { name: "Draft", exact: true }))
    .toHaveValue(currentPrompt);
  expect(submit).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: "Draft", exact: true }))
    .toHaveValue(currentPrompt);
  expect(submit).not.toHaveBeenCalled();
});

it("requires text, a project, an available environment and its current create permission", async () => {
  setup();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const action = (prompt: string, selectedProject: ProjectId | null, disabled = false) => (
    <RegistryContext.Provider value={registry}>
      <ComposerScheduleAction
        environmentId={environmentId}
        projectId={selectedProject}
        prompt={prompt}
        disabled={disabled}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(action("   \n", projectId));
  const create = screen.getByRole("button", { name: "Make schedule" });
  await expect.element(create).toBeDisabled();
  await screen.rerender(action("Review issues", null));
  await expect.element(create).toBeDisabled();
  await screen.rerender(action("Review issues", projectId, true));
  await expect.element(create).toBeDisabled();
  await screen.rerender(action("Review issues", projectId));
  await expect.element(create).toBeEnabled();
  await act(() => registry.set(permissions.get(environmentId)!, false));
  await expect.element(create).toBeDisabled();
  await act(() => registry.set(permissions.get(environmentId)!, true));
  await expect.element(create).toBeEnabled();
});
