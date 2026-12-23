/** Reviewed private calculations only. No planner/model text can submit a job.
 * The existing authenticated API owns persistence, authorization and computation.
 */
import { z } from "zod";
import {
  facilityPlanRequestSchema, facilityUncertaintyRequestSchema,
} from "../../analytics/contracts";
import {
  experimentRequestSchema, experimentResultSchema, experimentFields,
  accountingRequestSchema, accountingResultSchema,
} from "../../analytics/experiment-contracts";
import {
  chronologicalShadowRequestSchema, chronologicalShadowResultSchema,
  uncertaintyAnalysisResultSchema,
} from "../../analytics/investigation-contracts";
import { analyticsJobSchema, jobAcceptedSchema, type AnalyticsJob, type JobAccepted } from "../../analytics/job-contracts";
import { operationsFingerprint, stableOperationsJson } from "../../../lib/operations-request";
import { acceptCanonicalJobResult } from "../canonical-job-result";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const calculationContextSchema = z.object({
  ownerId: z.string().uuid(), baselineJobId: z.string().uuid(),
  baselineFingerprint: hash, facilityId: z.string().min(1).max(200),
}).strict();
export type CalculationContext = z.infer<typeof calculationContextSchema>;
export const agentCalculationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("experiment"), request: experimentRequestSchema }).strict(),
  z.object({ kind: z.literal("accounting"), request: accountingRequestSchema }).strict(),
  z.object({ kind: z.literal("uncertainty"), request: facilityUncertaintyRequestSchema }).strict(),
  z.object({ kind: z.literal("chronological_shadow"), request: chronologicalShadowRequestSchema }).strict(),
]);
export type AgentCalculation = z.infer<typeof agentCalculationSchema>;
export type CalculationKind = AgentCalculation["kind"];
export type CalculationCapabilities = Readonly<{
  privateAccess: boolean;
  experiment?: boolean; accounting?: boolean; uncertainty?: boolean; chronological_shadow?: boolean;
  supportedJobTypes?: readonly string[];
  supportedRequestSchemas?: readonly string[];
}>;
export const reviewedAgentCalculationSchema = z.object({
  context: calculationContextSchema, action: agentCalculationSchema,
  digest: hash, automatic_live_dispatch_authorized: z.literal(false),
}).strict();
export type ReviewedAgentCalculation = z.infer<typeof reviewedAgentCalculationSchema>;

export interface CalculationApi {
  load(id: string): Promise<unknown>;
  list(): Promise<unknown[]>;
  submit(value: AgentCalculation): Promise<JobAccepted>;
  cancel(id: string): Promise<unknown>;
}
export type CalculationState = Readonly<{
  digest: string;
  attempted: boolean;
  jobId: string | null;
}>;
/** Caller stores this record in owner-scoped trusted state before making the request.
 * CAS prevents a repeated/double-click invocation. A lost response remains attempted.
 */
export interface CalculationJournal {
  get(digest: string): CalculationState | undefined;
  compareAndSet(previous: CalculationState | undefined, next: CalculationState): boolean;
}
export function memoryCalculationJournal(): CalculationJournal {
  const values = new Map<string, CalculationState>();
  return {
    get: digest => values.get(digest),
    compareAndSet(previous, next) {
      if (values.get(next.digest) !== previous) return false;
      values.set(next.digest, Object.freeze({ ...next }));
      return true;
    },
  };
}

function requireCapability(action: AgentCalculation, flags: CalculationCapabilities) {
  const kind = action.kind;
  if (flags.privateAccess !== true || flags[kind] !== true || !flags.supportedJobTypes?.includes(jobType(kind)) || !flags.supportedRequestSchemas?.includes(action.request.schema_version))
    throw new Error("This calculation is unavailable: qualified private analysis access is required.");
}
const equal = (a: unknown, b: unknown) => stableOperationsJson(a) === stableOperationsJson(b);
const jobType = (kind: CalculationKind) => kind === "uncertainty" ? "facility_uncertainty" :
  kind === "chronological_shadow" ? "rolling_facility_plan" : "facility_historical_replay";

// The server transport materializes these optional defaults. Preserve exact
// nested content, but remove only known legacy nullable/default wrapper values.
function normalPlan(raw: unknown) {
  const value = z.record(z.string(), z.unknown()).parse(raw);
  const optional = ["onsite_generation_mw", "fleet_gpu_capacity", "fatigue_limits", "planning_context"] as const;
  const normalized: Record<string, unknown> = { ...value, batteries: value.batteries ?? [], idle_gpu_power_watts: value.idle_gpu_power_watts ?? 0 };
  for (const key of optional) if (normalized[key] === null) delete normalized[key];
  return facilityPlanRequestSchema.parse(normalized);
}
function verifyBaseline(raw: unknown, context: CalculationContext) {
  const job = analyticsJobSchema.parse(raw);
  if (job.id !== context.baselineJobId || job.owner_id !== context.ownerId ||
      job.job_type !== "facility_plan" || job.status !== "succeeded" || job.cancellation_requested ||
      !job.result_payload || job.result_payload.result_fingerprint !== context.baselineFingerprint)
    throw new Error("Select the exact completed, owned baseline.");
  const plan = normalPlan(job.input_payload);
  if (plan.facility.facility_id !== context.facilityId) throw new Error("Facility mismatch.");
  acceptCanonicalJobResult({ ...job, input_payload: plan }, plan);
  if (plan.intervals.length > 100) throw new Error("Agent calculation exceeds the reviewed 100-interval budget.");
  return { job, plan };
}

function validateAction(action: AgentCalculation, context: CalculationContext, baseline: ReturnType<typeof verifyBaseline>) {
  const { plan } = baseline;
  if (action.kind === "experiment" || action.kind === "accounting") {
    const req = action.request;
    if (req.baseline_job_id !== context.baselineJobId || req.baseline_result_fingerprint !== context.baselineFingerprint)
      throw new Error("Action baseline identity mismatch.");
    if (action.kind === "accounting") {
      if (action.request.prices_eur_per_mwh.length !== plan.intervals.length) throw new Error("Review one price per interval.");
      return;
    }
    const ids = new Set<string>();
    for (const item of action.request.cases) {
      if (ids.has(item.case_id)) throw new Error("Duplicate comparison case.");
      ids.add(item.case_id);
      const fields = new Set<string>();
      for (const change of item.changes) {
        const rule = experimentFields[change.field];
        const allowed = rule.asset === "battery" ? (plan.batteries ?? []).map(b => b.resource_id) :
          rule.asset === "workload" ? plan.workloads.map(w => w.workload_id) : [];
        const key = change.field + ":" + (change.asset_id ?? "");
        if (fields.has(key) || change.value < rule.min || change.value > rule.max ||
          (rule.asset === "none" ? change.asset_id !== undefined : !allowed.includes(change.asset_id)) ||
          (change.field === "battery_unavailable_interval" && (!Number.isInteger(change.value) || change.value >= plan.intervals.length)) ||
          (change.field === "workload_availability_delay_minutes" && !Number.isInteger(change.value)))
          throw new Error("Unqualified comparison change or asset.");
        fields.add(key);
      }
    }
    return;
  }
  const nested = normalPlan(action.request.facility_plan);
  const originalBudget = Number(plan.policy.solver_time_limit_seconds);
  const allowedBudget = Number.isFinite(originalBudget) && originalBudget > 0 ? Math.min(originalBudget, 30) : 30;
  if (Number(nested.policy.solver_time_limit_seconds) > allowedBudget ||
      !(Number(nested.policy.solver_time_limit_seconds) > 0) ||
      !equal({ ...nested, policy: { ...nested.policy, solver_time_limit_seconds: allowedBudget } },
        { ...plan, policy: { ...plan.policy, solver_time_limit_seconds: allowedBudget } }))
    throw new Error("Analysis must preserve exact baseline inputs, with only a bounded time budget.");
  if (plan.intervals.length > 96) throw new Error("Analysis is limited to 96 intervals.");
  if (action.kind === "uncertainty") {
    if (action.request.scenario_count > 4) throw new Error("Agent analysis is limited to four scenarios.");
  } else {
    let previous = -Infinity;
    const starts = plan.intervals.map(i => Date.parse(String(i.start)));
    for (const window of action.request.windows) {
      const cutoff = Date.parse(window.cutoff), available = Date.parse(window.available_at);
      if (!starts.includes(cutoff) || cutoff <= previous || available > cutoff)
        throw new Error("Chronological windows must align to the plan and use only available evidence.");
      previous = cutoff;
    }
  }
}

export async function prepareAgentCalculation(
  rawAction: unknown, rawContext: CalculationContext, flags: CalculationCapabilities, api: CalculationApi,
): Promise<ReviewedAgentCalculation> {
  const context = calculationContextSchema.parse(rawContext);
  const action = agentCalculationSchema.parse(rawAction);
  requireCapability(action, flags);
  const baseline = verifyBaseline(await api.load(context.baselineJobId), context);
  validateAction(action, context, baseline);
  return reviewedAgentCalculationSchema.parse({
    context, action, digest: await operationsFingerprint({ context, action }),
    automatic_live_dispatch_authorized: false,
  });
}
async function revalidate(review: ReviewedAgentCalculation, flags: CalculationCapabilities, api: CalculationApi) {
  const parsed = reviewedAgentCalculationSchema.parse(review);
  const fresh = await prepareAgentCalculation(parsed.action, parsed.context, flags, api);
  if (fresh.digest !== parsed.digest) throw new Error("The reviewed calculation changed.");
  return { review: fresh, baseline: verifyBaseline(await api.load(fresh.context.baselineJobId), fresh.context) };
}

function normalizedTariff(raw: unknown) {
  const value = z.record(z.string(), z.unknown()).parse(raw);
  return { ...value, reviewed_at: new Date(String(value.reviewed_at)).toISOString() };
}
function exactJob(raw: unknown, review: ReviewedAgentCalculation, baseline: ReturnType<typeof verifyBaseline>) {
  const parsed = analyticsJobSchema.safeParse(raw);
  if (!parsed.success) return null;
  const job = parsed.data, action = review.action, payload = job.input_payload;
  if (job.owner_id !== review.context.ownerId || job.job_type !== jobType(action.kind) ||
      payload.schema_version !== action.request.schema_version || !job.input_fingerprint) return null;
  try {
    if (!equal(normalPlan(payload.facility_plan), action.kind === "experiment" || action.kind === "accounting" ?
      baseline.plan : normalPlan(action.request.facility_plan))) return null;
    if (action.kind === "experiment" || action.kind === "accounting") {
      if (!equal(payload.baseline, baseline.job.result_payload)) return null;
      if (action.kind === "experiment" ? !equal(payload.cases, action.request.cases) :
          !equal(payload.prices_eur_per_mwh, action.request.prices_eur_per_mwh) ||
          (action.request.tariff ? !equal(normalizedTariff(payload.tariff), normalizedTariff(action.request.tariff)) : payload.tariff !== undefined))
        return null;
    } else {
      const { facility_plan: _actualPlan, ...rest } = payload;
      const { facility_plan: _expectedPlan, ...req } = action.request;
      if (!equal(rest, req)) return null;
    }
    return job;
  } catch { return null; }
}

function acceptAgentCalculationResult(job: AnalyticsJob, review: ReviewedAgentCalculation) {
  if (job.status !== "succeeded" || job.cancellation_requested || !job.result_payload)
    throw new Error("Calculation does not have a completed accepted result.");
  if (job.result_payload.input_fingerprint !== job.input_fingerprint) throw new Error("Result input fingerprint mismatch.");
  const a = review.action;
  if (a.kind === "experiment") {
    const r = experimentResultSchema.parse(job.result_payload);
    if (r.baseline_result_fingerprint !== review.context.baselineFingerprint || r.cases.length !== a.request.cases.length ||
      r.cases.some((item, i) => item.case_id !== a.request.cases[i].case_id || item.mode !== a.request.cases[i].mode))
      throw new Error("Comparison result identity mismatch.");
    return r;
  } else if (a.kind === "accounting") {
    const r = accountingResultSchema.parse(job.result_payload);
    if (r.baseline_result_fingerprint !== review.context.baselineFingerprint ||
        r.schema_version.slice(-2) !== a.request.schema_version.slice(-2) ||
        (a.request.tariff && (r.schema_version !== "gridpulse-facility-accounting-result-v2" ||
          !equal(normalizedTariff(r.tariff), normalizedTariff(a.request.tariff)))))
      throw new Error("Accounting result identity mismatch.");
    return r;
  } else if (a.kind === "uncertainty") {
    const r = uncertaintyAnalysisResultSchema.parse(job.result_payload);
    if (r.result.evaluation_method !== a.request.evaluation_method ||
        r.result.outcomes.length !== a.request.scenario_count)
      throw new Error("Uncertainty result identity mismatch.");
    return r;
  }
  const r = chronologicalShadowResultSchema.parse(job.result_payload);
  // A stopped-on-failure prefix is allowed, but never a different chronology.
  if (r.revisions.length > a.request.windows.length || r.revisions.some((v, i) =>
      Date.parse(v.cutoff) !== Date.parse(a.request.windows[i].cutoff) ||
      Date.parse(v.available_at) !== Date.parse(a.request.windows[i].available_at)) ||
      (r.revisions.length < a.request.windows.length && r.revisions.every(v => v.accepted)))
    throw new Error("Chronological result identity mismatch.");
  return r;
}

function remember(journal: CalculationJournal, state: CalculationState | undefined, next: CalculationState) {
  if (!journal.compareAndSet(state, next)) throw new Error("Calculation already in progress; recover the existing job.");
}
export async function submitReviewedAgentCalculation(
  review: ReviewedAgentCalculation, approvedDigest: string | null, flags: CalculationCapabilities,
  api: CalculationApi, journal: CalculationJournal,
): Promise<string> {
  if (!approvedDigest || approvedDigest !== review.digest) throw new Error("Explicit review of this exact calculation is required.");
  const { review: fresh, baseline } = await revalidate(review, flags, api);
  if (journal.get(fresh.digest)?.attempted) throw new Error("Already attempted; recover rather than resubmit.");
  const match = (await api.list()).map(j => exactJob(j, fresh, baseline)).filter((j): j is AnalyticsJob => j !== null);
  if (match.length > 1) throw new Error("Multiple matching jobs; no new job was submitted.");
  remember(journal, undefined, { digest: fresh.digest, attempted: true, jobId: match[0]?.id ?? null });
  if (match.length === 1) return match[0].id;
  // Record before POST. Never retry a lost response. Server additionally deduplicates exact owner/job-type/payload.
  const accepted = jobAcceptedSchema.parse(await api.submit(fresh.action));
  const pending = journal.get(fresh.digest);
  remember(journal, pending, { digest: fresh.digest, attempted: true, jobId: accepted.job_id });
  return accepted.job_id;
}
export async function recoverReviewedAgentCalculation(
  review: ReviewedAgentCalculation, flags: CalculationCapabilities, api: CalculationApi, journal: CalculationJournal,
): Promise<{ job: AnalyticsJob; result: ReturnType<typeof acceptAgentCalculationResult> | null }> {
  const { review: fresh, baseline } = await revalidate(review, flags, api);
  const state = journal.get(fresh.digest);
  const candidates = state?.jobId ? [await api.load(state.jobId)] : await api.list();
  const match = candidates.map(j => exactJob(j, fresh, baseline)).filter((j): j is AnalyticsJob => j !== null);
  if (match.length !== 1 || (state?.jobId && match[0].id !== state.jobId)) throw new Error("No unique matching owned job; no new job was submitted.");
  if (!state?.jobId) remember(journal, state, { digest: fresh.digest, attempted: true, jobId: match[0].id });
  const job = match[0];
  return { job, result: job.status === "succeeded" && !job.cancellation_requested ? acceptAgentCalculationResult(job, fresh) : null };
}
export async function cancelReviewedAgentCalculation(
  review: ReviewedAgentCalculation, confirmedJobId: string, flags: CalculationCapabilities, api: CalculationApi, journal: CalculationJournal,
) {
  const { review: fresh, baseline } = await revalidate(review, flags, api);
  const state = journal.get(fresh.digest);
  if (!state?.jobId || state.jobId !== confirmedJobId) throw new Error("Confirm the exact known job before cancel.");
  const job = exactJob(await api.load(confirmedJobId), fresh, baseline);
  if (!job || job.id !== confirmedJobId) throw new Error("Job identity mismatch.");
  if (job.status !== "queued" && job.status !== "running" || job.cancellation_requested) return job;
  const cancelled = exactJob(await api.cancel(job.id), fresh, baseline);
  if (cancelled?.id !== job.id) throw new Error("Cancellation identity mismatch.");
  return cancelled;
}

/** Existing job API adapter. Capability inventory must come from an independently
 * qualified private runtime and never from the provider or generic health schemas.
 */
export function existingAgentCalculationApi(): CalculationApi {
  async function privateApi() {
    const { publicMilpEnabled } = await import("../../../lib/public-milp-session");
    if (publicMilpEnabled()) throw new Error("The free/public facility-plan runtime cannot execute reviewed private calculations.");
    return import("../../../lib/analytics-api");
  }
  return {
    load: async id => (await privateApi()).loadAnalyticsJob(id),
    list: async () => (await privateApi()).listAnalyticsJobs(),
    cancel: async id => (await privateApi()).cancelAnalyticsJob(id),
    async submit(value) {
      const api = await privateApi();
      switch (value.kind) {
        case "experiment": return api.startFacilityExperiment(value.request);
        case "accounting": return api.startFacilityAccounting(value.request);
        case "uncertainty": return api.startFacilityUncertainty(value.request);
        case "chronological_shadow": return api.startChronologicalShadow(value.request);
      }
    },
  };
}
