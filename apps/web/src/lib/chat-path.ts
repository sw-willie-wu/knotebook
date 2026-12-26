import { matchPath } from "react-router";

export const CHAT_ROUTE = "/chat/:id" as const;

export function chatPath(id: string): string {
  return `/chat/${encodeURIComponent(id)}`;
}

export function isChatPath(pathname: string): boolean {
  return matchPath({ path: CHAT_ROUTE, end: true }, pathname) !== null;
}
