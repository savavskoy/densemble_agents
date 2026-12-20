import type { SessionConversation } from "./contracts.js";

/** Replaces the Telegram line of the service instructions in a module conversation (spec 005 FR-028). */
export function conversationInstruction(conversation: SessionConversation): string {
  return `You are talking in ${conversation.place}, not in Telegram; your answer is shown there. ` +
    "Each message starts with the name of the person who wrote it, then a colon. Do not use structured question forms. " +
    "If you need clarification, ask in plain text, one question at a time, then end your turn and wait for their reply. " +
    "Nobody can answer a permission request here: an action that needs one is refused, so say so instead of retrying.";
}
