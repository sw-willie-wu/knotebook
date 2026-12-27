// Reach this module only through `lazy(() => import(...))`: a static import pulls the chat chunk and its string pack into the
// caller's bundle. scripts/check-bundle-size.mjs guards it.
import "@/i18n/chat-strings";

export { ChatNotePanel } from "./ChatNotePanel";
export { ChatNoteSheet } from "./ChatNoteSheet";
export { ChatPage } from "./ChatPage";
export { ChatTabPanel } from "./ChatTabPanel";
export { ChatFooterButton, ChatNewConversationFab } from "./ChatSidebarStart";
export { ChatSelectFooter } from "./ChatSelectFooter";
export { createAndOpenConversation, type StartContext, type StartOptions, type StartResult } from "./start-conversation";
export { HomeAsk } from "@/components/home/HomeAsk";
export { PhoneAsk } from "@/components/home/PhoneAsk";
