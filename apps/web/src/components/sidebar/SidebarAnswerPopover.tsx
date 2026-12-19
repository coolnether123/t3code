import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { Popover, PopoverPopup, PopoverTitle } from "~/components/ui/popover";
import { QuickAnswerBody, sidebarWaiting, type SidebarWaiting } from "./QuickAnswerBody";

export { sidebarWaiting, type SidebarWaiting };

export function useSidebarAnswerAnchor(enabled: boolean) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keepOpen = useRef(false);
  const pointerInside = useRef(false);
  const restoringFocus = useRef(false);

  const cancelClose = () => clearTimeout(timer.current);
  const close = (restore = false) => {
    cancelClose();
    if (restore && anchor && popup.current?.contains(document.activeElement)) {
      restoringFocus.current = true;
      anchor.focus({ preventScroll: true });
      restoringFocus.current = false;
    }
    setAnchor(null);
    keepOpen.current = false;
    pointerInside.current = false;
  };
  const scheduleClose = () => {
    cancelClose();
    timer.current = setTimeout(() => {
      if (
        !keepOpen.current &&
        !pointerInside.current &&
        !popup.current?.contains(document.activeElement)
      ) {
        setAnchor(null);
      }
    }, 400);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the pointer timer when its sidebar row unmounts
  useEffect(() => () => clearTimeout(timer.current), []);

  return {
    anchor: enabled ? anchor : null,
    popup,
    close,
    setKeepOpen(value: boolean) {
      keepOpen.current = value;
    },
    enterPopup() {
      pointerInside.current = true;
      cancelClose();
    },
    leavePopup() {
      pointerInside.current = false;
      scheduleClose();
    },
    open(element: HTMLElement) {
      if (!enabled || restoringFocus.current) return;
      cancelClose();
      if (anchor === null) keepOpen.current = false;
      setAnchor(element);
    },
    scheduleClose,
    onRowKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (!anchor || event.target !== event.currentTarget) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      } else if (event.key === "Tab" && !event.shiftKey) {
        const first =
          popup.current?.querySelector<HTMLElement>("textarea:not(:disabled)") ??
          popup.current?.querySelector<HTMLElement>("button[data-answer-action]:not(:disabled)") ??
          popup.current?.querySelector<HTMLElement>("button:not(:disabled)");
        if (first) {
          event.preventDefault();
          first.focus();
        }
      }
    },
  };
}

type AnswerAnchor = ReturnType<typeof useSidebarAnswerAnchor>;

export function SidebarAnswerPopover({
  anchor,
  thread,
  waiting,
  onOpenChat,
}: {
  anchor: AnswerAnchor;
  thread: EnvironmentThreadShell;
  waiting: SidebarWaiting;
  onOpenChat: (ref: ScopedThreadRef) => void;
}) {
  const draftPresent = useRef(false);

  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        if (!open && details.reason === "escape-key") anchor.close(true);
        if (!open && details.reason === "outside-press" && !draftPresent.current) anchor.close();
      }}
    >
      <PopoverPopup
        ref={anchor.popup}
        anchor={anchor.anchor}
        side="right"
        align="start"
        sideOffset={6}
        width="md"
        initialFocus={false}
        finalFocus={false}
        onPointerEnter={anchor.enterPopup}
        onPointerLeave={anchor.leavePopup}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) anchor.scheduleClose();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          anchor.close(true);
        }}
      >
        <div className="flex flex-col gap-3">
          <PopoverTitle>{thread.title}</PopoverTitle>
          <QuickAnswerBody
            thread={thread}
            waiting={waiting}
            onOpenChat={onOpenChat}
            onAnswered={() => anchor.close(true)}
            onKeepOpenChange={anchor.setKeepOpen}
            onDraftPresentChange={(hasDraft) => {
              draftPresent.current = hasDraft;
            }}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}
