export interface CreatedNotification {
  id: string;
  userId: string;
  agentLabel: string | null;
}

export interface PushSink {
  send(created: readonly CreatedNotification[]): void;
}

/** Distinct recipient ids in first-seen order. */
export function recipientIds(created: readonly CreatedNotification[]): string[] {
  return [...new Set(created.map(c => c.userId))];
}
