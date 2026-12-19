/** GPT-4.x migration defaults for text and image Chat Completions. */
export const LUNA_CHAT_MODEL = "gpt-6-luna";
export const LUNA_CHAT_OPTIONS = {
  model: LUNA_CHAT_MODEL,
  reasoning_effort: "none",
} as const;
