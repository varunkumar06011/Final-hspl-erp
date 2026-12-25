// ═══════════════════════════════════════════════════════════
// Socket.IO event name constants — used by both frontend and backend
// Never use raw strings for event names; always import from here
// ═══════════════════════════════════════════════════════════

export const SocketEvents = {
  // Vendor
  VENDOR_CREATED: 'vendor:created',
  VENDOR_UPDATED: 'vendor:updated',
  VENDOR_DELETED: 'vendor:deleted',

  // Quotation
  QUOTATION_CREATED: 'quotation:created',
  QUOTATION_UPDATED: 'quotation:updated',
  QUOTATION_APPROVED: 'quotation:approved',
  QUOTATION_REJECTED: 'quotation:rejected',

  // Purchase Order
  PO_CREATED: 'po:created',
  PO_UPDATED: 'po:updated',
  PO_APPROVED: 'po:approved',

  // Invoice
  INVOICE_CREATED: 'invoice:created',
  INVOICE_VERIFIED: 'invoice:verified',

  // Payment
  PAYMENT_REQUEST_CREATED: 'payment:request:created',
  PAYMENT_APPROVED: 'payment:approved',
  PAYMENT_REJECTED: 'payment:rejected',
  PAYMENT_PAID: 'payment:paid',

  // Budget
  BUDGET_CHANGED: 'budget:changed',

  // Gate Pass
  GATE_PASS_CREATED: 'gate-pass:created',
  GATE_PASS_APPROVED: 'gate-pass:approved',

  // Inventory
  INVENTORY_UPDATED: 'inventory:updated',
  LOW_STOCK_ALERT: 'inventory:low-stock',

  // Phase / Activity
  PHASE_UPDATED: 'phase:updated',
  ACTIVITY_UPDATED: 'activity:updated',

  // Issues
  ISSUE_CREATED: 'issue:created',
  ISSUE_UPDATED: 'issue:updated',

  // Inspection
  INSPECTION_UPDATED: 'inspection:updated',

  // Approval
  APPROVAL_STEP_UPDATED: 'approval:step:updated',

  // Internal chat
  CHAT_MESSAGE: 'chat:message',
  CHAT_MESSAGE_UPDATED: 'chat:message:updated',
  CHAT_MESSAGE_DELETED: 'chat:message:deleted',
  CHAT_CONVERSATION: 'chat:conversation',
  // client -> server: the conversation currently on screen (suppresses push for it)
  CHAT_OPEN: 'chat:open',
  CHAT_CLOSE: 'chat:close',

  // Notifications
  NOTIFICATION: 'notification',
  // Someone sent this user a manual reminder for a pending request (see ReminderPayload).
  REMINDER_RECEIVED: 'reminder:received',

  // An admin changed this user's module access — refresh the session profile.
  MODULE_ACCESS_CHANGED: 'user:module-access:changed',
  // Something may be waiting for this user's approval — refetch the approval pop-up list.
  APPROVAL_POPUP_REFRESH: 'user:approval-popup:refresh',

  // Unified data sync: something was created/edited/deleted in this project.
  // Every open screen that shows related data refetches (see DataChangePayload).
  DATA_CHANGED: 'data:changed',
} as const;

export type SocketEventName = (typeof SocketEvents)[keyof typeof SocketEvents];

/** One batch of writes, sent to every user of the project (`SocketEvents.DATA_CHANGED`). */
export interface DataChangePayload {
  /** Prisma model names that were written, with the affected record ids (capped). */
  changes: { model: string; ids: string[]; actions: string[] }[];
  /** The user whose request made the change (null for background jobs). */
  by: string | null;
  at: number;
}

/** Pushed to the one person a manual reminder is for (`SocketEvents.REMINDER_RECEIVED`). */
export interface ReminderPayload {
  id: string;
  senderName: string;
  module: string;
  number: string;
  action: string;
  path: string;
  /** ISO time the record started waiting, when known. */
  pendingSince: string | null;
  sentAt: string;
}
