import type { ReactElement, SVGProps } from "react";
import { Clock, MessagesSquare, Share, Star, Trash, User, Users } from "@/components/ui/icons";
import type { SidebarTab } from "@/lib/sidebar-tab";

export type HeaderActionId = "openIndex" | "tagFilter" | "newPersonalNote" | "newGroup" | "newFolder" | "selectMode" | "emptyTrash" | "newChat";

export interface SidebarTabSpec {
  id: SidebarTab;
  labelKey: "sidebar.recent" | "sidebar.favorites" | "sidebar.myNotes" | "sidebar.workspace" | "sidebar.shared" | "sidebar.chat" | "sidebar.trash";
  Icon: (props: SVGProps<SVGSVGElement>) => ReactElement;
  actions: readonly HeaderActionId[];
}

// A Record per tab (a missing tab doesn't compile); order comes only from `SIDEBAR_TABS`.
const SPEC_BY_ID: Record<SidebarTab, SidebarTabSpec> = {
  recent: { id: "recent", labelKey: "sidebar.recent", Icon: Clock, actions: ["selectMode"] },
  favorites: { id: "favorites", labelKey: "sidebar.favorites", Icon: Star, actions: ["selectMode"] },
  myNotes: { id: "myNotes", labelKey: "sidebar.myNotes", Icon: User, actions: ["openIndex", "tagFilter", "selectMode", "newFolder", "newPersonalNote"] },
  workspace: { id: "workspace", labelKey: "sidebar.workspace", Icon: Users, actions: ["tagFilter", "selectMode", "newGroup"] },
  shared: { id: "shared", labelKey: "sidebar.shared", Icon: Share, actions: ["selectMode", "newFolder"] },
  chat: { id: "chat", labelKey: "sidebar.chat", Icon: MessagesSquare, actions: ["selectMode", "newChat"] },
  trash: { id: "trash", labelKey: "sidebar.trash", Icon: Trash, actions: ["selectMode", "emptyTrash"] },
};

export function visibleTabSpecs(tabs: readonly SidebarTab[]): SidebarTabSpec[] {
  return tabs.map((id) => SPEC_BY_ID[id]);
}

export function tabSpec(tab: SidebarTab): SidebarTabSpec {
  return SPEC_BY_ID[tab];
}
