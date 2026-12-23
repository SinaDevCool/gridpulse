import { describe, expect, it, vi } from "vitest";
import { canonicalMilpJob } from "../../../../tests/fixtures/canonical-milp-job";
import { buildSyntheticMilpRequest } from "../synthetic-milp-request";
import { defaultOperationsScenario } from "../scenario-engine";
import {
  type AgentCalculation, type CalculationApi,
  memoryCalculationJournal, prepareAgentCalculation, submitReviewedAgentCalculation,
  recoverReviewedAgentCalculation, cancelReviewedAgentCalculation,
} from "./reviewed-agent-calculation";

const input = buildSyntheticMilpRequest(defaultOperationsScenario);
const base = canonicalMilpJob(input);
const context = { ownerId: base.owner_id, baselineJobId: base.id,
  baselineFingerprint: base.result_payload.result_fingerprint, facilityId: String(input.facility.facility_id) };
const flags = { privateAccess: true, experiment: true, accounting: true, uncertainty: true, chronological_shadow: true,
  supportedJobTypes: ["facility_historical_replay", "facility_uncertainty", "rolling_facility_plan"],
  supportedRequestSchemas: ["gridpulse-facility-experiment-request-v1", "gridpulse-facility-accounting-request-v1",
    "gridpulse-facility-uncertainty-request-v1", "gridpulse-chronological-shadow-request-v1"] };
const jobId = "00000000-0000-4000-8000-000000000003";
const experiment: AgentCalculation = { kind: "experiment", request: {
  schema_version: "gridpulse-facility-experiment-request-v1", baseline_job_id: base.id,
  baseline_result_fingerprint: context.baselineFingerprint, cases: [{ case_id: "case", mode: "alternative",
    changes: [{ field: "import_limit_mw", value: 10 }] }] } };
function fixture(action: AgentCalculation = experiment) {
  let records: unknown[] = [];
  let record: unknown = undefined;
  const type = action.kind === "uncertainty" ? "facility_uncertainty" : action.kind === "chronological_shadow" ? "rolling_facility_plan" : "facility_historical_replay";
  const request = action.request;
  const payload = action.kind === "experiment" || action.kind === "accounting" ? {
    schema_version: request.schema_version, facility_plan: input, baseline: base.result_payload,
    ...(action.kind === "experiment" ? { cases: action.request.cases } : { prices_eur_per_mwh: action.request.prices_eur_per_mwh }) } : request;
  const job = { ...base, id: jobId, job_type: type, status: "queued", result_payload: null, input_payload: payload };
  const submit = vi.fn(async () => { record = job; records = [job]; return { job_id: jobId, status: "queued" as const }; });
  const api: CalculationApi = { load: async id => id === base.id ? base : record,
    list: async () => records, submit, cancel: vi.fn(async () => ({ ...job, status: "cancelled", cancellation_requested: true })) };
  return { api, submit, job, setRecords: (values: unknown[]) => { records = values; }, setJob: (value: unknown) => { record = value; } };
}
describe("reviewed private calculation bridge", () => {
  it("denies public, unqualified schema or worker scope, mismatched owners/assets/base", async () => {
    const f = fixture();
    for (const bad of [{ ...flags, privateAccess: false }, { ...flags, supportedJobTypes: ["facility_plan"] }, { ...flags, supportedRequestSchemas: [] }])
      await expect(prepareAgentCalculation(experiment, context, bad, f.api)).rejects.toThrow("unavailable");
    await expect(prepareAgentCalculation(experiment, { ...context, ownerId: jobId }, flags, f.api)).rejects.toThrow("owned baseline");
    await expect(prepareAgentCalculation(experiment, { ...context, facilityId: "other" }, flags, f.api)).rejects.toThrow("Facility");
    await expect(prepareAgentCalculation({ ...experiment, request: { ...experiment.request, cases: [{ case_id:"bad", mode:"frozen_plan",
      changes:[{ field:"battery_energy_mwh",asset_id:"invented",value:1 }] }] } }, context, flags, f.api)).rejects.toThrow("asset");
    expect(f.submit).not.toHaveBeenCalled();
  });
  it("requires the exact reviewed digest and never blindly resubmits", async () => {
    const f = fixture(), journal = memoryCalculationJournal();
    const reviewed = await prepareAgentCalculation(experiment, context, flags, f.api);
    await expect(submitReviewedAgentCalculation(reviewed, null, flags, f.api, journal)).rejects.toThrow("Explicit review");
    await expect(submitReviewedAgentCalculation({ ...reviewed, action: { ...experiment, request: { ...experiment.request,
      cases: [{ case_id:"changed",mode:"alternative",changes:[{field:"import_limit_mw",value:12}]}] } } },
      reviewed.digest, flags, f.api, journal)).rejects.toThrow("changed");
    expect(await submitReviewedAgentCalculation(reviewed, reviewed.digest, flags, f.api, journal)).toBe(jobId);
    await expect(submitReviewedAgentCalculation(reviewed, reviewed.digest, flags, f.api, journal)).rejects.toThrow("Already attempted");
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect((await recoverReviewedAgentCalculation(reviewed, flags, f.api, journal)).job.id).toBe(jobId);
    await expect(cancelReviewedAgentCalculation(reviewed, base.id, flags, f.api, journal)).rejects.toThrow("Confirm");
    expect((await cancelReviewedAgentCalculation(reviewed, jobId, flags, f.api, journal)).status).toBe("cancelled");
  });
  it("records attempt before lost reply and recovers only exact owned jobs", async () => {
    const f = fixture(), journal = memoryCalculationJournal();
    const reviewed = await prepareAgentCalculation(experiment, context, flags, f.api);
    f.submit.mockRejectedValueOnce(new Error("network lost"));
    await expect(submitReviewedAgentCalculation(reviewed, reviewed.digest, flags, f.api, journal)).rejects.toThrow("network lost");
    f.setRecords([{ ...f.job, owner_id: jobId }]);
    await expect(recoverReviewedAgentCalculation(reviewed, flags, f.api, journal)).rejects.toThrow("No unique");
    f.setRecords([f.job]);
    expect((await recoverReviewedAgentCalculation(reviewed, flags, f.api, journal)).job.id).toBe(jobId);
    expect(f.submit).toHaveBeenCalledTimes(1);
    f.setJob({ ...f.job, status:"succeeded", result_payload:{...base.result_payload, automatic_live_dispatch_authorized:true} });
    await expect(recoverReviewedAgentCalculation(reviewed, flags, f.api, journal)).rejects.toThrow();
  });
  it("preserves baseline and bounds uncertainty and chronological inputs", async () => {
    const f = fixture();
    const facility_plan = { ...input, policy:{ ...input.policy, solver_time_limit_seconds:30 } };
    const uncertainty: AgentCalculation = { kind:"uncertainty",request:{schema_version:"gridpulse-facility-uncertainty-request-v1",
      facility_plan,bounds:{ temperature_min_c:10,temperature_max_c:20,onsite_generation_min_mw:0,onsite_generation_max_mw:0 },
      scenario_count:2,evaluation_method:"independent_scenario_benchmark",seed:0,risk_policy:"chance_constrained",confidence:.9} };
    expect((await prepareAgentCalculation(uncertainty,context,flags,f.api)).action.kind).toBe("uncertainty");
    await expect(prepareAgentCalculation({ ...uncertainty,request:{...uncertainty.request,scenario_count:5} },context,flags,f.api)).rejects.toThrow("four");
    await expect(prepareAgentCalculation({ ...uncertainty,request:{...uncertainty.request,facility_plan:{...facility_plan,facility:{...input.facility,import_limit_mw:101}}} },context,flags,f.api)).rejects.toThrow("preserve");
    const start=String(input.intervals[0].start);
    const shadow: AgentCalculation = {kind:"chronological_shadow",request:{schema_version:"gridpulse-chronological-shadow-request-v1",facility_plan,windows:[{cutoff:start,available_at:start,changes:[]}]}};
    expect((await prepareAgentCalculation(shadow,context,flags,f.api)).action.kind).toBe("chronological_shadow");
    await expect(prepareAgentCalculation({...shadow,request:{...shadow.request,windows:[{cutoff:start,available_at:new Date(Date.parse(start)+60000).toISOString(),changes:[]}]}},context,flags,f.api)).rejects.toThrow("available evidence");
  });
  it("checks accounting price horizon and exact recovered accounting basis", async () => {
    const action: AgentCalculation = {kind:"accounting",request:{schema_version:"gridpulse-facility-accounting-request-v1",
      baseline_job_id:base.id,baseline_result_fingerprint:context.baselineFingerprint,prices_eur_per_mwh:input.intervals.map(()=>-10)}};
    const f=fixture(action), journal=memoryCalculationJournal();
    await expect(prepareAgentCalculation({...action,request:{...action.request,prices_eur_per_mwh:[1]}},context,flags,f.api)).rejects.toThrow("price per interval");
    const review=await prepareAgentCalculation(action,context,flags,f.api);
    await submitReviewedAgentCalculation(review,review.digest,flags,f.api,journal);
    f.setJob({...f.job,status:"succeeded",result_payload:{schema_version:"gridpulse-facility-accounting-result-v1",baseline_result_fingerprint:context.baselineFingerprint,
      result_fingerprint:"b".repeat(64),input_fingerprint:base.input_fingerprint,engine_version:"fixture",basis:"fixed_schedule_energy_only",grid_import_mwh:1,energy_cost_eur:-10,
      baseline_energy_cost_eur:-11,energy_cost_difference_eur:-1,excluded:[],automatic_live_dispatch_authorized:false}});
    expect((await recoverReviewedAgentCalculation(review,flags,f.api,journal)).result).toMatchObject({energy_cost_eur:-10});
  });
});
