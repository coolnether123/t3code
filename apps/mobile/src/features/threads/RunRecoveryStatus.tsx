import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { environmentThreadDetails } from "../../state/threads";

export function RunRecoveryStatus({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const rows = useAtomValue(environmentThreadDetails.recoveryRowsAtom(threadRef));
  const [expanded, setExpanded] = useState(false);
  if (rows.length === 0) return null;
  return (
    <View className="border-b border-border px-4 py-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Run recovery status"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
      >
        <AppText className="text-xs text-muted-foreground">
          Run recovery · {rows.at(-1)?.label}
        </AppText>
      </Pressable>
      {expanded ? (
        <ScrollView style={{ maxHeight: 160 }}>
          {rows.map((row) => (
            <AppText key={row.runId} className="mt-1 text-xs text-muted-foreground">
              Run {row.ordinal} · {row.label}
              {row.status === "reconciling"
                ? ` · ${row.unknownCalls} unknown calls, ${row.children} children, ${row.pendingRequests} held requests`
                : ""}
            </AppText>
          ))}
          <AppText className="mt-2 text-xs text-muted-foreground">
            Check receipts before repeating unknown calls. Approvals and security holds still apply.
          </AppText>
        </ScrollView>
      ) : null}
    </View>
  );
}
