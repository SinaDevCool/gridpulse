import type { CanonicalPresentation } from "../canonical-presentation";
import { assessOperationsQuality } from "../operations-assurance";
import { operationsWorkspaceSchema } from "../workspace-contract";

const QUARTER = 15 * 60_000;
const finiteNonnegative = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;
const epoch = (s: string | null | undefined) => (s == null ? NaN : Date.parse(s));
const rounded = (x: number) => Number(x.toFixed(6));

export type ShadowPlan = {
  facilityId: string;
  resultFingerprint: string;
  issuedAt: string;
  eventConvention: "interval_start" | "interval_end";
  points: {
    timestamp: string;
    durationMinutes: number;
    gridImportMw: number;
    targetMw: number;
    limitMw: number;
  }[];
};

/** Call only after canonical acceptance and authorization against the requested workspace. */
export function bindCanonicalShadowPlan(
  facilityId: string,
  accepted: CanonicalPresentation,
  issuedAt: string,
  eventConvention: ShadowPlan["eventConvention"],
): ShadowPlan {
  if (accepted.request.facility.facility_id !== facilityId)
    throw new Error("Facility scope mismatch.");
  return {
    facilityId,
    resultFingerprint: accepted.projected.identity.resultFingerprint,
    issuedAt,
    eventConvention,
    points: accepted.points.map((point) => ({
      timestamp: point.timestamp,
      durationMinutes: point.durationMinutes ?? 0,
      gridImportMw: point.gridImportMw,
      targetMw: point.targetMw,
      limitMw: point.limitMw,
    })),
  };
}

export type MonitorAlert = {
  key: string;
  severity: "warning" | "critical";
  reason: string;
  nextStep: string;
};
type Policy = {
  freshnessMinutes: number;
  minimumConsecutiveDeviation: number;
  deviationMw: number;
};
const defaultPolicy: Policy = {
  freshnessMinutes: 30,
  minimumConsecutiveDeviation: 2,
  deviationMw: 0.1,
};

/** No connector calls or writes. Treat unauthorized scope as a redacted error, not empty evidence. */
export function inspectShadowMonitoring(
  rawWorkspace: unknown,
  plan: ShadowPlan,
  authorizedFacilityId: string,
  assessedAt: string,
  policy: Policy = defaultPolicy,
  prior: { facilityId: string; alerts: MonitorAlert[] } | null = null,
) {
  const workspace = operationsWorkspaceSchema.parse(rawWorkspace);
  if (new Set(workspace.sources.map((source) => source.id)).size !== workspace.sources.length)
    throw new Error("Ambiguous connector identities.");
  const cutoff = epoch(assessedAt);
  const issued = epoch(plan.issuedAt);
  if (
    workspace.facility.id !== authorizedFacilityId ||
    plan.facilityId !== authorizedFacilityId ||
    (prior && prior.facilityId !== authorizedFacilityId)
  )
    throw new Error("Facility scope mismatch.");
  if (workspace.readiness.mode === "scenario")
    throw new Error("Scenario-only workspace cannot establish measured monitoring evidence.");
  const previouslyOpen = prior?.alerts ?? [];
  if (
    !Number.isFinite(cutoff) ||
    !Number.isFinite(issued) ||
    !/^[a-f0-9]{64}$/.test(plan.resultFingerprint) ||
    !Number.isFinite(policy.freshnessMinutes) ||
    policy.freshnessMinutes <= 0 ||
    !Number.isInteger(policy.minimumConsecutiveDeviation) ||
    policy.minimumConsecutiveDeviation < 1 ||
    !finiteNonnegative(policy.deviationMw) ||
    policy.deviationMw === 0
  )
    throw new Error("Invalid shadow monitoring policy or provenance.");
  if (
    !["interval_start", "interval_end"].includes(plan.eventConvention) ||
    !plan.points.length ||
    plan.points.some((point, index) => {
      const start = epoch(point.timestamp);
      return (
        !Number.isFinite(start) ||
        start % QUARTER !== 0 ||
        issued > start ||
        point.durationMinutes !== 15 ||
        ![point.gridImportMw, point.targetMw, point.limitMw].every(finiteNonnegative) ||
        point.targetMw > point.limitMw ||
        (index > 0 && start !== epoch(plan.points[index - 1].timestamp) + QUARTER)
      );
    })
  )
    throw new Error("Invalid chronological quarter-hour plan.");
  if (issued > cutoff || epoch(workspace.generatedAt) > cutoff)
    throw new Error("Evidence after the assessment cutoff is unavailable.");

  const alertMap = new Map<string, MonitorAlert>();
  const add = (alert: MonitorAlert) => alertMap.set(alert.key, alert);
  const sourceResults = workspace.sources.map((source) => {
    const event = epoch(source.latestEventAt);
    const received = epoch(source.lastReceivedAt);
    const fresh =
      Number.isFinite(event) &&
      Number.isFinite(received) &&
      event <= received &&
      received <= cutoff &&
      cutoff - event <= policy.freshnessMinutes * 60_000;
    const healthy =
      source.health === "healthy" &&
      source.readOnly &&
      source.consecutiveFailures === 0 &&
      source.lastErrorCode === null;
    if (!fresh || !healthy)
      add({
        key: `connector:${source.id}`,
        severity: !source.readOnly || source.consecutiveFailures >= 3 ? "critical" : "warning",
        reason: !source.readOnly
          ? "Source does not attest read-only operation."
          : !fresh
            ? "Connector event/receipt missing, stale or invalid."
            : "Connector reports a fault.",
        nextStep:
          "Review connector scope, event and receipt watermarks, and source health; do not infer missing data.",
      });
    return { sourceId: source.id, fresh, healthy, usable: fresh && healthy };
  });
  const eligibleSourceIds = new Set(
    workspace.sources.filter((source) => source.readOnly).map((source) => source.id),
  );
  const usable = workspace.measurements.filter(
    (row) =>
      row.metricKey === "facility_grid_import_mw" &&
      row.assetId === "facility" &&
      row.valueKind === "observed" &&
      row.quality === "accepted" &&
      row.unit === "MW" &&
      row.intervalSeconds === 900 &&
      finiteNonnegative(row.value) &&
      eligibleSourceIds.has(row.sourceId) &&
      Number.isFinite(epoch(row.eventAt)) &&
      Number.isFinite(epoch(row.receivedAt)) &&
      epoch(row.receivedAt) >= epoch(row.eventAt) &&
      epoch(row.receivedAt) <= cutoff,
  );
  const byTime = new Map<number, typeof usable>();
  for (const row of usable) {
    const start = epoch(row.eventAt) - (plan.eventConvention === "interval_end" ? QUARTER : 0);
    if (epoch(row.receivedAt) < start + QUARTER) continue; // receipt cannot precede interval closure
    byTime.set(start, [...(byTime.get(start) ?? []), row]);
  }
  let duplicates = 0,
    deviationRun = 0,
    largestRun = 0;
  let latestEvidence: string | null = null;
  const completed = plan.points.filter((point) => epoch(point.timestamp) + QUARTER <= cutoff);
  const intervals = completed.map((point) => {
    const candidates = byTime.get(epoch(point.timestamp)) ?? [];
    if (candidates.length > 1) duplicates++;
    const actual = candidates.length === 1 ? candidates[0] : null;
    const measured = actual?.value ?? null;
    const delta = measured === null ? null : rounded(measured - point.gridImportMw);
    const deviated = delta !== null && Math.abs(delta) >= policy.deviationMw;
    deviationRun = deviated ? deviationRun + 1 : 0;
    largestRun = Math.max(largestRun, deviationRun);
    const limitExceeded = measured !== null && measured > point.limitMw;
    const targetExceeded = measured !== null && measured > point.targetMw;
    if (actual) latestEvidence = new Date(epoch(point.timestamp) + QUARTER).toISOString();
    if (limitExceeded)
      add({
        key: "meter:limit",
        severity: "critical",
        reason: "Accepted measured interval exceeds the submitted plan limit.",
        nextStep:
          "Escalate to facility operations, check effective agreement and meter quality; no control command.",
      });
    if (targetExceeded)
      add({
        key: "meter:target",
        severity: "warning",
        reason: "Accepted measured interval exceeds the modelled operating target.",
        nextStep: "Review forecast residuals and resource availability before revising a plan.",
      });
    return {
      timestamp: point.timestamp,
      plannedImportMw: point.gridImportMw,
      actualImportMw: measured,
      evidence: actual
        ? {
            kind: "measured" as const,
            sourceId: actual.sourceId,
            eventAt: actual.eventAt,
            receivedAt: actual.receivedAt,
          }
        : null,
      deviationMw: delta,
      targetExceeded,
      limitExceeded,
    };
  });
  const compared = intervals.filter((row) => row.actualImportMw !== null);
  const quality = completed.length
    ? assessOperationsQuality({
        expectedIntervals: completed.length,
        receivedIntervals: compared.length,
        duplicateCount: duplicates,
        newestEvidenceAt: latestEvidence,
        assessedAt,
        freshnessThresholdMinutes: policy.freshnessMinutes,
      })
    : null;
  if (!quality || quality.blockers.length)
    add({
      key: "meter:evidence",
      severity: "warning",
      reason: !quality ? "No completed plan intervals yet." : quality.blockers.join(" "),
      nextStep: "Reconcile missing, ambiguous or stale interval evidence; never substitute zero.",
    });
  if (largestRun >= policy.minimumConsecutiveDeviation)
    add({
      key: "meter:deviation",
      severity: "warning",
      reason: "Persistent measured plan deviation exceeds the configured threshold.",
      nextStep:
        "Investigate forecast, equipment and workload evidence, then review the next recommendation.",
    });
  const alerts = [...alertMap.values()].sort((a, b) => a.key.localeCompare(b.key));
  // Absence from a delayed/incomplete evidence window is not a recovery. Caller explicitly closes after review.
  const newlyRaised = alerts.filter(
    (alert) =>
      !previouslyOpen.some((prior) => prior.key === alert.key && prior.severity === alert.severity),
  );
  return {
    mode: "shadow" as const,
    automaticDispatchAuthorized: false as const,
    facilityId: authorizedFacilityId,
    resultFingerprint: plan.resultFingerprint,
    assessedAt,
    sourceResults,
    intervals,
    quality,
    alerts,
    newlyRaised,
    metrics: {
      completedIntervals: completed.length,
      comparedIntervals: compared.length,
      maeMw: compared.length
        ? rounded(
            compared.reduce((sum, row) => sum + Math.abs(row.deviationMw!), 0) / compared.length,
          )
        : null,
      signedDeviationMwh: compared.length
        ? rounded(compared.reduce((sum, row) => sum + row.deviationMw!, 0) * 0.25)
        : null,
      targetExceedances: compared.filter((row) => row.targetExceeded).length,
      limitExceedances: compared.filter((row) => row.limitExceeded).length,
    },
    handover: {
      status:
        alerts.length || previouslyOpen.length
          ? ("review_required" as const)
          : ("observed_no_alert" as const),
      unresolvedKeys: alerts.map((alert) => alert.key),
      priorKeysAwaitingReview: previouslyOpen
        .filter((prior) => !alertMap.has(prior.key))
        .map((prior) => prior.key),
      boundary:
        "Read-only comparison of submitted model import with accepted measured meter records; no verified delivery, savings, or equipment control.",
    },
  };
}
