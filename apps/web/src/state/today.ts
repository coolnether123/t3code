import type { BodyRequest, BodySnapshot, EnvironmentId } from "@t3tools/contracts";
import {
  applyOptimisticBodyRequest,
  applyOptimisticTodayAction,
  createTodayCacheStore,
  decodeToday,
  todayInput,
  type TodayAction,
  type TodayCacheStore,
  type TodayCard,
  type TodayEnvironmentCache,
  type TodayMode,
} from "@t3tools/client-runtime/state/today";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useSyncExternalStore } from "react";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

export type TodayReadPayload = ReturnType<typeof todayInput> & {
  readonly body?: BodyRequest | undefined;
};

export interface TodayReadResponse {
  readonly rows: string;
  readonly body?: BodySnapshot | undefined;
  readonly thread?: string | undefined;
  readonly error?: string | undefined;
  readonly fetchedAt?: number | undefined;
}

export type TodayReadFn = (
  environmentId: EnvironmentId,
  input: TodayReadPayload,
) => Promise<TodayReadResponse | undefined>;

export interface TodayClientController {
  readonly store: TodayCacheStore;
  readonly loadMode: (
    environmentId: EnvironmentId,
    mode: TodayMode,
    options?: { readonly force?: boolean | undefined },
  ) => Promise<boolean>;
  readonly loadBody: (
    environmentId: EnvironmentId,
    options?: { readonly force?: boolean | undefined },
  ) => Promise<boolean>;
  readonly prefetch: (
    environmentId: EnvironmentId,
    options?: { readonly force?: boolean | undefined },
  ) => void;
  readonly act: (
    environmentId: EnvironmentId,
    mode: TodayMode,
    action: TodayAction,
    row?: TodayCard,
    group?: readonly TodayCard[],
  ) => Promise<{
    readonly ok: boolean;
    readonly thread?: string | undefined;
    readonly error?: string | undefined;
  }>;
  readonly logBody: (environmentId: EnvironmentId, request: BodyRequest) => Promise<boolean>;
}

const defaultTodayRead: TodayReadFn = async (environmentId, input) => {
  const result = await runAtomCommand(appAtomRegistry, serverEnvironment.today, {
    environmentId,
    input,
  });
  return result._tag === "Success" ? result.value : undefined;
};

export function createTodayClientController(
  store: TodayCacheStore,
  read: TodayReadFn,
): TodayClientController {
  const modeInFlight = new Map<string, Promise<boolean>>();
  const bodyInFlight = new Map<string, Promise<boolean>>();

  const loadMode: TodayClientController["loadMode"] = async (environmentId, mode, options) => {
    const force = options?.force === true;
    if (!force && !store.isModeStale(environmentId, mode, Date.now())) {
      return true;
    }
    const key = `${environmentId}:${mode}`;
    const existing = modeInFlight.get(key);
    if (existing && !force) {
      return existing;
    }

    store.setModeRefreshing(environmentId, mode, true);
    let task: Promise<boolean> | undefined;
    task = (async () => {
      try {
        const response = await read(
          environmentId,
          todayInput(mode, undefined, undefined, undefined, { refresh: force }),
        );
        if (!response) {
          store.setModeError(environmentId, mode, "unavailable");
          return false;
        }
        if (response.error) {
          store.setModeError(environmentId, mode, response.error);
          return false;
        }
        store.setModeData(environmentId, mode, decodeToday(response.rows), {
          loadedAt: Date.now(),
          fetchedAt: response.fetchedAt,
        });
        return true;
      } catch {
        store.setModeError(environmentId, mode, "unavailable");
        return false;
      } finally {
        if (modeInFlight.get(key) === task) {
          modeInFlight.delete(key);
        }
      }
    })();

    modeInFlight.set(key, task);
    return task;
  };

  const loadBody: TodayClientController["loadBody"] = async (environmentId, options) => {
    const force = options?.force === true;
    if (!force && !store.isBodyStale(environmentId, Date.now())) {
      return true;
    }
    const existing = bodyInFlight.get(environmentId);
    if (existing && !force) {
      return existing;
    }

    store.setBodyRefreshing(environmentId, true);
    let task: Promise<boolean> | undefined;
    task = (async () => {
      try {
        const response = await read(environmentId, {
          mode: "Personal",
          body: { kind: "read" },
          ...(force ? { refresh: true } : {}),
        });
        if (!response || response.error) {
          store.setBodyError(environmentId, response?.error ?? "unavailable");
          return false;
        }
        store.setBodyData(environmentId, response.body ?? null, {
          loadedAt: Date.now(),
          fetchedAt: response.fetchedAt,
        });
        return true;
      } catch {
        store.setBodyError(environmentId, "unavailable");
        return false;
      } finally {
        if (bodyInFlight.get(environmentId) === task) {
          bodyInFlight.delete(environmentId);
        }
      }
    })();

    bodyInFlight.set(environmentId, task);
    return task;
  };

  const prefetch: TodayClientController["prefetch"] = (environmentId, options) => {
    void loadMode(environmentId, "Personal", options);
    void loadMode(environmentId, "Work", options);
    void loadBody(environmentId, options);
  };

  const act: TodayClientController["act"] = async (environmentId, mode, action, row, group) => {
    const previous = store.getSnapshot(environmentId)[mode];
    const hasOptimisticUpdate =
      row !== undefined &&
      (action === "done" ||
        action === "step" ||
        action === "reopen" ||
        action === "undo" ||
        action === "approve");

    if (hasOptimisticUpdate && row) {
      store.setModeData(
        environmentId,
        mode,
        applyOptimisticTodayAction(previous.rows, action, row),
        {
          loadedAt: previous.loadedAt ?? Date.now(),
          fetchedAt: previous.fetchedAt ?? undefined,
        },
      );
    } else {
      store.setModeRefreshing(environmentId, mode, true);
    }

    const rollback = (error: string) => {
      if (hasOptimisticUpdate) {
        store.setModeData(environmentId, mode, previous.rows, {
          loadedAt: previous.loadedAt ?? Date.now(),
          fetchedAt: previous.fetchedAt ?? undefined,
        });
      }
      store.setModeError(environmentId, mode, error);
    };

    try {
      const response = await read(environmentId, todayInput(mode, action, row, group));
      if (!response) {
        rollback("unavailable");
        return { ok: false, error: "unavailable" };
      }
      if (response.error) {
        rollback(response.error);
        return { ok: false, error: response.error };
      }
      store.setModeData(environmentId, mode, decodeToday(response.rows), {
        loadedAt: Date.now(),
        fetchedAt: response.fetchedAt,
      });
      return { ok: true, thread: response.thread };
    } catch {
      rollback("unavailable");
      return { ok: false, error: "unavailable" };
    }
  };

  const logBody: TodayClientController["logBody"] = async (environmentId, request) => {
    const previous = store.getSnapshot(environmentId);
    const hasOptimistic = request.kind === "save" && previous.body !== null;
    if (hasOptimistic) {
      const optimistic = applyOptimisticBodyRequest(previous.body, request, Date.now());
      store.setBodyData(environmentId, optimistic, {
        loadedAt: previous.bodyLoadedAt ?? Date.now(),
        fetchedAt: previous.bodyFetchedAt ?? undefined,
      });
    } else {
      store.setBodyRefreshing(environmentId, true);
    }

    const rollback = (error: string) => {
      if (hasOptimistic) {
        store.setBodyData(environmentId, previous.body, {
          loadedAt: previous.bodyLoadedAt ?? Date.now(),
          fetchedAt: previous.bodyFetchedAt ?? undefined,
        });
      }
      store.setBodyError(environmentId, error);
    };

    try {
      const response = await read(environmentId, { mode: "Personal", body: request });
      if (!response || response.error || !response.body) {
        rollback(response?.error ?? "unavailable");
        return false;
      }
      store.setBodyData(environmentId, response.body, {
        loadedAt: Date.now(),
        fetchedAt: response.fetchedAt,
      });
      return true;
    } catch {
      rollback("unavailable");
      return false;
    }
  };

  return {
    store,
    loadMode,
    loadBody,
    prefetch,
    act,
    logBody,
  };
}

export const webTodayCache = createTodayCacheStore();
export const webTodayController = createTodayClientController(webTodayCache, defaultTodayRead);

export function useTodaySnapshot(
  environmentId: EnvironmentId | null,
  store: TodayCacheStore = webTodayCache,
): TodayEnvironmentCache {
  return useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot(environmentId),
    () => store.getSnapshot(environmentId),
  );
}
