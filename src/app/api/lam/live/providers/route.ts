import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { liveTutorProviderStatus } from "@/lib/live-tutor/providers";
import { resolveUserEntitlements } from "@/lib/subscriptions/entitlements";
import { getUserAISettings } from "@/lib/ai/user-provider";
import {
  buildLamModelCatalogue,
  getDailyLamMessageLimit,
  getMaxLamOutputTokens,
  getProviderRegistry,
} from "@/lib/ai/provider-registry";

export const runtime = "nodejs";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  const [access, custom] = await Promise.all([resolveUserEntitlements(user.id), getUserAISettings(user.id)]);
  const providers = liveTutorProviderStatus().map((item) => {
    if (item.id === "auto") return item;
    if (custom?.scopes.includes("lam") && custom.provider === item.id) return { ...item, available: true, model: custom.model, models: [custom.model], note: "Your API key" };
    if (access.plan === "FREE" && item.id !== "groq") return { ...item, available: false, models: [], note: "Scholar Plus or your own API key" };
    if (access.plan === "FREE" && item.id === "groq") return { ...item, models: item.model ? [item.model] : [] };
    return item;
  });
  providers[0] = { ...providers[0], available: providers.slice(1).some((item) => item.available) };

  const lamCustom = custom?.scopes.includes("lam")
    ? { provider: custom.provider, model: custom.model }
    : null;
  const catalogue = buildLamModelCatalogue({ plan: access.plan, custom: lamCustom });
  const registry = getProviderRegistry().map((item) => ({
    id: item.id,
    label: item.label,
    enabled: item.enabled,
    coolingDown: item.coolingDown,
    cooldownRemainingSec: item.cooldownRemainingSec,
    minorEligibleInProd: item.minorEligibleInProd,
    commercialAllowed: item.commercialAllowed,
    ...(item.disabledReason ? { disabledReason: item.disabledReason } : {}),
  }));
  const isPlus = access.plan !== "FREE";

  return NextResponse.json(
    {
      ok: true,
      providers,
      catalogue,
      routingModes: ["auto", "flash", "think", "vision"],
      registry,
      dailyQuota: {
        limit: getDailyLamMessageLimit(isPlus),
        maxOutputTokens: getMaxLamOutputTokens(isPlus),
      },
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
