// GLM Zcode maintenance: piggybacks on usage polling (no scheduler). Requests reset
// opportunities and auto-claims weekend plans when epoch gates are due, and enriches
// the quota response with all active billing plans + reset/claim state. Fail-open:
// any error degrades the enrichment, never breaks the quota response.
import { createHash, randomUUID } from "node:crypto";

import { getProviderConnectionById, updateProviderConnection, getSettings, getOrCreateZcodeDeviceMid } from "@/lib/localDb";
import {
  ZcodeApiError,
  fetchZcodeResetStatus,
  fetchZcodePlanBalance,
  requestZcodeResetOpportunity,
  fetchZcodeClaimPreview,
  claimZcodePlan,
} from "open-sse/services/usage/glmZcode.js";
import { parseResetTime } from "open-sse/services/usage/shared.js";
import { GLM_ZCODE_CONFIG } from "@/shared/constants/config";

const C = GLM_ZCODE_CONFIG;
const WEEKEND_PLAN_RE = /weekend/i;

// Survive Next.js hot reload; cache + in-flight dedupe are memory-only.
const g = (globalThis.__glmZcodeMaintenance ??= {
  cache: new Map(),    // connectionId → { at, enrichment }
  inFlight: new Map(), // connectionId → Promise<enrichment>
});

const DEFAULT_CLAIM_STATE = {
  available: false,
  planId: null,
  planName: null,
  lastClaimedAt: null,
  lastError: null,
  endsAt: null,
};

// Browser-safe claim copy. Thrown exceptions never reach the browser or persisted
// state (raw text stays in server logs); only ZCode's server-translated business
// message (bounded) is user-facing.
export const ZCODE_CLAIM_FAILED_MESSAGE = "Weekend plan claim failed. It will be retried automatically.";
export const ZCODE_SESSION_EXPIRED_MESSAGE = "ZCode session expired — re-login to enable claim and resets.";
const CLAIM_MESSAGE_MAX_CHARS = 200;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

export function sanitizeZcodeClaimMessage(message) {
  if (typeof message !== "string") return ZCODE_CLAIM_FAILED_MESSAGE;
  const cleaned = message.replace(CONTROL_CHARS_RE, "").trim().slice(0, CLAIM_MESSAGE_MAX_CHARS).trim();
  return cleaned || ZCODE_CLAIM_FAILED_MESSAGE;
}

export function isGlmZcodeEligible(connection) {
  return connection?.provider === "glm"
    && connection?.authType === "oauth"
    && Boolean(connection?.providerSpecificData?.zcodeJwtToken);
}

export async function runGlmZcodeMaintenance(connection, proxyOptions = null, { force = false } = {}) {
  if (!isGlmZcodeEligible(connection)) return null;
  const id = connection.id;

  const pending = g.inFlight.get(id);
  if (pending) return pending;

  const cached = g.cache.get(id);
  if (!force && cached && Date.now() - cached.at < C.enrichCacheTtlMs) return cached.enrichment;

  const promise = runMaintenance(connection, proxyOptions)
    .catch((error) => {
      // runMaintenance is fail-open internally; last-resort guard so the quota
      // response can never break.
      console.warn(`[ZcodeMaintenance] ${id}: unexpected failure: ${error?.message}`);
      return emptyEnrichment(connection.providerSpecificData);
    })
    .finally(() => {
      g.inFlight.delete(id);
    });
  g.inFlight.set(id, promise);
  return promise;
}

function isAuthError(error) {
  return error instanceof ZcodeApiError && error.kind === "auth";
}

async function runMaintenance(connection, proxyOptions) {
  const id = connection.id;
  const psd = connection.providerSpecificData || {};
  const zcodeJwt = psd.zcodeJwtToken;
  const businessToken = psd.zaiBusinessToken ?? null;
  const now = Date.now();

  let autoClaim = true;
  let sessionExpired = psd.zcodeSessionExpired === true;
  let claimState = psd.zcodeClaimState ?? null;
  let nextOpportunityAt = psd.zcodeNextOpportunityAt ?? null;
  let nextClaimCheckAt = psd.zcodeNextClaimCheckAt ?? null;
  let status = null;
  let balance = null;
  let balanceAttempted = false;
  let balanceSucceeded = false;
  let balanceError = null;

  try {
    const settings = await getSettings();
    autoClaim = settings?.glmAutoClaim?.connections?.[id] !== false;
  } catch (error) {
    console.warn(`[ZcodeMaintenance] ${id}: settings read failed: ${error?.message}`);
  }

  // Display: available resets. A successful call clears the expired-session flag;
  // an auth failure sets it and parks the JWT gates below.
  try {
    status = await fetchZcodeResetStatus({ zcodeJwt, businessToken, proxyOptions });
    sessionExpired = false;
  } catch (error) {
    console.warn(`[ZcodeMaintenance] ${id}: reset status failed: ${error?.message}`);
    if (isAuthError(error)) sessionExpired = true;
  }

  // Display: billing plans require the OAuth JWT plus an installation-local device identity.
  // Balance failures neither set nor clear the expired-session flag.
  try {
    balanceAttempted = true;
    const deviceMid = await getOrCreateZcodeDeviceMid();
    balance = await fetchZcodePlanBalance({ zcodeJwt, deviceMid, proxyOptions });
    balanceSucceeded = true;
  } catch (error) {
    const rawBalanceError = typeof error?.message === "string" ? error.message : null;
    balanceError = "Plan balance is temporarily unavailable.";
    console.warn(`[ZcodeMaintenance] ${id}: plan balance failed: ${rawBalanceError}`);
  }

  // Gate 1: request reset opportunities (one call covers both reset types).
  if (!sessionExpired && now >= (nextOpportunityAt ?? 0)) {
    try {
      const result = await requestZcodeResetOpportunity({
        zcodeJwt,
        businessToken,
        idempotencyKey: randomUUID(),
        proxyOptions,
      });
      sessionExpired = false;
      if (result?.granted) {
        nextOpportunityAt = now + C.opportunityGrantedMs;
        // Refresh the display so the new grants show up in this enrichment.
        try {
          status = await fetchZcodeResetStatus({ zcodeJwt, businessToken, proxyOptions });
        } catch (error) {
          console.warn(`[ZcodeMaintenance] ${id}: status re-fetch failed: ${error?.message}`);
          if (isAuthError(error)) sessionExpired = true;
        }
      } else {
        const serverNext = Number.isFinite(result?.nextTryAt) ? result.nextTryAt : 0;
        nextOpportunityAt = Math.max(serverNext, now + C.opportunityMinRetryMs);
      }
    } catch (error) {
      console.warn(`[ZcodeMaintenance] ${id}: reset opportunity failed: ${error?.message}`);
      if (isAuthError(error)) {
        nextOpportunityAt = now + C.authCooldownMs;
        sessionExpired = true;
      } else if (error instanceof ZcodeApiError && error.kind === "transport") {
        nextOpportunityAt = now + C.opportunityTransientRetryMs;
      } else {
        // Throttled or stable business error.
        nextOpportunityAt = now + C.opportunityErrorCooldownMs;
      }
    }
  }

  // Gate 2: auto-claim weekend plans (default ON for OAuth connections).
  if (autoClaim && !sessionExpired && now >= (nextClaimCheckAt ?? 0)) {
    try {
      const preview = await fetchZcodeClaimPreview({ zcodeJwt, proxyOptions });
      sessionExpired = false;
      const weekendPlans = (Array.isArray(preview?.plans) ? preview.plans : [])
        .filter((plan) => WEEKEND_PLAN_RE.test(plan?.name || ""));

      // Refresh claim state on every preview run so the UI keeps state between gates.
      claimState = {
        ...DEFAULT_CLAIM_STATE,
        ...(claimState || {}),
        available: weekendPlans.length > 0,
        planId: weekendPlans[0]?.planId ?? null,
        planName: weekendPlans[0]?.name ?? null,
      };

      if (weekendPlans.length === 0) {
        nextClaimCheckAt = now + C.claimEmptyPreviewMs;
      } else {
        let claimed = false;
        for (const plan of weekendPlans) {
          try {
            const result = await claimZcodePlan({ zcodeJwt, planId: plan.planId, proxyOptions });
            if (result?.success) {
              claimed = true;
              claimState = {
                ...claimState,
                available: false,
                planId: result.plan?.planId ?? plan.planId ?? null,
                planName: plan.name ?? null,
                lastClaimedAt: new Date(now).toISOString(),
                lastError: null,
                endsAt: result.plan?.endsAt ?? null,
              };
            } else {
              claimState = { ...claimState, lastError: sanitizeZcodeClaimMessage(result?.message) };
            }
          } catch (error) {
            console.warn(`[ZcodeMaintenance] ${id}: claim ${plan?.planId} failed: ${error?.message}`);
            if (isAuthError(error)) {
              sessionExpired = true;
              nextClaimCheckAt = now + C.authCooldownMs;
              break;
            }
            claimState = { ...claimState, lastError: ZCODE_CLAIM_FAILED_MESSAGE };
          }
        }
        if (!sessionExpired) {
          nextClaimCheckAt = claimed ? now + C.claimSuccessMs : now + C.claimFailureMs;
        }
      }
    } catch (error) {
      console.warn(`[ZcodeMaintenance] ${id}: claim preview failed: ${error?.message}`);
      if (isAuthError(error)) {
        sessionExpired = true;
        nextClaimCheckAt = now + C.authCooldownMs;
      } else {
        nextClaimCheckAt = now + C.claimFailureMs;
      }
    }
  }

  // Persist only changed fields; re-read the connection so concurrent updates
  // to providerSpecificData are merged, not clobbered.
  const patch = {};
  if (nextOpportunityAt !== (psd.zcodeNextOpportunityAt ?? null)) patch.zcodeNextOpportunityAt = nextOpportunityAt;
  if (nextClaimCheckAt !== (psd.zcodeNextClaimCheckAt ?? null)) patch.zcodeNextClaimCheckAt = nextClaimCheckAt;
  if (sessionExpired !== (psd.zcodeSessionExpired === true)) patch.zcodeSessionExpired = sessionExpired;
  if (JSON.stringify(claimState) !== JSON.stringify(psd.zcodeClaimState ?? null)) patch.zcodeClaimState = claimState;

  if (Object.keys(patch).length > 0) {
    try {
      const fresh = await getProviderConnectionById(id);
      if (fresh) {
        await updateProviderConnection(id, {
          providerSpecificData: { ...(fresh.providerSpecificData || {}), ...patch },
        });
      }
    } catch (error) {
      console.warn(`[ZcodeMaintenance] ${id}: persist failed: ${error?.message}`);
    }
  }

  const enrichment = buildEnrichment({
    balance,
    balanceAttempted,
    balanceSucceeded,
    balanceError,
    status,
    claimState,
    sessionExpired,
    autoClaim,
    nextOpportunityAt,
    nextClaimCheckAt,
  });
  g.cache.set(id, { at: Date.now(), enrichment });
  return enrichment;
}

function summarizeResets(resets) {
  const list = Array.isArray(resets) ? resets : [];
  const expires = list.map((reset) => reset?.expireAt).filter((value) => Number.isFinite(value));
  return {
    count: list.length,
    soonestExpireAt: expires.length > 0 ? Math.min(...expires) : null,
  };
}

function displayPlanText(value) {
  return typeof value === "string" ? value.replace(CONTROL_CHARS_RE, "").trim().slice(0, 200) : "";
}

function buildEnrichment({
  balance,
  balanceAttempted = false,
  balanceSucceeded = false,
  balanceError = null,
  status,
  claimState,
  sessionExpired,
  autoClaim,
  nextOpportunityAt = null,
  nextClaimCheckAt = null,
}) {
  const serverSeconds = typeof balance?.serverTime === "number" || typeof balance?.serverTime === "string"
    ? Number(balance.serverTime) : NaN;
  const serverMs = serverSeconds * 1000;
  const referenceTime = serverSeconds > 0 && Number.isFinite(new Date(serverMs).getTime()) ? serverMs : Date.now();
  const allPlans = Array.isArray(balance?.plans) ? balance.plans : [];
  const activePlans = allPlans.filter((plan) => {
    const endsAt = parseResetTime(plan?.endsAt);
    return plan?.status === "active" && (!endsAt || Date.parse(endsAt) > referenceTime);
  });
  const balanceBuckets = Array.isArray(balance?.balances) ? balance.balances : [];
  const bucketsByPlan = new Map(activePlans.map((plan) => [plan, []]));
  const quotas = {};
  let activeWeekendBucketCount = 0;
  for (const bucket of balanceBuckets) {
    const expiresAt = parseResetTime(bucket?.expiresAt);
    if (expiresAt && Date.parse(expiresAt) <= referenceTime) continue;
    // Prefer an exact instance match, including expired instances, before the
    // product fallback. Never attach an expired instance's bucket to a new one.
    const exactPlan = bucket?.userPlanId != null
      ? allPlans.find((plan) => plan?.userPlanId === bucket.userPlanId) : null;
    const candidates = exactPlan ? [exactPlan] : allPlans.filter((plan) =>
      !(bucket?.userPlanId != null && plan?.userPlanId != null)
      && bucket?.planId != null && plan?.planId === bucket.planId,
    );
    // Without instance IDs an ambiguous product match cannot be safely attributed.
    const plan = candidates.length === 1 ? candidates[0] : null;
    if (!bucketsByPlan.has(plan)) continue;
    bucketsByPlan.get(plan).push(bucket);
    const weekend = WEEKEND_PLAN_RE.test(plan.name || "");
    if (weekend) activeWeekendBucketCount += 1;
    const name = [weekend ? "Weekend" : displayPlanText(plan.name) || "ZCode plan", displayPlanText(bucket?.showName)]
      .filter(Boolean).join(" · ");
    // Opaque, stable keys retain equal display labels without exposing user IDs.
    const identity = JSON.stringify([
      plan.userPlanId, plan.planId, plan.startsAt, bucket?.bucketId,
      bucket?.entitlementId, bucket?.showName, bucket?.meter, bucket?.unitType,
      bucket?.periodStart, bucket?.periodEnd, bucket?.expiresAt,
    ]);
    const baseKey = `zcode:${createHash("sha256").update(identity).digest("hex")}`;
    let key = baseKey;
    let duplicate = 1;
    while (Object.hasOwn(quotas, key)) key = `${baseKey}:${duplicate++}`;
    const total = bucket?.totalUnits ?? 0;
    const remaining = bucket?.remainingUnits ?? 0;
    quotas[key] = {
      name,
      used: bucket?.usedUnits ?? 0,
      total,
      remaining,
      remainingPercentage: total > 0 ? (remaining / total) * 100 : 0,
      resetAt: expiresAt,
      unlimited: false,
      // Billing buckets have a hard expiry, not a guaranteed recurring refresh.
      recurring: false,
    };
  }
  const plans = activePlans.map((plan) => {
    const entitlements = Array.isArray(plan.entitlements) ? plan.entitlements : [];
    const effectiveTimes = entitlements.map((entry) => parseResetTime(entry?.effective_at))
      .filter(Boolean).map(Date.parse).filter((time) => Number.isFinite(time) && time > 0)
      .sort((a, b) => a - b);
    const nextEffective = effectiveTimes.find((time) => time > referenceTime);
    const effectiveTime = nextEffective ?? effectiveTimes.at(-1);
    return {
      name: displayPlanText(plan.name) || "ZCode plan",
      status: nextEffective != null ? "pending"
        : bucketsByPlan.get(plan).length === 0 && effectiveTimes.length > 0 ? "refreshable" : "active",
      effectiveAt: effectiveTime != null ? new Date(effectiveTime).toISOString() : null,
      endsAt: parseResetTime(plan.endsAt),
      models: [...new Set(entitlements.map((entry) => displayPlanText(entry?.show_name)).filter(Boolean))],
    };
  });

  return {
    quotas,
    zcode: {
      resets: {
        fiveHour: summarizeResets(status?.fiveHour),
        week: summarizeResets(status?.week),
      },
      claim: { ...DEFAULT_CLAIM_STATE, ...(claimState || {}), autoClaim },
      codingPlan: {
        plans,
        balance: {
          status: balanceSucceeded ? "available" : balanceAttempted ? "error" : "unavailable",
          activeBucketCount: Object.keys(quotas).length,
          activeWeekendBucketCount,
          error: balanceError,
        },
        gate: {
          nextOpportunityAt,
          nextClaimCheckAt,
        },
      },
      sessionExpired,
    },
  };
}

function emptyEnrichment(psd = {}) {
  return buildEnrichment({
    balance: null,
    balanceAttempted: false,
    balanceError: null,
    status: null,
    claimState: psd?.zcodeClaimState ?? null,
    sessionExpired: psd?.zcodeSessionExpired === true,
    autoClaim: true,
    nextOpportunityAt: psd?.zcodeNextOpportunityAt ?? null,
    nextClaimCheckAt: psd?.zcodeNextClaimCheckAt ?? null,
  });
}