import { useGT } from "gt-react";
import { useSpokenWaiting } from "../../state/spoken";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { ScopedProjectRef, ProjectSectionSortOrder } from "@t3tools/contracts";
import { ChevronDownIcon, Clock3Icon, InfoIcon, MoreHorizontalIcon, PlusIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useSectionLinkStore } from "../../sectionLinkStore";
import { connectClientForSection, type ConnectClient } from "../../connectLinks";
import { SeeInConnectButton } from "../ConnectButtons";
import { cn, randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
  MenuRadioGroup,
  MenuRadioItem,
} from "../ui/menu";
import {
  groupThreadsIntoSections,
  sortProjectSections,
  pinProjectSection,
  projectSectionDropId,
  type ProjectSection,
} from "./projectSections.logic";
import { SidebarWaitingGroup } from "./SidebarWaitingGroup";
import {
  countWaitingBySection,
  resolveWaitingOnYou,
  type WaitingOnYouEntry,
} from "./waitingOnYou.logic";

export interface SidebarProjectSectionsProps {
  readonly onOpenSpoken?: (() => void) | undefined;
  readonly linkedSection?:
    | (ScopedProjectRef & {
        readonly sectionId: string;
        readonly parentSectionId?: string | undefined;
      })
    | null
    | undefined;
  readonly projects: readonly EnvironmentProject[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly workThreads?: readonly EnvironmentThreadShell[];
  readonly workExpanded?: boolean;
  readonly onWorkExpandedChange?: (value: boolean) => void;
  readonly nativeSourceOnly?: boolean;
  readonly onNativeSourceOnlyChange?: (value: boolean) => void;
  readonly canUpdate: (project: ScopedProjectRef) => boolean;
  readonly onUpdate: (
    project: ScopedProjectRef,
    sections: readonly ProjectSection[],
    unsortedSectionCollapsed?: boolean,
    sectionSortOrder?: ProjectSectionSortOrder,
  ) => Promise<boolean>;
  readonly renderThread: (
    thread: EnvironmentThreadShell,
    parent: string,
    waiting?: WaitingOnYouEntry,
  ) => ReactNode;
  readonly onOpenSection: (project: ScopedProjectRef, section: ProjectSection) => void;
  readonly canNest?: (project: ScopedProjectRef) => boolean;
  readonly onNewThread?: (project: ScopedProjectRef, sectionId: string | null) => void;
  readonly onScheduledTasks?:
    | ((project: ScopedProjectRef, sectionId?: string | null) => void)
    | undefined;
  readonly onMakeSchedule?:
    | ((project: ScopedProjectRef, sectionId?: string | null) => void)
    | undefined;
  readonly canMakeSchedule?: (project: ScopedProjectRef) => boolean;
  readonly isSettled?: (thread: EnvironmentThreadShell) => boolean;
}

function SectionGroup(props: {
  readonly project: ScopedProjectRef;
  readonly section: ProjectSection | null;
  readonly connectClient?: ConnectClient | null;
  readonly canUpdate: boolean;
  readonly count: number;
  readonly waiting: number;
  readonly collapsed: boolean;
  readonly children: ReactNode;
  readonly onToggle: () => void;
  readonly onRename: () => void;
  readonly onDelete: () => void;
  readonly onReorder: (direction: -1 | 1) => void;
  readonly onOpen: () => void;
  readonly onCreateChild: (() => void) | undefined;
  readonly onNewThread: (() => void) | undefined;
  readonly onScheduledTasks: (() => void) | undefined;
  readonly onMakeSchedule: (() => void) | undefined;
  readonly canMakeSchedule: boolean;
  readonly first: boolean;
  readonly last: boolean;
  readonly reveal?: object | null | undefined;
  readonly waitingReveal: object | null;
}) {
  const gt = useGT();
  const name = props.section?.name ?? "Unsorted";
  const collapsed = props.collapsed;
  const id = projectSectionDropId(props.project, props.section?.id ?? null);
  const { setNodeRef, isOver } = useDroppable({ id, disabled: !props.canUpdate });
  const headerRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scroll the mounted header after expanding its section.
  useLayoutEffect(() => {
    if (props.waitingReveal) headerRef.current?.scrollIntoView({ block: "start" });
  }, [props.waitingReveal]);
  const {
    setNodeRef: setDragNodeRef,
    transform,
    attributes,
    listeners,
  } = useDraggable({
    id,
    disabled: !props.canUpdate || props.section === null,
    data: { sectionDrag: { project: props.project, sectionId: props.section?.id } },
  });
  return (
    <li
      ref={(node) => {
        setNodeRef(node);
        if (node && props.reveal) node.scrollIntoView({ block: "center" });
      }}
      style={
        transform
          ? {
              transform: `translate3d(0, ${transform.y}px, 0)`,
              position: "relative",
              zIndex: 1,
            }
          : undefined
      }
      data-project-section={props.section?.id ?? "unsorted"}
      className={cn("rounded-md pb-1", isOver && "bg-primary/10 ring-1 ring-primary/40")}
    >
      <div
        ref={(node) => {
          headerRef.current = node;
          setDragNodeRef(node);
        }}
        className="group/section-header flex min-h-8 items-center gap-1 px-1"
      >
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${name} section`}
          aria-expanded={!collapsed}
          onClick={props.onToggle}
          disabled={!props.canUpdate}
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0", collapsed && "-rotate-90")}
          />
        </Button>
        <button
          {...(props.section && props.canUpdate ? attributes : undefined)}
          {...listeners}
          type="button"
          data-sidebar-row={id}
          aria-label={`${name} section`}
          onClick={props.section ? props.onOpen : props.onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left text-xs font-medium text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <span
            data-waiting-mark={props.waiting > 0 || undefined}
            className={cn(
              "text-3xs tabular-nums",
              props.waiting > 0 &&
                "rounded-sm bg-warning/15 font-semibold text-warning-foreground ring-2 ring-warning/15",
            )}
          >
            {props.waiting || props.count}
          </span>
        </button>
        {props.section ? (
          <div
            data-section-actions
            className="hidden shrink-0 items-center gap-1 group-hover/section-header:flex group-focus-within/section-header:flex has-[[data-popup-open]]:flex pointer-coarse:flex"
          >
            {props.connectClient ? (
              <SeeInConnectButton client={props.connectClient} compact />
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`About ${{ name }} section`}
              onClick={props.onOpen}
            >
              <InfoIcon aria-hidden />
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Manage ${{ name }} section`}
                  />
                }
              >
                <MoreHorizontalIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                {props.onScheduledTasks ? (
                  <MenuItem onClick={props.onScheduledTasks}>
                    <Clock3Icon aria-hidden />
                    {gt` Scheduled tasks`}
                  </MenuItem>
                ) : null}
                {props.onMakeSchedule ? (
                  <MenuItem disabled={!props.canMakeSchedule} onClick={props.onMakeSchedule}>
                    <PlusIcon aria-hidden />
                    {gt` Make schedule`}
                  </MenuItem>
                ) : null}
                {props.onScheduledTasks || props.onMakeSchedule ? <MenuSeparator /> : null}
                <MenuItem
                  disabled={!props.canUpdate}
                  onClick={props.onRename}
                >{gt`Rename section`}</MenuItem>
                {props.onCreateChild ? (
                  <MenuItem
                    disabled={!props.canUpdate}
                    onClick={props.onCreateChild}
                  >{gt`Create child section`}</MenuItem>
                ) : null}
                <MenuItem
                  disabled={!props.canUpdate || props.first}
                  onClick={() => props.onReorder(-1)}
                >{gt`Move section up`}</MenuItem>
                <MenuItem
                  disabled={!props.canUpdate || props.last}
                  onClick={() => props.onReorder(1)}
                >{gt`Move section down`}</MenuItem>
                <MenuItem
                  disabled={!props.canUpdate}
                  variant="destructive"
                  onClick={props.onDelete}
                >{gt`Delete section`}</MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        ) : null}
      </div>
      {props.onNewThread ? (
        <div className="pb-1 pl-8">
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt`New chat in ${{ name }}`}
            onClick={props.onNewThread}
          >
            <PlusIcon aria-hidden />
            {gt` New chat`}
          </Button>
        </div>
      ) : null}
      {!collapsed ? (
        <ul role="presentation" className="flex min-h-3 flex-col gap-px">
          {props.children}
        </ul>
      ) : null}
    </li>
  );
}

type Editor = {
  readonly project: EnvironmentProject;
  readonly section: ProjectSection | null;
  readonly deleting: boolean;
  readonly parentSectionId?: string;
};

export function SidebarProjectSections(props: SidebarProjectSectionsProps) {
  const gt = useGT();
  const available = Boolean(props.onOpenSpoken);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedSettled, setExpandedSettled] = useState<ReadonlySet<string>>(new Set());
  const [localWorkExpanded, setLocalWorkExpanded] = useState(false);
  const workExpanded = props.workExpanded ?? localWorkExpanded;
  const waiting = resolveWaitingOnYou(props.projects, props.threads, props.isSettled);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Spoken route reads this sidebar's filtered waiting list.
  useLayoutEffect(() => {
    if (!available) return;
    useSpokenWaiting.setState({ entries: waiting });
    return () => {
      useSpokenWaiting.setState({ entries: [] });
    };
  }, [available, waiting]);
  const byThread = new Map(waiting.map((entry) => [entry.thread, entry]));
  const [revealed, setRevealed] = useState<{ id: string } | null>(null);
  const revealWaiting = (entry: WaitingOnYouEntry) => {
    const project = props.projects.find(
      (p) => p.environmentId === entry.thread.environmentId && p.id === entry.thread.projectId,
    )!;
    const ref = scopeProjectRef(project.environmentId, project.id);
    const sections = project.sections ?? [];
    const parentId = sections.find((section) => section.id === entry.sectionId)?.parentSectionId;
    const expand = (section: ProjectSection) =>
      section.collapsed && (section.id === entry.sectionId || section.id === parentId);
    const unsorted = entry.sectionId === null && project.unsortedSectionCollapsed;
    if (props.canUpdate(ref) && (unsorted || sections.some(expand))) {
      void props.onUpdate(
        ref,
        sections.map((section) => (expand(section) ? { ...section, collapsed: false } : section)),
        unsorted ? false : undefined,
      );
    }
    setRevealed({ id: projectSectionDropId(ref, entry.sectionId) });
  };
  const startEdit = (
    project: EnvironmentProject,
    section: ProjectSection | null,
    deleting = false,
    parentSectionId?: string,
  ) => {
    setEditor({ project, section, deleting, ...(parentSectionId ? { parentSectionId } : {}) });
    setName(section?.name ?? "");
    setError(null);
  };
  const save = async () => {
    if (editor === null || saving) return;
    const project = props.projects.find(
      (candidate) =>
        candidate.environmentId === editor.project.environmentId &&
        candidate.id === editor.project.id,
    );
    if (!project) return;
    const sections = project.sections ?? [];
    const trimmed = name.trim();
    if (
      !editor.deleting &&
      (!trimmed ||
        sections.some(
          (section) =>
            section.id !== editor.section?.id &&
            section.parentSectionId ===
              (editor.section?.parentSectionId ?? editor.parentSectionId) &&
            section.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase(),
        ))
    ) {
      setError(trimmed ? gt`A section with that name already exists.` : gt`Enter a section name.`);
      return;
    }
    const next = editor.deleting
      ? sections
          .filter((section) => section.id !== editor.section?.id)
          .map((section) =>
            section.parentSectionId === editor.section?.id
              ? { ...section, parentSectionId: undefined }
              : section,
          )
      : editor.section
        ? sections.map((section) =>
            section.id === editor.section?.id ? { ...section, name: trimmed } : section,
          )
        : [
            ...sections,
            {
              id: randomUUID(),
              name: trimmed,
              collapsed: false,
              ...(editor.parentSectionId ? { parentSectionId: editor.parentSectionId } : {}),
            },
          ];
    setSaving(true);
    const saved = await props.onUpdate(scopeProjectRef(project.environmentId, project.id), next);
    setSaving(false);
    if (saved) setEditor(null);
  };
  return (
    <>
      <SidebarWaitingGroup
        onOpenSpoken={props.onOpenSpoken}
        entries={waiting}
        onReveal={revealWaiting}
      />
      {(props.workThreads?.length ?? 0) > 0 ? (
        <li className="pt-2" data-otis-work-group>
          <Button
            size="sm"
            variant="ghost-muted"
            aria-expanded={workExpanded}
            onClick={() => {
              setLocalWorkExpanded(!workExpanded);
              props.onWorkExpandedChange?.(!workExpanded);
            }}
          >{gt`Otis work (${{ length: props.workThreads!.length }})`}</Button>
          {workExpanded ? (
            <ul role="presentation">
              {props.workThreads!.map((thread) =>
                props.renderThread(thread, "otis-work-visual-group"),
              )}
            </ul>
          ) : null}
        </li>
      ) : null}
      {props.projects.map((project) => {
        const projectRef = scopeProjectRef(project.environmentId, project.id);
        const projectThreads = props.threads.filter(
          (thread) =>
            thread.environmentId === project.environmentId && thread.projectId === project.id,
        );
        const sections = sortProjectSections(
          project.sections ?? [],
          projectThreads,
          project.sectionSortOrder,
        );
        const groups = groupThreadsIntoSections(
          sections,
          projectThreads,
          project.unsortedSectionCollapsed ?? false,
          props.nativeSourceOnly ?? false,
        );
        const canUpdate = props.canUpdate(projectRef);
        const waitingBySection = countWaitingBySection(project, waiting);
        const renderGroup = (group: (typeof groups)[number]): ReactNode => {
          if (group.name === "Otis work") return null;
          const section =
            group.id === null ? null : sections.find((entry) => entry.id === group.id)!;
          const children = section
            ? groups.filter(
                (entry) =>
                  entry.id !== null &&
                  "parentSectionId" in entry &&
                  entry.parentSectionId === section.id,
              )
            : [];
          const siblings = sections.filter(
            (entry) => entry.parentSectionId === section?.parentSectionId,
          );
          const siblingIndex = siblings.findIndex((entry) => entry.id === section?.id);
          const parent = projectSectionDropId(projectRef, group.id);
          const isSettled =
            props.isSettled ??
            ((thread: EnvironmentThreadShell) => thread.settledOverride === "settled");
          const settled = group.threads.filter(isSettled);
          const active = group.threads.filter((thread) => !isSettled(thread));
          const reveal = revealed?.id === parent ? revealed : null;
          const revealChild = children.some(
            (child) => projectSectionDropId(projectRef, child.id) === revealed?.id,
          );
          const showSettled = expandedSettled.has(parent);
          const linked =
            props.linkedSection?.environmentId === project.environmentId &&
            props.linkedSection.projectId === project.id &&
            (props.linkedSection.sectionId === group.id ||
              props.linkedSection.parentSectionId === group.id);
          return (
            <SectionGroup
              key={group.id ?? "unsorted"}
              project={projectRef}
              section={section}
              connectClient={
                section ? connectClientForSection(project.sections ?? [], section.id) : null
              }
              canUpdate={canUpdate}
              canMakeSchedule={props.canMakeSchedule?.(projectRef) ?? false}
              onScheduledTasks={
                props.onScheduledTasks
                  ? () => props.onScheduledTasks?.(projectRef, group.id)
                  : undefined
              }
              onMakeSchedule={
                props.onMakeSchedule
                  ? () => props.onMakeSchedule?.(projectRef, group.id)
                  : undefined
              }
              count={
                active.length +
                children.reduce(
                  (count, entry) =>
                    count + entry.threads.filter((thread) => !isSettled(thread)).length,
                  0,
                )
              }
              waiting={waitingBySection.get(group.id) ?? 0}
              reveal={
                linked && props.linkedSection?.sectionId === group.id ? props.linkedSection : null
              }
              waitingReveal={reveal}
              collapsed={linked || reveal || revealChild ? false : group.collapsed}
              first={siblingIndex === 0}
              last={siblingIndex === siblings.length - 1}
              onOpen={() => {
                if (section) props.onOpenSection(projectRef, section);
              }}
              onNewThread={
                props.onNewThread
                  ? () => {
                      props.onNewThread?.(projectRef, group.id);
                    }
                  : undefined
              }
              onCreateChild={
                section && !section.parentSectionId && props.canNest?.(projectRef)
                  ? () => startEdit(project, null, false, section.id)
                  : undefined
              }
              onToggle={() => {
                void props
                  .onUpdate(
                    projectRef,
                    section
                      ? sections.map((candidate) =>
                          candidate.id === section.id
                            ? {
                                ...candidate,
                                collapsed:
                                  linked || reveal || revealChild ? true : !candidate.collapsed,
                              }
                            : candidate,
                        )
                      : sections,
                    section ? undefined : reveal ? true : !group.collapsed,
                  )
                  .then((saved) => {
                    if (saved && (reveal || revealChild)) setRevealed(null);
                    if (saved && linked) useSectionLinkStore.setState({ target: null });
                  });
              }}
              onRename={() => startEdit(project, section)}
              onDelete={() => startEdit(project, section, true)}
              onReorder={(direction) => {
                if (section)
                  void props.onUpdate(
                    projectRef,
                    pinProjectSection(sections, section.id, siblings[siblingIndex + direction]!.id),
                    undefined,
                    "manual",
                  );
              }}
            >
              {active
                .filter((thread) => byThread.has(thread))
                .map((thread) => props.renderThread(thread, parent, byThread.get(thread)))}
              {active
                .filter((thread) => !byThread.has(thread))
                .map((thread) => props.renderThread(thread, parent))}
              {settled.length > 0 ? (
                <li className="px-2">
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    aria-expanded={showSettled}
                    onClick={() =>
                      setExpandedSettled((previous) => {
                        const next = new Set(previous);
                        if (next.has(parent)) next.delete(parent);
                        else next.add(parent);
                        return next;
                      })
                    }
                  >{gt`Settled (${{ length: settled.length }})`}</Button>
                  {showSettled ? (
                    <ul role="presentation">
                      {settled.map((thread) => props.renderThread(thread, parent))}
                    </ul>
                  ) : null}
                </li>
              ) : null}
              {children.length ? (
                <li role="presentation" className="ml-3 border-l border-sidebar-border pl-1">
                  <ul role="presentation">{children.map(renderGroup)}</ul>
                </li>
              ) : null}
            </SectionGroup>
          );
        };
        return (
          <li key={`${project.environmentId}:${project.id}`} className="pt-2">
            <div className="flex items-center gap-1 px-2 pb-1">
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground">
                {project.title}
              </span>
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Manage ${{ title: project.title }} project`}
                    />
                  }
                >
                  <MoreHorizontalIcon aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuRadioGroup value={project.sectionSortOrder ?? "recent"}>
                    {(
                      [
                        ["recent", "Recent first (default)"],
                        ["alphabetical", "Alphabetical"],
                        ["manual", "My order"],
                      ] as const
                    ).map(([mode, label]) => (
                      <MenuRadioItem
                        key={mode}
                        value={mode}
                        closeOnClick
                        disabled={!canUpdate}
                        onClick={() => {
                          void props.onUpdate(projectRef, project.sections ?? [], undefined, mode);
                        }}
                      >
                        {label}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                  <MenuItem
                    disabled={!canUpdate}
                    onClick={() => {
                      void props.onUpdate(
                        projectRef,
                        (project.sections ?? []).map(
                          ({ sidebarOrder: _order, ...section }) => section,
                        ),
                        undefined,
                        "recent",
                      );
                    }}
                  >{gt`Reset section order`}</MenuItem>
                  {props.onScheduledTasks || props.onMakeSchedule ? <MenuSeparator /> : null}
                  {props.onScheduledTasks ? (
                    <MenuItem onClick={() => props.onScheduledTasks?.(projectRef)}>
                      <Clock3Icon aria-hidden />
                      {gt` Scheduled tasks`}
                    </MenuItem>
                  ) : null}
                  {props.onMakeSchedule ? (
                    <MenuItem
                      disabled={!props.canMakeSchedule?.(projectRef)}
                      onClick={() => props.onMakeSchedule?.(projectRef)}
                    >
                      <PlusIcon aria-hidden />
                      {gt` Make schedule`}
                    </MenuItem>
                  ) : null}
                </MenuPopup>
              </Menu>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Create section in ${{ title: project.title }}`}
                disabled={!canUpdate}
                onClick={() => startEdit(project, null)}
              >
                <PlusIcon aria-hidden />
              </Button>
            </div>
            <ul role="presentation" className="flex flex-col gap-px">
              {groups
                .filter((group) => !("parentSectionId" in group) || !group.parentSectionId)
                .map(renderGroup)}
            </ul>
          </li>
        );
      })}
      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setEditor(null);
        }}
      >
        <DialogPopup>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {editor?.deleting
                  ? gt`Delete section?`
                  : editor?.section
                    ? gt`Rename section`
                    : gt`Create section`}
              </DialogTitle>
              <DialogDescription>
                {editor?.deleting
                  ? gt`Chats in ${{ name: editor.section?.name }} will move to Unsorted. Child sections become top-level sections. No chats will be deleted.`
                  : gt`Group chats within this project. Changes appear on every connected device.`}
              </DialogDescription>
            </DialogHeader>
            {!editor?.deleting ? (
              <div className="px-6 pb-4">
                <Input
                  aria-label={gt`Section name`}
                  autoFocus
                  maxLength={100}
                  value={name}
                  disabled={saving}
                  onChange={(event) => setName(event.target.value)}
                />
                {error ? (
                  <p role="alert" className="mt-2 text-xs text-error">
                    {error}
                  </p>
                ) : null}
              </div>
            ) : null}
            <DialogFooter>
              <DialogClose
                render={<Button variant="outline" disabled={saving} />}
              >{gt`Cancel`}</DialogClose>
              <Button
                type="submit"
                variant={editor?.deleting ? "destructive" : "default"}
                disabled={saving}
              >
                {saving ? gt`Saving…` : editor?.deleting ? gt`Delete section` : gt`Save section`}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
