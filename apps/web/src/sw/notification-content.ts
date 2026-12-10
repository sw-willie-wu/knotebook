import type { CommentNotificationDto, NotificationDto } from "@knotebook/shared";

export interface PushStrings {
  notifications: Record<string, string>;
  sw: { untitled: string; uploadBody: string; appName: string; summary: string };
}

interface Content {
  title: string;
  body: string;
}

// The worker has no i18next; the templates only use plain {{name}} placeholders.
function fill(template: string | undefined, vars: Record<string, string | number>): string {
  return (template ?? "").replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars[name] ?? ""));
}

function authorName(actor: CommentNotificationDto["actor"]): string {
  return actor.agentLabel !== null ? `${actor.handle} (${actor.agentLabel})` : actor.displayName || actor.handle;
}

const ACCESS_REMOVED_KEY = {
  trashed: "accessTrashed",
  unshared: "accessUnshared",
  moved_to_group: "accessMovedToGroup",
} as const;

export function notificationContent(n: NotificationDto, strings: PushStrings): Content {
  const s = strings.notifications;
  const noteTitle = (title: string | null): string => (title === null || title.trim() === "" ? strings.sw.untitled : title);

  if (n.kind === "upload_finished") {
    return {
      title: s.uploadFinished ?? "",
      body: n.canOpen ? fill(strings.sw.uploadBody, { file: n.fileName, note: noteTitle(n.noteTitle) }) : n.fileName,
    };
  }

  const who = authorName(n.actor);
  if (n.kind === "note_shared" || n.kind === "note_access_removed") {
    const key = n.kind === "note_shared" ? "noteShared" : ACCESS_REMOVED_KEY[n.reason];
    return {
      title: fill(s[key], { who, title: noteTitle(n.noteTitle) }),
      body: n.kind === "note_shared" && !n.canOpen ? (s.cantOpen ?? "") : "",
    };
  }

  const lines: string[] = [];
  if (n.agentLabel !== null) lines.push(fill(s.forAgent, { label: n.agentLabel }));
  if (n.canOpen) {
    lines.push(noteTitle(n.noteTitle));
    if (n.excerpt !== null && n.excerpt !== "") lines.push(n.excerpt);
  } else {
    lines.push(s.cantOpen ?? "");
  }
  return { title: fill(n.kind === "mention" ? s.mentioned : s.replied, { who }), body: lines.join("\n") };
}

export function summaryContent(count: number, strings: PushStrings): Content {
  return { title: fill(strings.sw.summary, { count }), body: "" };
}
