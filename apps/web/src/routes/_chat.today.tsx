import { createFileRoute } from "@tanstack/react-router";

import { TodayPage } from "../components/otis/Today";

export const Route = createFileRoute("/_chat/today")({
  component: TodayPage,
});
