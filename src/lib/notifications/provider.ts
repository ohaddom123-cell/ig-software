export interface ReminderPayload {
  clientName: string;
  platform: string;
  scheduledForLocal: string; // pre-formatted, in the client's timezone
  contentConcept: string;
  approvedCaption: string;
}

export interface SendResult {
  success: boolean;
  error?: string;
}

export interface NotificationProvider {
  readonly name: string;
  send(payload: ReminderPayload): Promise<SendResult>;
}

export function renderReminderSubject(payload: ReminderPayload): string {
  return `תזכורת לפרסום: ${payload.clientName}, ${payload.scheduledForLocal}`;
}

export function renderReminderBody(payload: ReminderPayload): string {
  return [
    "יש פוסט מאושר שמחכה לפרסום.",
    "",
    `לקוח: ${payload.clientName}`,
    `מתי: ${payload.scheduledForLocal}`,
    `איפה: ${payload.platform}`,
    `הרעיון: ${payload.contentConcept}`,
    "",
    "הכיתוב המאושר:",
    payload.approvedCaption,
    "",
    `מעתיקים את הכיתוב, פותחים את ${payload.platform} ומפרסמים.`,
  ].join("\n");
}
