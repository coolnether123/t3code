import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { children } = vi.hoisted(() => ({
  children: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock("react-native", () => ({
  View: children,
  Pressable: ({ onPress, children }: { onPress: () => void; children: ReactNode }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: children },
  FadeIn: { duration: () => ({ reduceMotion: () => undefined }) },
  ReduceMotion: { System: "system" },
}));
vi.mock("@react-navigation/native", () => ({ useRoute: () => ({}), useIsFocused: () => true }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../state/usage", () => ({
  useUsage: () => ({ merged: { daily: [] }, environments: [], selectedEnvironments: [] }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({ trailing, children }: { trailing: ReactNode; children: ReactNode }) => (
    <>
      {trailing}
      {children}
    </>
  ),
}));
vi.mock("./UsageResetScreen", () => ({
  UsageResetScreen: ({ onBack }: { onBack: () => void }) => <button onClick={onBack}>Back</button>,
}));
vi.mock("./UsageLimitsSection", () => ({ useRefreshLimits: () => ({}) }));
vi.mock("./UsageLimitsPooled", () => ({ UsageLimitsSection: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: children }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../components/ui/SegmentedControl", () => ({ SegmentedControl: () => null }));
vi.mock("../settings/components/SettingsSection", () => ({ SettingsSection: children }));
vi.mock("../../lib/appState", () => ({ useReduceMotionEnabled: () => true }));
vi.mock("./UsageAccessCard", () => ({ UsageAccessCard: () => null }));
vi.mock("./UsageDailyChart", () => ({ UsageDailyChart: () => null }));
vi.mock("./ChatGptUsageSummary", () => ({ ChatGptUsageSummary: () => null }));
vi.mock("./usageProviders", () => ({ PROVIDER_LABEL: {} }));
vi.mock("../../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en" }));

import { UsageRouteScreen } from "./UsageRouteScreen";

it("returns from quota history to the usage route with its drawer close control", async () => {
  const rootElement = document.createElement("div");
  const root = createRoot(rootElement);
  const close = vi.fn();
  const button = (label: string) => {
    const match = [...rootElement.querySelectorAll("button")].find(
      (item) => item.textContent === label,
    );
    if (!match) throw new Error(`Missing button ${label}`);
    return match;
  };
  try {
    await act(async () =>
      root.render(<UsageRouteScreen headerTrailing={<button onClick={close}>Close</button>} />),
    );
    await act(async () => button("Quota history & reset tracking").click());
    await act(async () => button("Back").click());
    await act(async () => button("Close").click());
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});
