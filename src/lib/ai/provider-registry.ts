import "server-only";

export type LamRegistryProviderId =
  | "groq"
  | "gemini"
  | "nvidia"
  | "cloudflare"
  | "openrouter"
  | "local";

export type LamRoutingMode = "auto" | "flash" | "think" | "vision";

export interface LamModelEntry {
  id: string;
  provider: LamRegistryProviderId | "auto";
  model: string;
  routingMode?: LamRoutingMode;
  label: string;
  subtitle: string;
  badge: string;
  requiresPlus: boolean;
  available: boolean;
  capabilities: Array<"fast" | "reasoning" | "vision" | "large-context" | "offline-capable">;
  unavailableReason?: string;
}

export interface ProviderRegistryRecord {
  id: LamRegistryProviderId;
  label: string;
  configured: boolean;
  minorEligibleInProd: boolean;
  commercialAllowed: boolean;
  enabled: boolean;
  disabledReason?: string;
  fastModel: string;
  reasoningModel: string;
  endpoint?: string;
  supportsLargeContext: boolean;
  supportsVision: boolean;
  coolingDown: boolean;
  cooldownRemainingSec: number;
}

const DEFAULT_GROQ_FAST = "openai/gpt-oss-20b";
const DEFAULT_GROQ_THINK = "openai/gpt-oss-120b";
const DEFAULT_GEMINI_MODEL = "gemini-3.6-flash";
const DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";
const DEFAULT_CF_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const DEFAULT_OPENROUTER_MODEL = "meta-llama/llama-3.3-70b-instruct:free";

type HealthEntry = {
  consecutiveFailures: number;
  cooldownUntilMs: number;
  lastErrorCode?: string;
};

class ProviderHealthTracker {
  private readonly entries = new Map<string, HealthEntry>();

  isCoolingDown(provider: string, nowMs = Date.now()): boolean {
    const entry = this.entries.get(provider);
    return Boolean(entry && entry.cooldownUntilMs > nowMs);
  }

  cooldownRemainingSec(provider: string, nowMs = Date.now()): number {
    const entry = this.entries.get(provider);
    if (!entry || entry.cooldownUntilMs <= nowMs) return 0;
    return Math.ceil((entry.cooldownUntilMs - nowMs) / 1000);
  }

  cooldownUntil(provider: string): number {
    return this.entries.get(provider)?.cooldownUntilMs ?? 0;
  }

  recordSuccess(provider: string) {
    this.entries.delete(provider);
  }

  recordFailure(
    provider: string,
    opts: { status?: number; retryAfterSec?: number; code?: string } = {},
    nowMs = Date.now(),
  ) {
    const prev = this.entries.get(provider);
    const failures = (prev?.consecutiveFailures ?? 0) + 1;
    const durationMs =
      opts.status === 429 && opts.retryAfterSec
        ? Math.min(300_000, Math.max(15_000, opts.retryAfterSec * 1000))
        : Math.min(300_000, 30_000 * Math.pow(2, failures - 1));
    this.entries.set(provider, {
      consecutiveFailures: failures,
      cooldownUntilMs: nowMs + durationMs,
      lastErrorCode: opts.code,
    });
  }

  resetForTests() {
    this.entries.clear();
  }
}

export const providerHealthTracker = new ProviderHealthTracker();

const activeUserStreams = new Map<string, number>();

export function tryAcquireLamStreamSlot(userId: string, maxConcurrent = 2): (() => void) | null {
  const current = activeUserStreams.get(userId) ?? 0;
  if (current >= maxConcurrent) return null;
  activeUserStreams.set(userId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (activeUserStreams.get(userId) ?? 1) - 1);
    if (next === 0) activeUserStreams.delete(userId);
    else activeUserStreams.set(userId, next);
  };
}

export function resetLamStreamSlotsForTests() {
  activeUserStreams.clear();
}

export function getDailyLamMessageLimit(isPlus: boolean, env: NodeJS.ProcessEnv = process.env): number {
  const freeRaw = Number(env.FREE_DAILY_LAM_MESSAGES ?? "40");
  const plusRaw = Number(env.PLUS_DAILY_LAM_MESSAGES ?? "250");
  const freeCap = Number.isFinite(freeRaw) && freeRaw > 0 ? Math.min(500, Math.floor(freeRaw)) : 40;
  const plusCap = Number.isFinite(plusRaw) && plusRaw > 0 ? Math.min(2000, Math.floor(plusRaw)) : 250;
  return isPlus ? plusCap : freeCap;
}

export function getMaxLamOutputTokens(isPlus: boolean): number {
  return isPlus ? 6_000 : 4_000;
}

/** Redact explicit student email addresses before sending prompts to external AI providers. */
export function stripStudentPiiForProvider(text: string, studentEmail?: string | null): string {
  let sanitized = text;
  if (studentEmail?.trim()) {
    const escaped = studentEmail.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    sanitized = sanitized.replace(new RegExp(escaped, "gi"), "[student-email-redacted]");
  }
  sanitized = sanitized.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email-redacted]");
  return sanitized;
}

export function getProviderRegistry(env: NodeJS.ProcessEnv = process.env): ProviderRegistryRecord[] {
  const isProd = env.NODE_ENV === "production";
  const now = Date.now();

  const groqKey = Boolean(env.GROQ_API_KEY?.trim());
  const groqConfigured = env.GROQ_MODEL?.trim();
  const groqFast = groqConfigured && groqConfigured !== "llama-3.3-70b-versatile" ? groqConfigured : DEFAULT_GROQ_FAST;
  const groqThink = env.GROQ_REASONING_MODEL?.trim() || env.GROQ_FALLBACK_MODEL?.trim() || DEFAULT_GROQ_THINK;
  const groqEnabled = groqKey && env.LAM_PROVIDER_GROQ_ENABLED?.toLowerCase() !== "false";

  const geminiKey = Boolean(env.GEMINI_API_KEY?.trim());
  const geminiModel = env.GEMINI_TEXT_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const geminiExplicitOptIn = env.LAM_PROVIDER_GEMINI_ENABLED?.toLowerCase() === "true";
  const geminiBlockedForMinors = isProd && !geminiExplicitOptIn;
  const geminiEnabled = geminiKey && env.LAM_PROVIDER_GEMINI_ENABLED?.toLowerCase() !== "false" && !geminiBlockedForMinors;

  const nvidiaKey = Boolean((env.NVIDIA_TEXT_API_KEY ?? env.NVIDIA_API_KEY)?.trim());
  const nvidiaModel = env.NVIDIA_TEXT_MODEL?.trim() || DEFAULT_NVIDIA_MODEL;
  const nvidiaExplicitOptIn = env.LAM_PROVIDER_NVIDIA_ENABLED?.toLowerCase() === "true";
  const nvidiaBlockedCommercial = isProd && !nvidiaExplicitOptIn;
  const nvidiaEnabled = nvidiaKey && env.LAM_PROVIDER_NVIDIA_ENABLED?.toLowerCase() !== "false" && !nvidiaBlockedCommercial;

  const cfKey = Boolean(env.CLOUDFLARE_ACCOUNT_ID?.trim() && env.CLOUDFLARE_API_TOKEN?.trim());
  const cfEnabled = cfKey && env.LAM_PROVIDER_CLOUDFLARE_ENABLED?.toLowerCase() === "true";
  const cfModel = env.CLOUDFLARE_AI_MODEL?.trim() || DEFAULT_CF_MODEL;

  const orKey = Boolean(env.OPENROUTER_API_KEY?.trim());
  const orEnabled = orKey && env.LAM_PROVIDER_OPENROUTER_ENABLED?.toLowerCase() === "true";
  const orModel = env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;

  const localUrl = env.LAM_LOCAL_BASE_URL?.trim();
  const localEnabled = Boolean(localUrl) && env.LAM_PROVIDER_LOCAL_ENABLED?.toLowerCase() === "true";
  const localModel = env.LAM_LOCAL_MODEL?.trim() || "qwen2.5:7b";

  return [
    {
      id: "groq",
      label: "Groq",
      configured: groqKey,
      minorEligibleInProd: true,
      commercialAllowed: true,
      enabled: groqEnabled,
      disabledReason: !groqKey ? "GROQ_API_KEY not configured" : env.LAM_PROVIDER_GROQ_ENABLED === "false" ? "Disabled by server policy" : undefined,
      fastModel: groqFast,
      reasoningModel: groqThink,
      supportsLargeContext: false,
      supportsVision: false,
      coolingDown: providerHealthTracker.isCoolingDown("groq", now),
      cooldownRemainingSec: providerHealthTracker.cooldownRemainingSec("groq", now),
    },
    {
      id: "gemini",
      label: "Gemini",
      configured: geminiKey,
      minorEligibleInProd: geminiExplicitOptIn,
      commercialAllowed: geminiExplicitOptIn,
      enabled: geminiEnabled,
      disabledReason: !geminiKey
        ? "GEMINI_API_KEY not configured"
        : geminiBlockedForMinors
          ? "Compliance gate: Gemini API 18+ restriction in student production (enable LAM_PROVIDER_GEMINI_ENABLED=true only with eligible agreement)"
          : undefined,
      fastModel: geminiModel,
      reasoningModel: geminiModel,
      supportsLargeContext: true,
      supportsVision: true,
      coolingDown: providerHealthTracker.isCoolingDown("gemini", now),
      cooldownRemainingSec: providerHealthTracker.cooldownRemainingSec("gemini", now),
    },
    {
      id: "nvidia",
      label: "NVIDIA NIM",
      configured: nvidiaKey,
      minorEligibleInProd: nvidiaExplicitOptIn,
      commercialAllowed: nvidiaExplicitOptIn,
      enabled: nvidiaEnabled,
      disabledReason: !nvidiaKey
        ? "NVIDIA API key not configured"
        : nvidiaBlockedCommercial
          ? "Commercial gate: NVIDIA API Trial is non-commercial (enable LAM_PROVIDER_NVIDIA_ENABLED=true only on enterprise tier)"
          : undefined,
      fastModel: nvidiaModel,
      reasoningModel: nvidiaModel,
      supportsLargeContext: false,
      supportsVision: false,
      coolingDown: providerHealthTracker.isCoolingDown("nvidia", now),
      cooldownRemainingSec: providerHealthTracker.cooldownRemainingSec("nvidia", now),
    },
    {
      id: "cloudflare",
      label: "Cloudflare Workers AI",
      configured: cfKey,
      minorEligibleInProd: cfEnabled,
      commercialAllowed: true,
      enabled: cfEnabled,
      disabledReason: !cfKey ? "Not configured" : !cfEnabled ? "Disabled by server flag (LAM_PROVIDER_CLOUDFLARE_ENABLED)" : undefined,
      fastModel: cfModel,
      reasoningModel: cfModel,
      endpoint: cfEnabled ? `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID!.trim()}/ai/v1/chat/completions` : undefined,
      supportsLargeContext: false,
      supportsVision: false,
      coolingDown: providerHealthTracker.isCoolingDown("cloudflare", now),
      cooldownRemainingSec: providerHealthTracker.cooldownRemainingSec("cloudflare", now),
    },
    {
      id: "openrouter",
      label: "OpenRouter",
      configured: orKey,
      minorEligibleInProd: false,
      commercialAllowed: orEnabled,
      enabled: orEnabled,
      disabledReason: !orKey ? "Not configured" : !orEnabled ? "Disabled (requires 18+ ToS / explicit LAM_PROVIDER_OPENROUTER_ENABLED=true)" : undefined,
      fastModel: orModel,
      reasoningModel: orModel,
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      supportsLargeContext: false,
      supportsVision: false,
      coolingDown: providerHealthTracker.isCoolingDown("openrouter", now),
      cooldownRemainingSec: providerHealthTracker.cooldownRemainingSec("openrouter", now),
    },
    {
      id: "local",
      label: "Local Self-Hosted",
      configured: Boolean(localUrl),
      minorEligibleInProd: localEnabled,
      commercialAllowed: true,
      enabled: localEnabled,
      disabledReason: !localUrl ? "No local inference URL configured" : undefined,
      fastModel: localModel,
      reasoningModel: localModel,
      endpoint: localUrl ? `${localUrl.replace(/\/$/, "")}/v1/chat/completions` : undefined,
      supportsLargeContext: false,
      supportsVision: false,
      coolingDown: providerHealthTracker.isCoolingDown("local", now),
      cooldownRemainingSec: providerHealthTracker.cooldownRemainingSec("local", now),
    },
  ];
}

const COMPLEX_STEM_REGEX =
  /\b(derive|derivation|prove|proof|integrate|integral|differentiate|calculus|stoichiometry|thermodynamics|kinematics|equilibrium|eigen|organic mechanism|step-by-step|quadratic|matrix|trigonometry|electromagnetism|quantum|hess|bernoulli|newton)\b/i;

export function classifyLamRoutingMode(params: {
  requestedMode?: LamRoutingMode;
  prompt: string;
  assistantMode: string;
  hasAttachmentOrImage?: boolean;
  hasLargeContext?: boolean;
}): Exclude<LamRoutingMode, "auto"> {
  if (params.requestedMode && params.requestedMode !== "auto") {
    return params.requestedMode;
  }
  if (params.hasAttachmentOrImage || params.hasLargeContext) {
    return "vision";
  }
  if (
    params.assistantMode === "doubt-solver" ||
    params.assistantMode === "code-tutor" ||
    COMPLEX_STEM_REGEX.test(params.prompt) ||
    params.prompt.includes("$$") ||
    params.prompt.includes("\\frac") ||
    params.prompt.length > 240
  ) {
    return "think";
  }
  return "flash";
}

export interface RoutedCandidate {
  provider: LamRegistryProviderId;
  model: string;
  endpoint?: string;
}

export function resolveSmartRouterCandidates(params: {
  effectiveMode: Exclude<LamRoutingMode, "auto">;
  platformPremium: boolean;
  requestedProvider?: string;
  requestedModel?: string;
  env?: NodeJS.ProcessEnv;
}): RoutedCandidate[] {
  const registry = getProviderRegistry(params.env);
  const byId = new Map(registry.map((item) => [item.id, item]));
  const allowPlatformProvider = (rec: ProviderRegistryRecord | undefined): rec is ProviderRegistryRecord => {
    if (!rec || !rec.enabled) return false;
    if (rec.id === "gemini" || rec.id === "nvidia") return params.platformPremium;
    return true;
  };

  if (params.requestedProvider && params.requestedProvider !== "auto") {
    const rec = byId.get(params.requestedProvider as LamRegistryProviderId);
    if (!rec || !rec.enabled) return [];
    const chosenModel =
      params.requestedModel ||
      (params.effectiveMode === "think" ? rec.reasoningModel : rec.fastModel);
    return [{ provider: rec.id, model: chosenModel, endpoint: rec.endpoint }];
  }

  const ordered: RoutedCandidate[] = [];
  const pushUnique = (provider: LamRegistryProviderId, model: string) => {
    const rec = byId.get(provider);
    if (!allowPlatformProvider(rec)) return;
    if (!ordered.some((c) => c.provider === provider && c.model === model)) {
      ordered.push({ provider, model, endpoint: rec.endpoint });
    }
  };

  const addFast = (p: LamRegistryProviderId) => {
    const rec = byId.get(p);
    if (rec) pushUnique(p, rec.fastModel);
  };
  const addReasoning = (p: LamRegistryProviderId) => {
    const rec = byId.get(p);
    if (rec) pushUnique(p, rec.reasoningModel);
  };

  if (params.effectiveMode === "vision") {
    addFast("gemini");
    addFast("groq");
    addFast("cloudflare");
    addReasoning("nvidia");
    addFast("openrouter");
    addFast("local");
  } else if (params.effectiveMode === "think") {
    addReasoning("groq");
    addFast("groq");
    addReasoning("nvidia");
    addReasoning("gemini");
    addReasoning("cloudflare");
    addReasoning("openrouter");
    addReasoning("local");
  } else {
    addFast("groq");
    addFast("cloudflare");
    addFast("gemini");
    addFast("openrouter");
    addFast("local");
    addFast("nvidia");
  }

  // Filter out providers currently in cooldown; if all are cooling down, try earliest-expiring once.
  const healthy = ordered.filter((c) => !providerHealthTracker.isCoolingDown(c.provider));
  if (healthy.length > 0) return healthy;
  return [...ordered].sort(
    (a, b) =>
      providerHealthTracker.cooldownUntil(a.provider) -
      providerHealthTracker.cooldownUntil(b.provider),
  );
}

export function buildLamModelCatalogue(params: {
  plan: string;
  custom?: { provider: string; model: string } | null;
  env?: NodeJS.ProcessEnv;
}): LamModelEntry[] {
  const registry = getProviderRegistry(params.env);
  const byId = new Map(registry.map((item) => [item.id, item]));
  const isPlus = params.plan !== "FREE";
  const groq = byId.get("groq");
  const gemini = byId.get("gemini");
  const nvidia = byId.get("nvidia");
  const cloudflare = byId.get("cloudflare");
  const local = byId.get("local");

  const anyFreeAvailable =
    Boolean(groq?.enabled) || Boolean(cloudflare?.enabled) || Boolean(local?.enabled);

  const items: LamModelEntry[] = [
    {
      id: "auto",
      provider: "auto",
      model: "auto",
      routingMode: "auto",
      label: "LAM Auto",
      subtitle: "Smart routing across eligible fast & reasoning models",
      badge: "Free",
      requiresPlus: false,
      available: anyFreeAvailable || (isPlus && (Boolean(gemini?.enabled) || Boolean(nvidia?.enabled))),
      capabilities: ["fast", "reasoning"],
    },
    {
      id: "flash",
      provider: "auto",
      model: groq?.fastModel ?? DEFAULT_GROQ_FAST,
      routingMode: "flash",
      label: "LAM Flash",
      subtitle: "Fast everyday CBSE doubts & quick concept checks",
      badge: "Free",
      requiresPlus: false,
      available: anyFreeAvailable,
      capabilities: ["fast"],
    },
    {
      id: "think",
      provider: "auto",
      model: groq?.reasoningModel ?? DEFAULT_GROQ_THINK,
      routingMode: "think",
      label: "LAM Think",
      subtitle: "Deeper STEM derivations, numericals & multi-step proofs",
      badge: "Free",
      requiresPlus: false,
      available: anyFreeAvailable || (isPlus && Boolean(nvidia?.enabled)),
      capabilities: ["reasoning"],
    },
    {
      id: "vision",
      provider: "auto",
      model: gemini?.fastModel ?? groq?.fastModel ?? DEFAULT_GROQ_FAST,
      routingMode: "vision",
      label: "LAM Vision",
      subtitle: "Large-context PDF & diagram study routing",
      badge: gemini?.enabled ? "Plus" : "Free",
      requiresPlus: Boolean(gemini?.enabled && !groq?.enabled),
      available: Boolean(gemini?.enabled && isPlus) || Boolean(groq?.enabled),
      capabilities: ["vision", "large-context"],
    },
  ];

  if (groq?.enabled) {
    items.push({
      id: "groq",
      provider: "groq",
      model: groq.fastModel,
      label: "Groq Fast",
      subtitle: `${groq.fastModel} · Low-latency tutoring`,
      badge: "Free",
      requiresPlus: false,
      available: true,
      capabilities: ["fast"],
    });
    if (groq.reasoningModel !== groq.fastModel) {
      items.push({
        id: `groq:${groq.reasoningModel}`,
        provider: "groq",
        model: groq.reasoningModel,
        label: "Groq Reasoning",
        subtitle: `${groq.reasoningModel} · High-accuracy STEM solver`,
        badge: isPlus ? "Free · Heavy" : "Free",
        requiresPlus: false,
        available: true,
        capabilities: ["reasoning"],
      });
    }
  }

  items.push({
    id: "gemini",
    provider: "gemini",
    model: params.custom?.provider === "gemini" ? params.custom.model : (gemini?.fastModel ?? DEFAULT_GEMINI_MODEL),
    label: "Gemini Pro",
    subtitle: params.custom?.provider === "gemini"
      ? "Connected via your personal API key"
      : gemini?.disabledReason ?? "Deep derivations & large-context synthesis",
    badge: "Plus",
    requiresPlus: params.custom?.provider !== "gemini",
    available: params.custom?.provider === "gemini" || Boolean(gemini?.enabled && isPlus),
    capabilities: ["large-context", "vision", "reasoning"],
    unavailableReason: params.custom?.provider === "gemini"
      ? undefined
      : (!gemini?.enabled ? gemini?.disabledReason : !isPlus ? "Requires Scholar Plus" : undefined),
  });

  items.push({
    id: "nvidia",
    provider: "nvidia",
    model: params.custom?.provider === "nvidia" ? params.custom.model : (nvidia?.reasoningModel ?? DEFAULT_NVIDIA_MODEL),
    label: "NVIDIA NIM",
    subtitle: params.custom?.provider === "nvidia"
      ? "Connected via your personal API key"
      : nvidia?.disabledReason ?? "Extended step-by-step Nemotron reasoning",
    badge: "Plus",
    requiresPlus: params.custom?.provider !== "nvidia",
    available: params.custom?.provider === "nvidia" || Boolean(nvidia?.enabled && isPlus),
    capabilities: ["reasoning"],
    unavailableReason: params.custom?.provider === "nvidia"
      ? undefined
      : (!nvidia?.enabled ? nvidia?.disabledReason : !isPlus ? "Requires Scholar Plus" : undefined),
  });

  if (cloudflare?.enabled) {
    items.push({
      id: "cloudflare",
      provider: "cloudflare",
      model: cloudflare.fastModel,
      label: "Workers AI",
      subtitle: `${cloudflare.fastModel} · Edge fallback`,
      badge: "Free",
      requiresPlus: false,
      available: true,
      capabilities: ["fast"],
    });
  }

  return items;
}
