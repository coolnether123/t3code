import { useLocation, useRouter } from "@tanstack/react-router";
import type { MessageId, ScopedThreadRef } from "@t3tools/contracts";
import { threadMessageFromLocation } from "@t3tools/shared/threadLinks";
import { useEffect, useEffectEvent, useLayoutEffect, type RefObject } from "react";
import type { TimelineViewport } from "./timelineViewport";
import { useMessageLinkHistory } from "./citationProcedure";

export function useThreadMessageLink(thread: ScopedThreadRef | null) {
  const router = useRouter();
  const href = useLocation({ select: (l) => l.href });
  const key = useLocation({ select: (l) => l.state.__TSR_key }) ?? href;
  const link = thread && threadMessageFromLocation(href, thread);
  const messageId = link?.messageId;
  const history = useMessageLinkHistory(
    thread && messageId ? { ...thread, key, messageId, wholeMessage: true } : null,
  );
  const cleanHref = link?.cleanHref;
  const finish = () => {
    if (
      cleanHref &&
      router.state.location.href === href &&
      (router.state.location.state.__TSR_key ?? href) === key
    )
      void router.navigate({ href: cleanHref, replace: true, resetScroll: false });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consume an unavailable destination in the router
  useEffect(() => {
    if (!messageId || history._tag === "failed") finish();
  }, [messageId, history._tag, finish]);
  return messageId && history._tag !== "failed" ? { key, messageId, finish } : null;
}

export interface MessageLink {
  key: string;
  messageId: MessageId;
  finish: () => void;
}

export function useMessageLinkHighlight(
  link: MessageLink | null,
  linkedRowId: string | undefined,
  timelineViewportElement: HTMLElement | null,
  viewportRef: RefObject<TimelineViewport | null>,
  ready: boolean,
) {
  const finishMessageLink = useEffectEvent(() => link?.finish());
  const linkKey = link?.key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- position the virtual list after it has measured the linked row
  useLayoutEffect(() => {
    if (!linkKey || !linkedRowId || !timelineViewportElement || !ready) return;
    let cancelled = false;
    let highlight: Animation | undefined;
    const selector = `[data-timeline-row-id="${CSS.escape(linkedRowId)}"]`;
    const land = () => {
      const element = timelineViewportElement.querySelector<HTMLElement>(selector);
      if (!element || cancelled || highlight) return;
      observer.disconnect();
      viewportRef.current?.navigate({ releasesFollow: true });
      element.scrollIntoView({ block: "center", behavior: "instant" });
      const color = "color-mix(in srgb, var(--primary) 22%, transparent)";
      highlight = element.animate(
        [
          { backgroundColor: color },
          { backgroundColor: color, offset: 0.75 },
          {
            backgroundColor: matchMedia("(prefers-reduced-motion: reduce)").matches
              ? color
              : "transparent",
          },
        ],
        1600,
      );
      element.dataset.messageLinkHighlighted = "true";
      highlight.onfinish = () => {
        delete element.dataset.messageLinkHighlighted;
        if (!cancelled) finishMessageLink();
      };
    };
    const observer = new MutationObserver(land);
    observer.observe(timelineViewportElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-timeline-row-id"],
    });
    land();
    return () => {
      cancelled = true;
      observer.disconnect();
      highlight?.cancel();
      const element = timelineViewportElement.querySelector<HTMLElement>(selector);
      if (element) delete element.dataset.messageLinkHighlighted;
    };
  }, [linkedRowId, linkKey, timelineViewportElement, ready, viewportRef]);
}
