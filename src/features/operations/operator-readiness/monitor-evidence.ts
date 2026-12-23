import type { inspectShadowMonitoring } from "./shadow-monitor";

type MonitorResult = ReturnType<typeof inspectShadowMonitoring>;
/** Structural subset of AgentReference/claims for an already authorized workspace read.
 * Only bounded aggregate facts, never raw samples or untrusted source labels.
 * Caller must preserve canonical authorization and enforce response schema limits. */
export function projectMonitorEvidence(report: MonitorResult) {
  const ref = (id: string, label: string, value: number | string | null, unit?: string) => ({
    id,
    label,
    kind: value === null ? ("missing" as const) : ("derived" as const),
    source: "Authorized OperationsWorkspace and accepted model shadow comparison",
    observedAt: report.assessedAt,
    value,
    ...(unit ? { unit } : {}),
  });
  const { metrics, sourceResults, alerts, handover } = report;
  const refs = [
    ref(
      "monitor.connector_health",
      "Unusable connector count",
      sourceResults.filter((source) => !source.usable).length,
      "count",
    ),
    ref(
      "monitor.meter_evidence",
      "Completed compared interval count",
      metrics.comparedIntervals,
      "count",
    ),
    ref("monitor.completed", "Completed interval count", metrics.completedIntervals, "count"),
    ref(
      "monitor.target_exceedances",
      "Measured sampled target exceedances",
      metrics.comparedIntervals ? metrics.targetExceedances : null,
      "count",
    ),
    ref(
      "monitor.limit_exceedances",
      "Measured sampled model-limit exceedances",
      metrics.comparedIntervals ? metrics.limitExceedances : null,
      "count",
    ),
    ref("monitor.mae", "Observed plan-import MAE", metrics.maeMw, "MW"),
    ref(
      "monitor.deviation_energy",
      "Observed signed import deviation",
      metrics.signedDeviationMwh,
      "MWh",
    ),
    ref("monitor.alerts", "Current review alerts", alerts.length, "count"),
    ref(
      "monitor.prior_alerts",
      "Earlier alerts awaiting review",
      handover.priorKeysAwaitingReview.length,
      "count",
    ),
    {
      id: "monitor.plan_fingerprint",
      label: "Compared model result identity",
      kind: "simulated" as const,
      source: "Accepted canonical model result",
      value: report.resultFingerprint,
    },
  ];
  const claims = [
    {
      id: "monitor.coverage",
      text: `Compared ${metrics.comparedIntervals} of ${metrics.completedIntervals} completed quarter-hour intervals; missing evidence is excluded, never interpreted as zero.`,
      referenceIds: ["monitor.meter_evidence", "monitor.completed"],
    },
    {
      id: "monitor.health",
      text: `${sourceResults.filter((source) => !source.usable).length} of ${sourceResults.length} connectors fail freshness or health checks. Historical accepted records are separate from current connector health.`,
      referenceIds: ["monitor.connector_health"],
    },
    {
      id: "monitor.import",
      text: metrics.comparedIntervals
        ? `Observed subset: ${metrics.targetExceedances} operating-target exceedances, ${metrics.limitExceedances} submitted-model-limit exceedances. These do not independently establish a contract violation.`
        : "No eligible observed interval comparison; measured target or limit exceedance counts are unavailable.",
      referenceIds: ["monitor.target_exceedances", "monitor.limit_exceedances"],
    },
    {
      id: "monitor.deviation",
      text:
        metrics.maeMw === null
          ? "Measured plan deviation is unavailable."
          : `Observed subset mean absolute import deviation: ${metrics.maeMw} MW; signed energy deviation: ${metrics.signedDeviationMwh} MWh. Neither is verified savings or delivery.`,
      referenceIds: ["monitor.mae", "monitor.deviation_energy"],
    },
    {
      id: "monitor.handover",
      text: `${alerts.length} current alerts; ${handover.priorKeysAwaitingReview.length} earlier alert keys need manual review. Read-only; no equipment commands or automatic alert resolution.`,
      referenceIds: ["monitor.alerts", "monitor.prior_alerts"],
    },
  ];
  return {
    refs,
    claims,
    status:
      report.quality?.status === "ready" && sourceResults.every((s) => s.usable)
        ? ("ok" as const)
        : ("missing" as const),
  };
}
