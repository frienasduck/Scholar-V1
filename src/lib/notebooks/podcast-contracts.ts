import { z } from "zod";
import { MAX_PDFS_PER_NOTEBOOK, notebookCitationSchema } from "./contracts";

export const PODCAST_STYLES = ["TWO_HOSTS", "SINGLE_TUTOR"] as const;
export type PodcastStyle = (typeof PODCAST_STYLES)[number];

export const PODCAST_SPEAKERS = ["HOST_A", "HOST_B", "TUTOR"] as const;
export type PodcastSpeaker = (typeof PODCAST_SPEAKERS)[number];

export const podcastSegmentDraftSchema = z
  .object({
    speaker: z.enum(PODCAST_SPEAKERS),
    speakerName: z.string().trim().min(1).max(40),
    text: z.string().trim().min(10).max(900),
    exampleNote: z.string().trim().max(240).default(""),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const podcastScriptDraftSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    subtitle: z.string().trim().max(280).default(""),
    segments: z.array(podcastSegmentDraftSchema).min(6).max(26),
  })
  .strict();

export const podcastSegmentSchema = z
  .object({
    id: z.string().trim().min(1).max(40),
    index: z.number().int().min(0).max(50),
    speaker: z.enum(PODCAST_SPEAKERS),
    speakerName: z.string().trim().min(1).max(40),
    text: z.string().trim().min(10).max(900),
    exampleNote: z.string().trim().max(240).default(""),
    estimatedSeconds: z.number().int().min(3).max(180),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const podcastScriptArtifactSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    subtitle: z.string().trim().max(280).default(""),
    style: z.enum(PODCAST_STYLES),
    totalEstimatedSeconds: z.number().int().min(10).max(7_200),
    segments: z.array(podcastSegmentSchema).min(6).max(26),
    citations: z.array(notebookCitationSchema).default([]),
    sourceIdsUsed: z.array(z.string()).default([]),
    selectedSourceNames: z.array(z.string()).default([]),
    createdAtMs: z.number().int().min(0),
  })
  .strict();

export type PodcastScriptArtifact = z.infer<typeof podcastScriptArtifactSchema>;

export const podcastGenerateRequestSchema = z
  .object({
    selectedSourceIds: z.array(z.string().trim().min(1).max(120)).max(MAX_PDFS_PER_NOTEBOOK).default([]),
    topicPrompt: z.string().trim().max(400).optional(),
    style: z.enum(PODCAST_STYLES).default("TWO_HOSTS"),
    focusInstructions: z.string().trim().max(1_500).default(""),
  })
  .strict()
  .refine(
    (d) => d.selectedSourceIds.length > 0 || Boolean(d.topicPrompt?.trim()),
    { message: "Select at least 1 source or provide a topic." },
  );

/**
 * Strips raw Markdown/LaTeX syntax so Android TextToSpeech reads conversational prose cleanly.
 */
export function cleanSpokenProse(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\$\$([^$]+)\$\$/g, "$1")
    .replace(/\$([^$]+)\$/g, "$1")
    .replace(/\bsqrt\(([^()]+)\)/gi, "square root of $1")
    .replace(/\\sqrt\{([^{}]+)\}/g, "square root of $1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Estimates spoken duration at ~144 words/min (2.4 words/sec) for conversational tutoring.
 */
export function estimateSpeechSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(3, Math.round(words / 2.4));
}
