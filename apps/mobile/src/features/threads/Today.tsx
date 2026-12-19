import { useGT } from "gt-react-native";
import { useState, useEffect, useEffectEvent } from "react";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { LegendList } from "@legendapp/list/react-native";
import { Modal, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  decodeToday,
  inSorting,
  ticketLine,
  todayInput,
  type TodayMode,
  type TodayAction,
  type TodayCard,
} from "@t3tools/client-runtime/state/today";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

export function Today({ environmentId }: { environmentId: EnvironmentId }) {
  const [visible, show] = useState(false);
  const gt = useGT();
  const [mode, setMode] = useState<TodayMode>("Personal");
  const [sorting, sort] = useState(false);
  const [rows, setRows] = useState<readonly TodayCard[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const select = useSelectWorkspaceDetail();
  async function load(next: TodayMode, action?: TodayAction, item?: TodayCard) {
    if (busy) return;
    setBusy(true);
    setError("");
    if (mode !== next) {
      setRows([]);
      setMode(next);
    }
    try {
      const result = await runAtomCommand(appAtomRegistry, serverEnvironment.today, {
        environmentId,
        input: todayInput(next, action, item),
      });
      setBusy(false);
      if (result._tag !== "Success") {
        setError(gt`Refresh Today to try again.`);
        return;
      }
      if (result.value.error) {
        setError(result.value.error);
        return;
      }
      setRows(decodeToday(result.value.rows));
      if (result.value.thread) {
        show(false);
        select({
          name: "Thread",
          params: { environmentId, threadId: ThreadId.make(result.value.thread) },
        });
      }
    } catch {
      setError(gt`Today is unavailable. Refresh to try again.`);
      setBusy(false);
    }
  }
  const refresh = useEffectEvent(() => {
    if (visible && !busy && !error) void load(mode);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the refresh timer while mounted so changes on the other device appear here.
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(refresh, 15000);
    return () => clearInterval(timer);
  }, [visible]);
  const button = (label: string, press: () => void, active = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      className={active ? "rounded-xl bg-blue-700 p-3" : "rounded-xl bg-muted p-3"}
      onPress={press}
      disabled={busy}
    >
      <Text className={active ? "font-semibold text-white" : "font-semibold text-foreground"}>
        {label}
      </Text>
    </Pressable>
  );
  return (
    <>
      {button(gt`Today`, () => {
        show(true);
        void load(mode);
      })}
      <Modal visible={visible} onRequestClose={() => show(false)} animationType="slide">
        <SafeAreaView className="flex-1 bg-background px-3">
          <View className="flex-row items-center justify-between py-2">
            <Text className="text-2xl font-bold text-foreground">{gt`Today`}</Text>
            {button(gt`Refresh`, () => void load(mode))}
            {button(gt`Close`, () => show(false))}
          </View>
          <View className="flex-row flex-wrap gap-2">
            {button(gt`Personal`, () => void load("Personal"), mode === "Personal")}
            {button(gt`Work`, () => void load("Work"), mode === "Work")}
            {button(sorting ? gt`Back` : gt`Sorting check`, () => sort(!sorting), sorting)}
          </View>
          <Text className="text-foreground">{error || (busy ? gt`Checking…` : "")}</Text>
          <LegendList
            renderScrollComponent={NativeScrollView}
            data={rows.filter((r) => inSorting(r) === sorting)}
            keyExtractor={(r) => r.id}
            refreshing={busy}
            onRefresh={() => void load(mode)}
            renderItem={({ item: r }) => {
              const act = (label: string, action: TodayAction) =>
                button(label, () => void load(mode, action, r));
              return (
                <View className="mb-3 gap-2 rounded-2xl border border-border p-4">
                  <Text className="text-muted-foreground">
                    {sorting ? r.state : r.band} · {r.section} · {r.title} {r.latest}
                  </Text>
                  {r.why ? <Text className="text-foreground">{r.why}</Text> : null}
                  <Text className="text-lg font-semibold text-foreground">{r.proof || r.next}</Text>
                  {r.options && r.options.length > 0 ? (
                    <View className="gap-1.5">
                      {r.options.map((option) => (
                        <Pressable
                          key={`${option.label}-${option.action ?? ""}-${option.detail ?? ""}`}
                          accessibilityRole="button"
                          disabled={busy}
                          className={
                            option.recommended
                              ? "rounded-xl border border-blue-500/40 bg-blue-500/10 p-2.5"
                              : "rounded-xl border border-border bg-muted/50 p-2.5"
                          }
                          onPress={() => void load(mode, option.action ?? "talk", r)}
                        >
                          <Text className="font-semibold text-foreground">
                            {option.label}
                            {option.recommended ? ` · ${gt`Recommended`}` : ""}
                          </Text>
                          {option.detail ? (
                            <Text className="text-muted-foreground">{option.detail}</Text>
                          ) : null}
                        </Pressable>
                      ))}
                    </View>
                  ) : null}
                  <Text className="text-foreground">{r.changed}</Text>
                  {r.move ? <Text className="text-foreground">{ticketLine(r)}</Text> : null}
                  <Text className="text-foreground">{r.fix}</Text>
                  {r.draft ? <Text className="text-foreground">{r.draft}</Text> : null}
                  <View className="flex-row flex-wrap gap-1">
                    {sorting ? (
                      act("Reopen", "reopen")
                    ) : (
                      <>
                        {act("Done", "done")}
                        {act("I did my part", "step")}
                      </>
                    )}
                    {r.draft && !r.approved && !sorting
                      ? act(gt`Approve draft only`, "approve")
                      : null}
                    {r.undo ? act("Undo", "undo") : null}
                    {act("Start chat", "chat")}
                    {act("Talk it through", "talk")}
                  </View>
                </View>
              );
            }}
          />
        </SafeAreaView>
      </Modal>
    </>
  );
}
