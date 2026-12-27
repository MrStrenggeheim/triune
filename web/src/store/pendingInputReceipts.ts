// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { UserMessageBlock } from "@/lib/blocks";
import type { PendingUserMessage } from "./chatStore";

/** A receipt can arrive before or after a pending bubble adopts its server IDs. */
export function pendingInputIds(message: PendingUserMessage): string[] {
  return [message.itemId, message.stableId, message.pendingId, message.tempId].filter(
    (id) => id !== undefined,
  );
}

/** A queue settlement names only its own input, even when the saved text has other aliases. */
export function receiptInputIds(receipt: UserMessageBlock): string[] {
  if (receipt.settledInputId) return [receipt.settledInputId];
  return [receipt.inputStableId, receipt.ctx.itemId, ...(receipt.ctx.aliases ?? [])].filter(
    (id): id is string => !!id,
  );
}

export function indexPendingInputs(messages: readonly PendingUserMessage[]) {
  const byId = new Map<string, PendingUserMessage>();
  for (const message of messages) {
    for (const id of pendingInputIds(message)) if (id) byId.set(id, message);
  }
  return byId;
}
