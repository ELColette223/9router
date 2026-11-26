import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

// Keep ZcodeApiError real so instanceof/kind checks work in the maintenance module.
vi.mock("open-sse/services/usage/glmZcode.js", async () => {
  const { ZcodeApiError } = await vi.importActual("open-sse/services/usage/glmZcode.js");
  return {
    ZcodeApiError,
    fetchZcodeClaimPreview: vi.fn(),
    claimZcodePlan: vi.fn(),
    fetchZcodePlanBalance: vi.fn(),
    fetchZcodeResetStatus: vi.fn(),
    requestZcodeResetOpportunity: vi.fn(),
  };
});

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getOrCreateZcodeDeviceMid: vi.fn(),
}));

const NOW = 1700000000000;

function makeConnection(psdOverrides = {}, connOverrides = {}) {
  return {
    id: "c1",
    provider: "glm",
    authType: "oauth",
    accessToken: "ak.sk",
    providerSpecificData: { zcodeJwtToken: "jwt", zaiBusinessToken: "biz", ...psdOverrides },
    ...connOverrides,
  };
}

const emptyStatus = () => ({
  fiveHour: [],
  week: [],
  latestFiveHourUsedAt: null,
  latestWeekUsedAt: null,
  hasUnreadHistory: false,
});
const emptyBalance = () => ({ serverTime: null, plans: [], balances: [] });

describe("glm zcode maintenance", () => {
  let db;
  let isGlmZcodeEligible;
  let runGlmZcodeMaintenance;
  let ZcodeApiError;
  let fetchZcodeClaimPreview;
  let claimZcodePlan;
  let fetchZcodePlanBalance;
  let fetchZcodeResetStatus;
  let requestZcodeResetOpportunity;
  let getProviderConnectionById;
  let updateProviderConnection;
  let getSettings;
  let getOrCreateZcodeDeviceMid;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    delete globalThis.__glmZcodeMaintenance;

    ({
      ZcodeApiError,
      fetchZcodeClaimPreview,
      claimZcodePlan,
      fetchZcodePlanBalance,
      fetchZcodeResetStatus,
      requestZcodeResetOpportunity,
    } = await import("open-sse/services/usage/glmZcode.js"));
    ({ getProviderConnectionById, updateProviderConnection, getSettings, getOrCreateZcodeDeviceMid } = await import("@/lib/localDb"));
    ({ isGlmZcodeEligible, runGlmZcodeMaintenance } = await import("@/shared/services/glmZcodeMaintenance.js"));

    // In-memory DB: connection row + settings, merged on update like the real repo.
    db = { connection: makeConnection(), settings: {} };
    getProviderConnectionById.mockImplementation(async (id) =>
      id === db.connection.id ? structuredClone(db.connection) : null,
    );
    updateProviderConnection.mockImplementation(async (id, data) => {
      db.connection = { ...db.connection, ...data };
      return db.connection;
    });
    getSettings.mockImplementation(async () => db.settings);
    getOrCreateZcodeDeviceMid.mockResolvedValue("550e8400-e29b-41d4-a716-446655440000");

    fetchZcodeResetStatus.mockResolvedValue(emptyStatus());
    fetchZcodePlanBalance.mockResolvedValue(emptyBalance());
    requestZcodeResetOpportunity.mockResolvedValue({ granted: false, nextTryAt: null });
    fetchZcodeClaimPreview.mockResolvedValue({ serverTime: null, plans: [] });
    claimZcodePlan.mockResolvedValue({ success: true, code: 0, message: "", plan: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null for apikey / glm-cn / missing jwt connections", async () => {
    const fixtures = [
      makeConnection({}, { authType: "apikey" }),
      makeConnection({}, { provider: "glm-cn" }),
      makeConnection({ zcodeJwtToken: "" }),
    ];
    for (const conn of fixtures) {
      expect(isGlmZcodeEligible(conn)).toBe(false);
      await expect(runGlmZcodeMaintenance(conn)).resolves.toBeNull();
    }
    expect(fetchZcodeResetStatus).not.toHaveBeenCalled();
    expect(fetchZcodePlanBalance).not.toHaveBeenCalled();
  });

  it("enriches quotas with all active plan buckets and reset counts", async () => {
    fetchZcodePlanBalance.mockResolvedValue({
      serverTime: null,
      plans: [
        { planId: "p1", name: "ZCode Weekend Build", status: "active" },
        { planId: "p2", name: "Pro Upgrade", status: "active" },
      ],
      balances: [
        { planId: "p1", showName: "GLM-5.3-Flash", totalUnits: 300000000, usedUnits: 1000, remainingUnits: 299999000, expiresAt: 1700086400 },
        { planId: "p2", showName: "GLM-5.3", totalUnits: 100, usedUnits: 10, remainingUnits: 90, expiresAt: 1700086400 },
      ],
    });
    fetchZcodeResetStatus.mockResolvedValue({ ...emptyStatus(), fiveHour: [{ expireAt: 1700000000000 }] });

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(getOrCreateZcodeDeviceMid).toHaveBeenCalledTimes(1);
    expect(fetchZcodePlanBalance).toHaveBeenCalledWith({
      zcodeJwt: "jwt",
      deviceMid: "550e8400-e29b-41d4-a716-446655440000",
      proxyOptions: null,
    });
    expect(fetchZcodePlanBalance.mock.calls[0][0]).not.toHaveProperty("apiKey");
    expect(Object.values(result.quotas).map((quota) => quota.name)).toEqual(["Weekend · GLM-5.3-Flash", "Pro Upgrade · GLM-5.3"]);
    expect(Object.values(result.quotas)[1]).toMatchObject({ total: 100, used: 10, remaining: 90 });
    expect(Object.values(result.quotas)[0]).toEqual({
      name: "Weekend · GLM-5.3-Flash",
      used: 1000,
      total: 300000000,
      remaining: 299999000,
      remainingPercentage: (299999000 / 300000000) * 100,
      resetAt: new Date(1700086400 * 1000).toISOString(),
      unlimited: false,
      // Weekend grants are one-time: resetAt is a hard expiry, not a refresh.
      recurring: false,
    });
    expect(result.zcode.resets.fiveHour).toEqual({ count: 1, soonestExpireAt: 1700000000000 });
    expect(result.zcode.resets.week).toEqual({ count: 0, soonestExpireAt: null });
    expect(result.zcode.codingPlan).toEqual({
      plans: [
        { name: "ZCode Weekend Build", status: "active", effectiveAt: null, endsAt: null, models: [] },
        { name: "Pro Upgrade", status: "active", effectiveAt: null, endsAt: null, models: [] },
      ],
      balance: { status: "available", activeBucketCount: 2, activeWeekendBucketCount: 1, error: null },
      gate: {
        nextOpportunityAt: NOW + 300000,
        nextClaimCheckAt: NOW + 1800000,
      },
    });
    expect(result.zcode.claim.autoClaim).toBe(true);
    expect(result.zcode.sessionExpired).toBe(false);
  });

  it("reports an available empty balance when there are no active plans", async () => {
    db.connection = makeConnection({ zcodeNextOpportunityAt: NOW + 10000000, zcodeNextClaimCheckAt: NOW + 10000000 });

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result.zcode.codingPlan).toEqual({
      plans: [],
      balance: { status: "available", activeBucketCount: 0, activeWeekendBucketCount: 0, error: null },
      gate: {
        nextOpportunityAt: NOW + 10000000,
        nextClaimCheckAt: NOW + 10000000,
      },
    });
  });

  // Sanitized live billing/balance response, through the REAL client mapper.
  const liveBalance = {
    server_time: 1795095201,
    plans: [{
      name: "ZCODE GLOBAL BUILD", status: "active", plan_id: "zcode-v3-start-plan-1119",
      starts_at: 1795094303, ends_at: 1795136400,
      entitlements: [{ show_name: "GLM-5.3-Flash", period: "one_time", effective_at: 1795100400 }],
    }],
    balances: [],
  };

  async function useLiveBalance(data = liveBalance) {
    const actual = await vi.importActual("open-sse/services/usage/glmZcode.js");
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    proxyAwareFetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data }), {
      headers: { "Content-Type": "application/json" },
    }));
    fetchZcodePlanBalance.mockResolvedValueOnce(await actual.fetchZcodePlanBalance({
      zcodeJwt: "test-jwt", deviceMid: "test-device",
    }));
  }

  it("shows the live non-Weekend plan pending despite empty balances and local clock skew", async () => {
    vi.setSystemTime(Date.parse("2026-11-21T00:00:00Z"));
    await useLiveBalance();

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result.quotas).toEqual({});
    expect(result.zcode.codingPlan.plans).toEqual([{
      name: "ZCODE GLOBAL BUILD", status: "pending", effectiveAt: "2026-11-19T15:00:00.000Z",
      endsAt: "2026-11-20T01:00:00.000Z", models: ["GLM-5.3-Flash"],
    }]);
    expect(result.zcode.codingPlan.balance).toMatchObject({ status: "available", activeBucketCount: 0, activeWeekendBucketCount: 0 });
    expect(result.zcode.claim.available).toBe(false);
  });

  it("marks a due scheduled entitlement refreshable until its bucket arrives", async () => {
    await useLiveBalance({ ...liveBalance, server_time: 1795100400 });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(result.zcode.codingPlan.plans?.[0]).toMatchObject({ status: "refreshable", effectiveAt: "2026-11-19T15:00:00.000Z" });
  });

  it.each([0, "0", undefined])("treats immediate or absent effective_at (%s) as active, not refreshable", async (effective_at) => {
    await useLiveBalance({ ...liveBalance, plans: [{ ...liveBalance.plans[0], entitlements: [{ effective_at }] }] });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(result.zcode.codingPlan.plans?.[0]).toMatchObject({ status: "active", effectiveAt: null });
  });

  it("uses the local clock when serverTime is invalid and reports the next future entitlement", async () => {
    vi.setSystemTime(Date.parse("2026-11-19T14:00:00Z"));
    await useLiveBalance({ ...liveBalance, server_time: "invalid", plans: [{ ...liveBalance.plans[0], entitlements: [
      { effective_at: 1795104000 }, { effective_at: 0 }, { effective_at: 1795100400 },
    ] }] });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(result.zcode.codingPlan.plans?.[0]).toMatchObject({ status: "pending", effectiveAt: "2026-11-19T15:00:00.000Z" });
  });

  it("displays non-Weekend quota and settles a due plan without enabling new auto-claims", async () => {
    await useLiveBalance({ ...liveBalance, server_time: 1795100400, balances: [{
      plan_id: liveBalance.plans[0].plan_id, bucket_id: "bucket-1", show_name: "GLM-5.3-Flash",
      total_units: 100, used_units: 10, remaining_units: 90, expires_at: 1795136400,
    }] });
    fetchZcodeClaimPreview.mockResolvedValue({ plans: [{ name: "ZCODE GLOBAL BUILD", planId: liveBalance.plans[0].plan_id }] });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(Object.values(result.quotas)).toEqual([expect.objectContaining({
      name: "ZCODE GLOBAL BUILD · GLM-5.3-Flash", used: 10, total: 100, remaining: 90,
    })]);
    expect(result.zcode.codingPlan.plans?.[0].status).toBe("active");
    expect(result.zcode.codingPlan.balance).toMatchObject({ activeBucketCount: 1, activeWeekendBucketCount: 0 });
    expect(claimZcodePlan).not.toHaveBeenCalled();
    expect(result.zcode.claim.available).toBe(false);
  });

  it("excludes plans expired at server time even if their upstream status remains active", async () => {
    await useLiveBalance({ ...liveBalance, server_time: 1795136400, balances: [{
      plan_id: liveBalance.plans[0].plan_id, total_units: 100, remaining_units: 90,
    }] });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(result.zcode.codingPlan.plans).toEqual([]);
    expect(result.quotas).toEqual({});
    expect(result.zcode.codingPlan.balance.activeBucketCount).toBe(0);
  });

  it.each([
    [1795100399, 0, "refreshable"],
    [1795100400, 0, "refreshable"],
    [1795100401, 1, "active"],
    [undefined, 1, "active"],
  ])("filters bucket expiry %s against server time before deriving plan status", async (expires_at, count, status) => {
    // The local clock is years behind; only the upstream reference is authoritative.
    await useLiveBalance({ ...liveBalance, server_time: 1795100400,
      plans: [{ ...liveBalance.plans[0], name: "ZCode Weekend Build" }],
      balances: [{
        plan_id: liveBalance.plans[0].plan_id, bucket_id: "expiring-bucket",
        show_name: "GLM-5.3-Flash", total_units: 100, remaining_units: 90, expires_at,
      }],
    });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(Object.values(result.quotas)).toHaveLength(count);
    expect(result.zcode.codingPlan.balance).toMatchObject({ activeBucketCount: count, activeWeekendBucketCount: count });
    expect(result.zcode.codingPlan.plans).toEqual([expect.objectContaining({ status })]);
  });

  it("keeps inactive client instances to reject ambiguous buckets but accepts an exact active owner", async () => {
    const payload = {
      ...liveBalance,
      server_time: 1795100400,
      plans: [
        { ...liveBalance.plans[0], user_plan_id: "expired-instance", status: " EXPIRED ", ends_at: 1795100300 },
        { ...liveBalance.plans[0], user_plan_id: "active-instance" },
      ],
      balances: [{
        plan_id: liveBalance.plans[0].plan_id, bucket_id: "ambiguous-bucket",
        total_units: 999, remaining_units: 999, expires_at: 1795136400,
      }],
    };
    await useLiveBalance(payload);
    const ambiguous = await runGlmZcodeMaintenance(db.connection);
    expect(ambiguous.quotas).toEqual({});
    expect(ambiguous.zcode.codingPlan.balance.activeBucketCount).toBe(0);
    expect(ambiguous.zcode.codingPlan.plans).toEqual([expect.objectContaining({ status: "refreshable" })]);

    await useLiveBalance({ ...payload, balances: [
      ...payload.balances,
      { ...payload.balances[0], bucket_id: "exact-active", user_plan_id: "active-instance", total_units: 100 },
      { ...payload.balances[0], bucket_id: "exact-expired", user_plan_id: "expired-instance", total_units: 200 },
    ] });
    const exact = await runGlmZcodeMaintenance(db.connection, null, { force: true });
    expect(Object.values(exact.quotas).map((quota) => quota.total)).toEqual([100]);
    expect(exact.zcode.codingPlan.balance.activeBucketCount).toBe(1);
    expect(exact.zcode.codingPlan.plans).toEqual([expect.objectContaining({ status: "active" })]);
  });

  it("matches plan instances by userPlanId without leaking IDs or mixing expired instances", async () => {
    fetchZcodePlanBalance.mockResolvedValue({
      serverTime: NOW / 1000,
      plans: [
        { planId: "same-product", userPlanId: "expired-private-id", name: "Old", status: "active", endsAt: NOW / 1000 },
        { planId: "same-product", userPlanId: "active-private-id", name: "Current", status: "active", endsAt: NOW / 1000 + 60 },
      ],
      balances: [
        { planId: "same-product", userPlanId: "expired-private-id", showName: "Model", totalUnits: 999 },
        { planId: "same-product", userPlanId: "active-private-id", showName: "Model", totalUnits: 100 },
      ],
    });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(result.zcode.codingPlan.plans).toEqual([{
      name: "Current", status: "active", effectiveAt: null, endsAt: "2023-11-14T22:14:20.000Z", models: [],
    }]);
    expect(Object.values(result.quotas).map((quota) => quota.total)).toEqual([100]);
    expect(result.zcode.codingPlan.balance.activeBucketCount).toBe(1);
    expect(JSON.stringify(result)).not.toContain("private-id");
  });

  it.each([true, false])("falls back to planId when only one side has userPlanId (plan side: %s)", async (planSide) => {
    fetchZcodePlanBalance.mockResolvedValue({
      plans: [{ planId: "p", userPlanId: planSide ? "instance" : null, name: "Global", status: "active" }],
      balances: [{ planId: "p", userPlanId: planSide ? null : "instance", showName: "Model", totalUnits: 100 }],
    });
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(Object.values(result.quotas).map((quota) => quota.total)).toEqual([100]);
    expect(result.zcode.codingPlan.balance.activeBucketCount).toBe(1);
  });

  it("preserves same-label buckets with stable distinct keys when their order changes", async () => {
    const balance = {
      plans: [{ planId: "p", name: "ZCode Weekend Build", status: "active" }],
      balances: [
        { planId: "p", bucketId: "first-bucket", showName: "Model", totalUnits: 100 },
        { planId: "p", bucketId: "second-bucket", showName: "Model", totalUnits: 200 },
      ],
    };
    fetchZcodePlanBalance.mockResolvedValue(balance);
    const first = await runGlmZcodeMaintenance(db.connection);
    expect(Object.values(first.quotas).map((quota) => quota.total)).toEqual([100, 200]);
    expect(Object.values(first.quotas).map((quota) => quota.name)).toEqual(["Weekend · Model", "Weekend · Model"]);
    expect(first.zcode.codingPlan.balance).toMatchObject({ activeBucketCount: 2, activeWeekendBucketCount: 2 });
    fetchZcodePlanBalance.mockResolvedValue({ ...balance, balances: [...balance.balances].reverse() });
    const second = await runGlmZcodeMaintenance(db.connection, null, { force: true });
    expect(second.quotas).toEqual(first.quotas);
  });

  it("skips opportunity before epoch, calls when due", async () => {
    db.connection = makeConnection({ zcodeNextOpportunityAt: NOW + 1, zcodeNextClaimCheckAt: NOW + 10000000 });
    requestZcodeResetOpportunity.mockResolvedValue({ granted: true, nextTryAt: null });

    await runGlmZcodeMaintenance(db.connection);
    expect(requestZcodeResetOpportunity).not.toHaveBeenCalled();

    // Advance past both the opportunity epoch and the enrichment cache TTL.
    vi.advanceTimersByTime(61000);
    const now2 = Date.now();
    await runGlmZcodeMaintenance(db.connection);

    expect(requestZcodeResetOpportunity).toHaveBeenCalledTimes(1);
    const arg = requestZcodeResetOpportunity.mock.calls[0][0];
    expect(arg.zcodeJwt).toBe("jwt");
    expect(arg.businessToken).toBe("biz");
    expect(typeof arg.idempotencyKey).toBe("string");
    expect(arg.idempotencyKey.length).toBeGreaterThan(0);
    expect(db.connection.providerSpecificData.zcodeNextOpportunityAt).toBe(now2 + 600000);
    const payload = updateProviderConnection.mock.calls.at(-1)[1];
    expect(payload.providerSpecificData.zcodeNextOpportunityAt).toBe(now2 + 600000);
    expect(payload.providerSpecificData.zcodeJwtToken).toBe("jwt");
    // Granted → status re-fetched: run 1 once, run 2 initial + re-fetch.
    expect(fetchZcodeResetStatus).toHaveBeenCalledTimes(3);
  });

  it("denied honors next_try_at floor", async () => {
    requestZcodeResetOpportunity.mockResolvedValue({ granted: false, nextTryAt: NOW + 999999999 });
    await runGlmZcodeMaintenance(db.connection);
    expect(db.connection.providerSpecificData.zcodeNextOpportunityAt).toBe(NOW + 999999999);
  });

  it("denied falls back to min retry when next_try_at is in the past", async () => {
    requestZcodeResetOpportunity.mockResolvedValue({ granted: false, nextTryAt: NOW - 5000 });
    await runGlmZcodeMaintenance(db.connection);
    expect(db.connection.providerSpecificData.zcodeNextOpportunityAt).toBe(NOW + 300000);
  });

  it("throttled opportunity backs off 10min", async () => {
    requestZcodeResetOpportunity.mockRejectedValue(new ZcodeApiError("429", { kind: "throttled", status: 429 }));
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(db.connection.providerSpecificData.zcodeNextOpportunityAt).toBe(NOW + 600000);
    expect(result.zcode.sessionExpired).toBe(false);
  });

  it("transport opportunity failure retries in 5min", async () => {
    requestZcodeResetOpportunity.mockRejectedValue(new ZcodeApiError("network down", { kind: "transport" }));
    await runGlmZcodeMaintenance(db.connection);
    expect(db.connection.providerSpecificData.zcodeNextOpportunityAt).toBe(NOW + 300000);
  });

  it("auth opportunity failure marks session expired and backs off 24h", async () => {
    requestZcodeResetOpportunity.mockRejectedValue(new ZcodeApiError("401", { kind: "auth", status: 401 }));
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(db.connection.providerSpecificData.zcodeNextOpportunityAt).toBe(NOW + 86400000);
    expect(db.connection.providerSpecificData.zcodeSessionExpired).toBe(true);
    expect(result.zcode.sessionExpired).toBe(true);
    // Claim gate is skipped once the session is expired.
    expect(fetchZcodeClaimPreview).not.toHaveBeenCalled();
  });

  it("auto-claim claims only weekend plans", async () => {
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [
        { name: "ZCode Weekend Build", planId: "w1" },
        { name: "Pro Upgrade", planId: "p1" },
      ],
    });
    claimZcodePlan.mockResolvedValue({
      success: true,
      code: 0,
      message: "",
      plan: { planId: "w1", status: "active", startsAt: null, endsAt: "2026-11-16T00:00:00.000Z", entitlements: [] },
    });

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(claimZcodePlan).toHaveBeenCalledTimes(1);
    expect(claimZcodePlan.mock.calls[0][0]).toMatchObject({ zcodeJwt: "jwt", planId: "w1" });
    expect(db.connection.providerSpecificData.zcodeNextClaimCheckAt).toBe(NOW + 21600000);
    const claimState = db.connection.providerSpecificData.zcodeClaimState;
    expect(claimState.lastClaimedAt).toBeTruthy();
    expect(claimState.planId).toBe("w1");
    expect(claimState.endsAt).toBe("2026-11-16T00:00:00.000Z");
    expect(result.zcode.claim.lastClaimedAt).toBeTruthy();
    expect(result.zcode.claim.available).toBe(false);
  });

  it("auto-claim disabled by settings", async () => {
    db.settings = { glmAutoClaim: { connections: { c1: false } } };
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(fetchZcodeClaimPreview).not.toHaveBeenCalled();
    expect(claimZcodePlan).not.toHaveBeenCalled();
    expect(result.zcode.claim.autoClaim).toBe(false);
  });

  it("empty preview backs off 30min", async () => {
    const result = await runGlmZcodeMaintenance(db.connection);
    expect(claimZcodePlan).not.toHaveBeenCalled();
    expect(db.connection.providerSpecificData.zcodeNextClaimCheckAt).toBe(NOW + 1800000);
    expect(db.connection.providerSpecificData.zcodeClaimState.available).toBe(false);
    expect(result.zcode.claim.available).toBe(false);
  });

  it("failed claim keeps the server message and backs off 30min", async () => {
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [{ name: "ZCode Weekend Build", planId: "w1" }],
    });
    claimZcodePlan.mockResolvedValue({ success: false, code: 1003, message: "already claimed", plan: null });

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(db.connection.providerSpecificData.zcodeNextClaimCheckAt).toBe(NOW + 1800000);
    expect(db.connection.providerSpecificData.zcodeClaimState.lastError).toBe("already claimed");
    expect(result.zcode.claim.lastError).toBe("already claimed");
  });

  it("thrown claim errors persist only the generic claim failure message", async () => {
    const raw = "boom: token=secret-xyz";
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [{ name: "ZCode Weekend Build", planId: "w1" }],
    });
    claimZcodePlan.mockRejectedValue(new ZcodeApiError(raw, { kind: "transport" }));

    const result = await runGlmZcodeMaintenance(db.connection);

    const generic = "Weekend plan claim failed. It will be retried automatically.";
    expect(db.connection.providerSpecificData.zcodeClaimState.lastError).toBe(generic);
    expect(result.zcode.claim.lastError).toBe(generic);
    expect(JSON.stringify(result)).not.toContain("secret-xyz");
    expect(JSON.stringify(db.connection.providerSpecificData)).not.toContain("secret-xyz");
    expect(db.connection.providerSpecificData.zcodeNextClaimCheckAt).toBe(NOW + 1800000);
  });

  it("unexpected non-ZCode claim errors persist only the generic claim failure message", async () => {
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [{ name: "ZCode Weekend Build", planId: "w1" }],
    });
    claimZcodePlan.mockRejectedValue(new Error("boom: token=secret-xyz"));

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result.zcode.claim.lastError).toBe("Weekend plan claim failed. It will be retried automatically.");
    expect(JSON.stringify(result)).not.toContain("secret-xyz");
  });

  it("business claim failure copy is bounded: control chars stripped and capped at 200", async () => {
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [{ name: "ZCode Weekend Build", planId: "w1" }],
    });
    const long = `  Plan\u0000 already\u0007 claimed\u001b[31m ${"x".repeat(400)}\n`;
    claimZcodePlan.mockResolvedValue({ success: false, code: 1003, message: long, plan: null });

    const result = await runGlmZcodeMaintenance(db.connection);

    const lastError = result.zcode.claim.lastError;
    expect(lastError.startsWith("Plan already claimed[31m x")).toBe(true);
    expect(lastError).toHaveLength(200);
    expect(lastError).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(db.connection.providerSpecificData.zcodeClaimState.lastError).toBe(lastError);
  });

  it("empty business claim failure copy falls back to the generic message", async () => {
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [{ name: "ZCode Weekend Build", planId: "w1" }],
    });
    claimZcodePlan.mockResolvedValue({ success: false, code: 1003, message: " \u0000 ", plan: null });

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result.zcode.claim.lastError).toBe("Weekend plan claim failed. It will be retried automatically.");
  });

  it("fail-open on client errors", async () => {
    // Both display calls down and both gates parked → defaults, never null or throw.
    db.connection = makeConnection({ zcodeNextOpportunityAt: NOW + 10000000, zcodeNextClaimCheckAt: NOW + 10000000 });
    fetchZcodeResetStatus.mockRejectedValue(new ZcodeApiError("down", { kind: "transport" }));
    fetchZcodePlanBalance.mockRejectedValue(new ZcodeApiError("down", { kind: "transport" }));

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result).toEqual({
      quotas: {},
      zcode: {
        resets: {
          fiveHour: { count: 0, soonestExpireAt: null },
          week: { count: 0, soonestExpireAt: null },
        },
        claim: {
          available: false,
          planId: null,
          planName: null,
          autoClaim: true,
          lastError: null,
          lastClaimedAt: null,
          endsAt: null,
        },
        codingPlan: {
          plans: [],
          balance: { status: "error", activeBucketCount: 0, activeWeekendBucketCount: 0, error: "Plan balance is temporarily unavailable." },
          gate: {
            nextOpportunityAt: NOW + 10000000,
            nextClaimCheckAt: NOW + 10000000,
          },
        },
        sessionExpired: false,
      },
    });
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });

  it("device MID failure is fail-open while reset and claim mechanics continue", async () => {
    getOrCreateZcodeDeviceMid.mockRejectedValue(new Error("storage unavailable"));
    fetchZcodeResetStatus.mockResolvedValue({ ...emptyStatus(), week: [{ expireAt: NOW + 1000 }] });
    fetchZcodeClaimPreview.mockResolvedValue({ serverTime: null, plans: [{ name: "ZCode Weekend Build", planId: "w1" }] });

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result.quotas).toEqual({});
    expect(result.zcode.resets.week).toEqual({ count: 1, soonestExpireAt: NOW + 1000 });
    expect(fetchZcodePlanBalance).not.toHaveBeenCalled();
    expect(fetchZcodeClaimPreview).toHaveBeenCalledTimes(1);
    expect(requestZcodeResetOpportunity).toHaveBeenCalledTimes(1);
  });

  it("exposes only the generic balance failure message while the rest of maintenance resolves", async () => {
    const upstreamError = "upstream 503: account=private-token; request-id=abc123";
    fetchZcodeResetStatus.mockResolvedValue({ ...emptyStatus(), week: [{ expireAt: NOW + 5000 }, { expireAt: NOW + 1000 }] });
    fetchZcodePlanBalance.mockRejectedValue(new Error(upstreamError));

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result.quotas).toEqual({});
    expect(result.zcode.resets.week).toEqual({ count: 2, soonestExpireAt: NOW + 1000 });
    expect(result.zcode.codingPlan.balance).toEqual({
      status: "error",
      activeBucketCount: 0,
      activeWeekendBucketCount: 0,
      error: "Plan balance is temporarily unavailable.",
    });
    expect(JSON.stringify(result)).not.toContain(upstreamError);
  });

  it("returns unavailable balance state with persisted gates after an unexpected failure", async () => {
    const psd = {
      zcodeJwtToken: "jwt",
      zcodeNextOpportunityAt: NOW + 111000,
      zcodeNextClaimCheckAt: NOW + 222000,
    };
    Object.defineProperty(psd, "zaiBusinessToken", {
      enumerable: true,
      get() {
        throw new Error("unexpected maintenance failure");
      },
    });
    db.connection = makeConnection();
    db.connection.providerSpecificData = psd;

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(fetchZcodePlanBalance).not.toHaveBeenCalled();
    expect(result.zcode.codingPlan).toEqual({
      plans: [],
      balance: { status: "unavailable", activeBucketCount: 0, activeWeekendBucketCount: 0, error: null },
      gate: {
        nextOpportunityAt: NOW + 111000,
        nextClaimCheckAt: NOW + 222000,
      },
    });
  });

  it("dedupes concurrent runs", async () => {
    let resolveStatus;
    let statusStarted;
    const started = new Promise((resolve) => { statusStarted = resolve; });
    fetchZcodeResetStatus.mockImplementation(() => {
      const pending = new Promise((resolve) => { resolveStatus = resolve; });
      statusStarted();
      return pending;
    });

    const p1 = runGlmZcodeMaintenance(db.connection);
    const p2 = runGlmZcodeMaintenance(db.connection);
    await started; // both calls are in flight before the first status fetch settles
    resolveStatus(emptyStatus());
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(fetchZcodeResetStatus).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
  });

  it("force bypasses enrichment cache", async () => {
    await runGlmZcodeMaintenance(db.connection);
    await runGlmZcodeMaintenance(db.connection);
    expect(fetchZcodeResetStatus).toHaveBeenCalledTimes(1); // second run served from cache

    await runGlmZcodeMaintenance(db.connection, null, { force: true });
    expect(fetchZcodeResetStatus).toHaveBeenCalledTimes(2);
  });

  it("persisted sessionExpired skips gates while status stays unauthorized", async () => {
    db.connection = makeConnection({ zcodeSessionExpired: true });
    fetchZcodeResetStatus.mockRejectedValue(new ZcodeApiError("401", { kind: "auth", status: 401 }));

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(requestZcodeResetOpportunity).not.toHaveBeenCalled();
    expect(fetchZcodeClaimPreview).not.toHaveBeenCalled();
    expect(fetchZcodePlanBalance).toHaveBeenCalledTimes(1); // display still fetched
    expect(result.zcode.sessionExpired).toBe(true);
  });

  it("successful status fetch clears persisted sessionExpired", async () => {
    db.connection = makeConnection({ zcodeSessionExpired: true });

    const result = await runGlmZcodeMaintenance(db.connection);

    expect(result.zcode.sessionExpired).toBe(false);
    expect(db.connection.providerSpecificData.zcodeSessionExpired).toBe(false);
    expect(requestZcodeResetOpportunity).toHaveBeenCalledTimes(1); // gates run again
  });

  it("does not write when nothing changed", async () => {
    db.connection = makeConnection({ zcodeNextOpportunityAt: NOW + 10000000, zcodeNextClaimCheckAt: NOW + 10000000 });
    await runGlmZcodeMaintenance(db.connection);
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });

  it("merges persisted fields onto a fresh connection read", async () => {
    // Simulate a concurrent writer adding a field between run start and persist.
    getProviderConnectionById.mockImplementation(async () => {
      const fresh = structuredClone(db.connection);
      fresh.providerSpecificData.concurrentField = "keep-me";
      return fresh;
    });

    await runGlmZcodeMaintenance(db.connection);

    const psd = updateProviderConnection.mock.calls.at(-1)[1].providerSpecificData;
    expect(psd.concurrentField).toBe("keep-me");
    expect(psd.zcodeNextOpportunityAt).toBe(NOW + 300000);
    expect(psd.zcodeJwtToken).toBe("jwt");
  });
});

// ---------------------------------------------------------------------------
// Route-level tests: glm-claim POST + usage GET maintenance hook.
// vi.mock calls are hoisted to the top of the file regardless of position.
// The maintenance mock keeps the REAL implementation as the vi.fn default so
// the unit tests above still exercise the genuine module; route tests override
// runGlmZcodeMaintenance per case. isGlmZcodeEligible stays real throughout.
// ---------------------------------------------------------------------------

vi.mock("open-sse/index.js", () => ({}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({
    connectionProxyEnabled: false,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    vercelRelayUrl: "",
  })),
}));

vi.mock("open-sse/services/usage.js", () => ({
  getUsageForProvider: vi.fn(),
}));

vi.mock("open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({ needsRefresh: () => false })),
}));

vi.mock("open-sse/services/tokenRefresh.js", () => ({
  isUnrecoverableRefreshError: vi.fn(() => false),
}));

vi.mock("@/shared/services/glmZcodeMaintenance.js", async () => {
  const actual = await vi.importActual("@/shared/services/glmZcodeMaintenance.js");
  return {
    ...actual,
    // Delegate at CALL time: this factory runs once per file, but the unit
    // tests above rely on vi.resetModules() re-evaluating the real module
    // (fresh globalThis enrichment cache per test). A factory-captured
    // delegate would pin the first module instance and leak its cache.
    runGlmZcodeMaintenance: vi.fn(async (...args) => {
      const fresh = await vi.importActual("@/shared/services/glmZcodeMaintenance.js");
      return fresh.runGlmZcodeMaintenance(...args);
    }),
  };
});

// Keep GET real (it carries the hook under test); stub only the exported
// refreshAndUpdateCredentials consumed by sibling routes (glm-claim). GET is
// wrapped with call-time importActual for the same fresh-module reason as
// above; its internal refresh call still runs for real, but getExecutor is
// mocked to needsRefresh:false so it never touches the network.
vi.mock("@/app/api/usage/[connectionId]/route.js", async () => {
  const actual = await vi.importActual("@/app/api/usage/[connectionId]/route.js");
  return {
    ...actual,
    GET: vi.fn(async (...args) => {
      const fresh = await vi.importActual("@/app/api/usage/[connectionId]/route.js");
      return fresh.GET(...args);
    }),
    refreshAndUpdateCredentials: vi.fn(async (connection) => ({ connection, refreshed: false })),
  };
});

describe("glm-claim route", () => {
  let db;
  let POST;
  let ZcodeApiError;
  let fetchZcodeClaimPreview;
  let claimZcodePlan;
  let getProviderConnectionById;
  let updateProviderConnection;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    ({ ZcodeApiError, fetchZcodeClaimPreview, claimZcodePlan } = await import("open-sse/services/usage/glmZcode.js"));
    ({ getProviderConnectionById, updateProviderConnection } = await import("@/lib/localDb"));
    ({ POST } = await import("@/app/api/usage/[connectionId]/glm-claim/route.js"));

    db = { connection: makeConnection() };
    getProviderConnectionById.mockImplementation(async (id) =>
      id === db.connection.id ? structuredClone(db.connection) : null,
    );
    updateProviderConnection.mockImplementation(async (id, data) => {
      db.connection = { ...db.connection, ...data };
      return db.connection;
    });

    fetchZcodeClaimPreview.mockResolvedValue({ serverTime: null, plans: [] });
    claimZcodePlan.mockResolvedValue({ success: true, code: 0, message: "", plan: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const post = (body = {}) =>
    POST(
      new Request("http://localhost/api/usage/c1/glm-claim", { method: "POST", body: JSON.stringify(body) }),
      { params: Promise.resolve({ connectionId: "c1" }) },
    );

  it("picks weekend plan when planId omitted", async () => {
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [
        { name: "Pro Upgrade", planId: "p1" },
        { name: "ZCode Weekend Build", planId: "w1" },
      ],
    });
    claimZcodePlan.mockResolvedValue({
      success: true,
      code: 0,
      message: "",
      plan: { planId: "w1", name: "ZCode Weekend Build", endsAt: 1763251200 },
    });

    const response = await post();

    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
    expect(fetchZcodeClaimPreview).toHaveBeenCalledTimes(1);
    expect(claimZcodePlan).toHaveBeenCalledTimes(1);
    expect(claimZcodePlan.mock.calls[0][0]).toMatchObject({ zcodeJwt: "jwt", planId: "w1" });

    const payload = updateProviderConnection.mock.calls.at(-1)[1];
    expect(payload.providerSpecificData.zcodeNextClaimCheckAt).toBeGreaterThanOrEqual(NOW + 21600000);
    const claimState = payload.providerSpecificData.zcodeClaimState;
    expect(claimState.available).toBe(false);
    expect(claimState.lastClaimedAt).toBe(new Date(NOW).toISOString());
    expect(claimState.lastError).toBeNull();
    expect(claimState.planName).toBe("ZCode Weekend Build");
    // Controller ruling: manual claim persists the claimed planId, like auto-claim.
    expect(claimState.planId).toBe("w1");
    expect(claimState.endsAt).toBe(1763251200);
    // Full merged providerSpecificData: existing fields survive the write.
    expect(payload.providerSpecificData.zcodeJwtToken).toBe("jwt");
    expect(payload.providerSpecificData.zaiBusinessToken).toBe("biz");
  });

  it("refuses when no weekend plan", async () => {
    fetchZcodeClaimPreview.mockResolvedValue({
      serverTime: null,
      plans: [{ name: "Pro Upgrade", planId: "p1" }],
    });

    const response = await post();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, message: "No weekend plan available to claim" });
    expect(claimZcodePlan).not.toHaveBeenCalled();
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });

  it("passes explicit planId through", async () => {
    const response = await post({ planId: "w1" });

    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
    expect(fetchZcodeClaimPreview).not.toHaveBeenCalled();
    expect(claimZcodePlan).toHaveBeenCalledTimes(1);
    expect(claimZcodePlan.mock.calls[0][0]).toMatchObject({ zcodeJwt: "jwt", planId: "w1" });
    const payload = updateProviderConnection.mock.calls.at(-1)[1];
    expect(payload.providerSpecificData.zcodeClaimState.planId).toBe("w1");
  });

  it("returns business failure as 200 with the server message", async () => {
    claimZcodePlan.mockResolvedValue({ success: false, code: 1003, message: "already claimed", plan: null });

    const response = await post({ planId: "w1" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: false, code: 1003, message: "already claimed", plan: null });
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });

  it("maps auth errors to 401", async () => {
    claimZcodePlan.mockRejectedValue(new ZcodeApiError("401", { kind: "auth", status: 401 }));

    const response = await post({ planId: "w1" });

    expect(response.status).toBe(401);
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });

  it("auth errors return the session-expired copy without raw error text", async () => {
    claimZcodePlan.mockRejectedValue(new ZcodeApiError("401 boom: token=secret-xyz", { kind: "auth", status: 401 }));

    const response = await post({ planId: "w1" });
    const text = await response.text();

    expect(response.status).toBe(401);
    expect(JSON.parse(text)).toEqual({ error: "ZCode session expired — re-login to enable claim and resets." });
    expect(text).not.toContain("secret-xyz");
  });

  it.each([
    ["ZCode transport", () => new ZcodeApiError("boom: token=secret-xyz", { kind: "transport" })],
    ["unexpected", () => new Error("boom: token=secret-xyz")],
  ])("%s errors return the generic claim failure without raw error text", async (_label, makeError) => {
    claimZcodePlan.mockRejectedValue(makeError());

    const response = await post({ planId: "w1" });
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Weekend plan claim failed. It will be retried automatically." });
    expect(text).not.toContain("secret-xyz");
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });

  it("preview errors return the generic claim failure without raw error text", async () => {
    fetchZcodeClaimPreview.mockRejectedValue(new ZcodeApiError("boom: token=secret-xyz", { kind: "throttled" }));

    const response = await post();
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(text).not.toContain("secret-xyz");
  });

  it("bounds business failure copy in the response", async () => {
    claimZcodePlan.mockResolvedValue({ success: false, code: 1003, message: `\u0000already claimed${"x".repeat(300)}`, plan: null });

    const response = await post({ planId: "w1" });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.success).toBe(false);
    expect(json.message).toHaveLength(200);
    expect(json.message.startsWith("already claimed")).toBe(true);
  });

  it("404 for unknown connection", async () => {
    getProviderConnectionById.mockResolvedValue(null);

    const response = await post();

    expect(response.status).toBe(404);
    expect(claimZcodePlan).not.toHaveBeenCalled();
  });

  it("400 for non-eligible connections", async () => {
    db.connection = makeConnection({}, { authType: "apikey" });

    const response = await post();

    expect(response.status).toBe(400);
    expect(fetchZcodeClaimPreview).not.toHaveBeenCalled();
    expect(claimZcodePlan).not.toHaveBeenCalled();
  });
});

describe("usage GET zcode hook", () => {
  let db;
  let GET;
  let getUsageForProvider;
  let runGlmZcodeMaintenance;
  let getProviderConnectionById;

  const BASE_USAGE = { plan: "Lite", quotas: { "Session (5h)": { used: 25, total: 100 } } };
  const ENRICHMENT = {
    quotas: {
      "Weekend · GLM-5.3-Flash": {
        used: 1000,
        total: 300000000,
        remaining: 299999000,
        remainingPercentage: (299999000 / 300000000) * 100,
        resetAt: "2026-11-16T00:00:00.000Z",
        unlimited: false,
      },
    },
    zcode: {
      resets: {
        fiveHour: { count: 1, soonestExpireAt: NOW },
        week: { count: 0, soonestExpireAt: null },
      },
      claim: {
        available: false,
        planId: null,
        planName: null,
        autoClaim: true,
        lastError: null,
        lastClaimedAt: null,
        endsAt: null,
      },
      sessionExpired: false,
    },
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    ({ getUsageForProvider } = await import("open-sse/services/usage.js"));
    ({ getProviderConnectionById } = await import("@/lib/localDb"));
    ({ runGlmZcodeMaintenance } = await import("@/shared/services/glmZcodeMaintenance.js"));
    ({ GET } = await import("@/app/api/usage/[connectionId]/route.js"));

    db = { connection: makeConnection() };
    getProviderConnectionById.mockImplementation(async (id) =>
      id === db.connection.id ? structuredClone(db.connection) : null,
    );
    getUsageForProvider.mockResolvedValue(structuredClone(BASE_USAGE));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const get = (url = "http://localhost/api/usage/c1") =>
    GET(new Request(url), { params: Promise.resolve({ connectionId: "c1" }) });

  it("merges enrichment without dropping monitor quotas", async () => {
    runGlmZcodeMaintenance.mockResolvedValue(ENRICHMENT);

    const response = await get();

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.plan).toBe("Lite");
    expect(Object.keys(json.quotas).sort()).toEqual(["Session (5h)", "Weekend · GLM-5.3-Flash"]);
    expect(json.quotas["Session (5h)"]).toEqual({ used: 25, total: 100 });
    expect(json.quotas["Weekend · GLM-5.3-Flash"]).toEqual(ENRICHMENT.quotas["Weekend · GLM-5.3-Flash"]);
    expect(json.zcode).toEqual(ENRICHMENT.zcode);
    expect(runGlmZcodeMaintenance).toHaveBeenCalledTimes(1);
    expect(runGlmZcodeMaintenance.mock.calls[0][1]).toMatchObject({ connectionProxyEnabled: false, strictProxy: false });
    expect(runGlmZcodeMaintenance.mock.calls[0][2]).toEqual({ force: false });
  });

  it("leaves apikey connections untouched", async () => {
    db.connection = makeConnection({}, { authType: "apikey" });

    const response = await get();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(BASE_USAGE);
    expect(runGlmZcodeMaintenance).not.toHaveBeenCalled();
  });

  it("still returns base usage when maintenance throws", async () => {
    runGlmZcodeMaintenance.mockRejectedValue(new Error("boom"));

    const response = await get();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(BASE_USAGE);
  });

  it("passes force flag through to maintenance", async () => {
    runGlmZcodeMaintenance.mockResolvedValue(null);

    const response = await get("http://localhost/api/usage/c1?force=1");

    expect(response.status).toBe(200);
    expect(runGlmZcodeMaintenance).toHaveBeenCalledTimes(1);
    expect(runGlmZcodeMaintenance.mock.calls[0][2]).toEqual({ force: true });
  });
});