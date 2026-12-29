import "server-only";
import { generateScholarGroqText } from "@/lib/ai/scholar-groq";
import { streamLamSmartRoutedText } from "@/lib/live-tutor/providers";
import type { PaperModelInvoker } from "./paper-pipeline";

export const invokeNotebookServerModel: PaperModelInvoker = async (candidate, msgs, sig) => {
  if (candidate.provider === "groq") {
    return generateScholarGroqText({
      messages: msgs,
      model: candidate.model,
      temperature: 0.25,
      maxTokens: 6_500,
      jsonObject: true,
      signal: sig,
      singleAttempt: true,
    });
  }
  let collected = "";
  await streamLamSmartRoutedText({
    routingMode: "think",
    prompt: "",
    assistantMode: "study-studio",
    requestedProvider: candidate.provider,
    requestedModel: candidate.model,
    platformPremium: false,
    messages: msgs,
    temperature: 0.25,
    maxTokens: 6_500,
    signal: sig,
    onDelta: (delta) => {
      collected += delta;
    },
  });
  return collected;
};
