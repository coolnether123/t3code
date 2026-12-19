import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Outlet, createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { ReadAloudBar } from "../components/chat/ReadAloudBar";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import {
  buildThreadRouteParams,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { getReadAloudOrigin, readAloudController } from "../speech/readAloud";

function GlobalReadAloudDock({
  shownTarget,
  modalOpen,
}: {
  readonly shownTarget: ThreadRouteTarget | null;
  readonly modalOpen: boolean;
}) {
  const navigate = useNavigate();
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const active =
    state.status === "loading" ||
    state.status === "ready" ||
    state.status === "playing" ||
    state.status === "paused";
  if (!active || !state.id || state.id === "read-aloud-preview") return null;

  const origin = getReadAloudOrigin(state.id);
  const currentThreadKey =
    !modalOpen && shownTarget?.kind === "server" ? scopedThreadKey(shownTarget.threadRef) : null;
  const onOriginatingChat =
    currentThreadKey !== null &&
    (origin?.routeThreadKey === currentThreadKey || state.id.startsWith(`${currentThreadKey}:`));

  if (onOriginatingChat) return null;

  return (
    <div
      data-global-read-aloud-dock="true"
      className="pointer-events-none fixed inset-x-0 bottom-3 z-90 flex justify-center px-4"
    >
      <div className="pointer-events-auto w-full max-w-2xl shadow-lg">
        <ReadAloudBar
          docked
          onBackToChat={
            origin
              ? () => {
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(origin.threadRef),
                  });
                }
              : undefined
          }
        />
      </div>
    </div>
  );
}

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
      <GlobalReadAloudDock shownTarget={shownTarget} modalOpen={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
