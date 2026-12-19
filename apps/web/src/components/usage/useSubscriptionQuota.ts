import { subscribeDocumentActivity, getDocumentActivity } from "~/lib/documentActivity";
import { useSyncExternalStore, useEffect, useRef } from "react";
import { UsageDay, type EnvironmentId } from "@t3tools/contracts";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

const quotaDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function useSubscriptionQuota(
  environmentId: EnvironmentId | null,
  account: string,
  refreshAt?: number,
) {
  const minute = useNowMinute();
  const day = UsageDay.make(quotaDay.format(Date.parse(minute + ":00Z")));
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.usageReport({
          environmentId,
          input: {
            mode: "quota",
            sinceDay: day,
            untilDay: day,
            timeZone: "America/Chicago",
            accounts: [account],
            quotaSnapshotOnly: true,
          },
        }),
  );
  const { visible } = useSyncExternalStore(
    subscribeDocumentActivity,
    getDocumentActivity,
    getDocumentActivity,
  );
  const last = useRef({ minute, refreshAt, visible });
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-read saved quota as windows age and on manual refresh
  useEffect(() => {
    const previous = last.current;
    last.current = { minute, refreshAt, visible };
    if (
      !visible ||
      (previous.visible && previous.minute === minute && previous.refreshAt === refreshAt)
    )
      return;
    if (environmentId !== null) refresh();
  }, [environmentId, minute, refresh, refreshAt, visible]);
  return {
    ...query,
    quota: query.error === null && query.data?.mode === "quota" ? query.data : null,
  };
}
