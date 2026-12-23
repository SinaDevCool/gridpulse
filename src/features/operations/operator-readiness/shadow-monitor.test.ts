import { describe, expect, it } from "vitest";
import { operationsWorkspaceSchema } from "../workspace-contract";
import { inspectShadowMonitoring, type ShadowPlan } from "./shadow-monitor";

const facilityId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const asOf = "2026-10-06T09:05:00.000Z";
const timestamp = (minute: number) =>
  new Date(Date.parse("2026-10-06T08:00:00.000Z") + minute * 60_000).toISOString();
function fixture() {
  const workspace = operationsWorkspaceSchema.parse({
    schemaVersion: "gridpulse-operations-workspace-v1",
    generatedAt: asOf,
    automaticDispatchAuthorized: false,
    facility: {
      id: facilityId,
      name: "Synthetic fixture",
      timezone: "Europe/Berlin",
      contractedImportLimitMw: 5,
      limitEvidence: "simulated",
      limitValidUntil: null,
    },
    sources: [
      {
        id: sourceId,
        type: "facility_meter",
        name: "Test meter",
        health: "healthy",
        readOnly: true,
        lastReceivedAt: timestamp(61),
        latestEventAt: timestamp(45),
        consecutiveFailures: 0,
        lastErrorCode: null,
      },
    ],
    measurements: [3.0, 3.3, 3.4, 4.7].map((value, index) => ({
      metricKey: "facility_grid_import_mw",
      assetId: "facility",
      eventAt: timestamp(index * 15),
      receivedAt: timestamp((index + 1) * 15 + 1),
      intervalSeconds: 900,
      value,
      unit: "MW",
      valueKind: "observed",
      quality: "accepted",
      sourceId,
    })),
    batteryAssets: [],
    workloads: [],
    latestForecast: null,
    latestRecommendation: null,
    latestVerification: null,
    dataQuality: null,
    readiness: { mode: "shadow", blockers: [], freshestEvidenceAt: timestamp(45) },
  });
  const plan: ShadowPlan = {
    facilityId,
    resultFingerprint: "a".repeat(64),
    issuedAt: timestamp(-15),
    eventConvention: "interval_start",
    points: Array.from({ length: 5 }, (_, index) => ({
      timestamp: timestamp(index * 15),
      durationMinutes: 15,
      gridImportMw: 3,
      targetMw: 3.2,
      limitMw: 4.5,
    })),
  };
  return { workspace, plan };
}
describe("read-only shadow monitor", () => {
  it("compares only completed aligned 15-minute intervals and raises persistent/critical alerts", () => {
    const { workspace, plan } = fixture();
    const result = inspectShadowMonitoring(workspace, plan, facilityId, asOf);
    expect(result.automaticDispatchAuthorized).toBe(false);
    expect(result.metrics).toEqual({
      completedIntervals: 4,
      comparedIntervals: 4,
      maeMw: 0.6,
      signedDeviationMwh: 0.6,
      targetExceedances: 3,
      limitExceedances: 1,
    });
    expect(result.alerts.map((a) => a.key)).toEqual([
      "meter:deviation",
      "meter:limit",
      "meter:target",
    ]);
    expect(result.alerts.find((a) => a.key === "meter:limit")?.severity).toBe("critical");
    expect(result.handover.status).toBe("review_required");
    expect(
      inspectShadowMonitoring(workspace, plan, facilityId, asOf, undefined, {
        facilityId,
        alerts: result.alerts,
      }).newlyRaised,
    ).toHaveLength(0);
  });
  it("rejects foreign tenant scope before returning any result", () => {
    const { workspace, plan } = fixture();
    expect(() =>
      inspectShadowMonitoring(workspace, plan, "33333333-3333-4333-8333-333333333333", asOf),
    ).toThrow("Facility scope mismatch");
  });
  it("does not treat missing, duplicated, forecast, wrong-unit, future or pre-closure records as measured zero", () => {
    const { workspace, plan } = fixture();
    workspace.measurements.push({ ...workspace.measurements[0] }); // ambiguous
    workspace.measurements[1].valueKind = "forecast";
    workspace.measurements[2].unit = "kW";
    workspace.measurements[3].receivedAt = timestamp(70);
    const result = inspectShadowMonitoring(workspace, plan, facilityId, asOf);
    expect(result.metrics).toMatchObject({
      comparedIntervals: 0,
      maeMw: null,
      signedDeviationMwh: null,
    });
    expect(result.intervals.every((row) => row.actualImportMw === null)).toBe(true);
    expect(result.quality?.duplicateCount).toBe(1);
    expect(result.alerts.map((a) => a.key)).toContain("meter:evidence");
  });
  it("keeps historical accepted records distinct from current stale/error connector state", () => {
    const { workspace, plan } = fixture();
    workspace.sources[0].latestEventAt = timestamp(0);
    workspace.sources[0].consecutiveFailures = 3;
    workspace.sources[0].lastErrorCode = "network";
    const result = inspectShadowMonitoring(workspace, plan, facilityId, asOf);
    expect(result.sourceResults[0]).toMatchObject({ fresh: false, healthy: false, usable: false });
    expect(result.alerts.find((a) => a.key.startsWith("connector:"))?.severity).toBe("critical");
    expect(result.metrics.comparedIntervals).toBe(4);
  });
  it("supports explicitly end-labelled telemetry without leaking a future interval", () => {
    const { workspace, plan } = fixture();
    plan.eventConvention = "interval_end";
    workspace.measurements.forEach((row, index) => (row.eventAt = timestamp((index + 1) * 15)));
    expect(
      inspectShadowMonitoring(workspace, plan, facilityId, asOf).metrics.comparedIntervals,
    ).toBe(4);
  });
  it("rejects non-quarter-hour, overlapping and post-issued plans", () => {
    const { workspace, plan } = fixture();
    plan.points[1].timestamp = plan.points[0].timestamp;
    expect(() => inspectShadowMonitoring(workspace, plan, facilityId, asOf)).toThrow(
      "Invalid chronological",
    );
    const fresh = fixture();
    fresh.plan.issuedAt = timestamp(1);
    expect(() => inspectShadowMonitoring(fresh.workspace, fresh.plan, facilityId, asOf)).toThrow(
      "Invalid chronological",
    );
  });
  it("flags prior alerts awaiting manual review rather than silently clearing", () => {
    const { workspace, plan } = fixture();
    workspace.measurements.forEach((row) => (row.value = 3));
    const result = inspectShadowMonitoring(workspace, plan, facilityId, asOf, undefined, {
      facilityId,
      alerts: [{ key: "meter:limit", severity: "critical", reason: "prior", nextStep: "review" }],
    });
    expect(result.alerts).toHaveLength(0);
    expect(result.handover).toMatchObject({
      status: "review_required",
      priorKeysAwaitingReview: ["meter:limit"],
    });
  });
});

it("projects bounded checked evidence for Today and handover without claiming measured delivery", async () => {
  const { projectMonitorEvidence } = await import("./monitor-evidence");
  const { workspace, plan } = fixture();
  const report = inspectShadowMonitoring(workspace, plan, facilityId, asOf);
  const projection = projectMonitorEvidence(report);
  const ids = new Set(projection.refs.map((ref) => ref.id));
  expect(projection.claims.every((claim) => claim.referenceIds.every((id) => ids.has(id)))).toBe(
    true,
  );
  expect(projection.refs.find((ref) => ref.id === "monitor.mae")).toMatchObject({
    kind: "derived",
    value: 0.6,
  });
  expect(projection.refs.find((ref) => ref.id === "monitor.plan_fingerprint")).toMatchObject({
    kind: "simulated",
    value: plan.resultFingerprint,
  });
  workspace.measurements = [];
  const missing = projectMonitorEvidence(
    inspectShadowMonitoring(workspace, plan, facilityId, asOf),
  );
  expect(missing.refs.find((ref) => ref.id === "monitor.target_exceedances")).toMatchObject({
    kind: "missing",
    value: null,
  });
});
it("fails closed for scenario workspace and mismatched prior alert scope", () => {
  const { workspace, plan } = fixture();
  workspace.readiness.mode = "scenario";
  expect(() => inspectShadowMonitoring(workspace, plan, facilityId, asOf)).toThrow("Scenario-only");
  workspace.readiness.mode = "shadow";
  expect(() =>
    inspectShadowMonitoring(workspace, plan, facilityId, asOf, undefined, {
      facilityId: "other",
      alerts: [],
    }),
  ).toThrow("Facility scope mismatch");
});
