import { msg } from "gt-react";
import { m } from "../i18n/messages";
import { createFileRoute } from "@tanstack/react-router";
import { SidebarInset } from "../components/ui/sidebar";

export const Route = createFileRoute("/_chat/section/$sectionId")({
  component: () => (
    <SidebarInset className="h-dvh">
      <div className="p-6">
        <p>{m(msg`Section opened in the sidebar.`)}</p>
      </div>
    </SidebarInset>
  ),
});
