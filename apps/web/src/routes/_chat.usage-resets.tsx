import { createFileRoute, redirect } from "@tanstack/react-router";
export const Route = createFileRoute("/_chat/usage-resets")({
  beforeLoad: ({ location }) => {
    throw redirect({ to: "/usage", search: location.search, hash: location.hash, replace: true });
  },
});
