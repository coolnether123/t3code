import { useGT } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { environmentThreadDetails } from "../../state/threads";

export function RunRecoveryStatus({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const rows = useAtomValue(environmentThreadDetails.recoveryRowsAtom(threadRef));
  const [expanded, setExpanded] = useState(false);
  if (rows.length === 0) return null;
  return (
    <View className="border-b border-border px-4 py-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Run recovery status`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
      >
        <AppText className="text-xs text-muted-foreground">{gt`Run recovery · ${{ label: rows.at(-1)?.label }}`}</AppText>
      </Pressable>
      {expanded ? (
        <ScrollView style={{ maxHeight: 160 }}>
          {rows.map((row) => (
            <AppText key={row.runId} className="mt-1 text-xs text-muted-foreground">
              {gt`Run ${{ ordinal: row.ordinal }} · ${{ label: row.label }}`}
              {row.status === "reconciling"
                ? gt` · ${{ unknownCalls: row.unknownCalls }} unknown calls, ${{ children: row.children }} children, ${{ pendingRequests: row.pendingRequests }} held requests`
                : ""}
            </AppText>
          ))}
          <AppText className="mt-2 text-xs text-muted-foreground">{gt`Check receipts before repeating unknown calls. Approvals and security holds still apply.`}</AppText>
        </ScrollView>
      ) : null}
    </View>
  );
}
