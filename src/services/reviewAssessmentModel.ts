import type OpenAI from "openai";

export const DEFAULT_REVIEW_ASSESSMENT_MODEL = "gpt-6-luna";
export const isRetiredReviewModel = (model: string): boolean =>
  model === "gpt-4.1-nano" || model.startsWith("gpt-4.1-nano-");

/** Retain the assessment override, but do not send a retired model to OpenAI. */
export function resolveReviewAssessmentModel(explicit?: string): string {
  const configured = explicit || process.env.REVIEW_ASSESSMENT_MODEL || DEFAULT_REVIEW_ASSESSMENT_MODEL;
  return isRetiredReviewModel(configured) ? DEFAULT_REVIEW_ASSESSMENT_MODEL : configured;
}

/** Preserve sampling settings for older supported overrides; modern reasoning models
 * use their default sampling. Luna explicitly disables reasoning to bound latency. */
export function reviewSamplingOptions(
  model: string,
  legacyTemperature: number,
): Pick<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming, "temperature" | "reasoning_effort"> {
  if (model === DEFAULT_REVIEW_ASSESSMENT_MODEL || model.startsWith(DEFAULT_REVIEW_ASSESSMENT_MODEL + "-")) {
    return { reasoning_effort: "none" };
  }
  if (model.startsWith("gpt-5") || model.startsWith("gpt-6")) return {};
  return { temperature: legacyTemperature };
}
