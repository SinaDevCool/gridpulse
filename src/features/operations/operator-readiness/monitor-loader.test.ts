import { expect, it, vi } from "vitest";
import type { CanonicalPresentation } from "../canonical-presentation";
import {
  loadPrivateShadow,
  preparePrivateShadow,
  type ShadowMonitoringInput,
} from "./monitor-loader";
import { operationsWorkspaceSchema } from "../workspace-contract";

const facilityId = "11111111-1111-4111-8111-111111111111";
const ownerId = "22222222-2222-4222-8222-222222222222";
const fingerprint = "a".repeat(64);
const cutoff = "2026-10-06T09:00:00.000Z";
const input: ShadowMonitoringInput = {
  selectedFacilityId: facilityId,
  assessment: {
    request: { facility: { facility_id: facilityId } },
    projected: { identity: { resultFingerprint: fingerprint } },
    points: [
      {
        timestamp: "2026-10-06T08:30:00.000Z",
        durationMinutes: 15,
        gridImportMw: 3,
        targetMw: 3.3,
        limitMw: 4,
      },
    ],
  } as unknown as CanonicalPresentation,
  verifiedMetadata: {
    resultFingerprint: fingerprint,
    issuedAt: "2026-10-06T08:00:00.000Z",
    eventConvention: "interval_start",
  },
};
function workspace() {
  return operationsWorkspaceSchema.parse({
    schemaVersion: "gridpulse-operations-workspace-v1",
    generatedAt: cutoff,
    evidenceWindow: { start: "2026-10-06T08:00:00.000Z", end: cutoff },
    automaticDispatchAuthorized: false,
    facility: {
      id: facilityId,
      name: "Mock",
      timezone: "Europe/Berlin",
      contractedImportLimitMw: 4,
      limitEvidence: "simulated",
      limitValidUntil: null,
    },
    sources: [],
    measurements: [],
    batteryAssets: [],
    workloads: [],
    latestForecast: null,
    latestRecommendation: null,
    latestVerification: null,
    dataQuality: null,
    readiness: { mode: "shadow", blockers: [], freshestEvidenceAt: null },
  });
}
const user = { id: ownerId, is_anonymous: false, role: "authenticated" };
it("does not fetch private workspace without verified metadata or valid session", async () => {
  const deps = {
    getVerifiedUser: vi.fn(async () => ({ ...user, is_anonymous: true })),
    loadWorkspace: vi.fn(async () => workspace()),
  };
  expect(preparePrivateShadow({ ...input, verifiedMetadata: null })).toBeNull();
  await expect(loadPrivateShadow({ ...input, verifiedMetadata: null }, deps)).rejects.toThrow(
    "Verified model identity",
  );
  await expect(loadPrivateShadow(input, deps)).rejects.toThrow("private authenticated");
  expect(deps.loadWorkspace).not.toHaveBeenCalled();
});
it("loads only exact selected private facility and retains no claimed measured data when missing", async () => {
  const deps = {
    getVerifiedUser: vi.fn(async () => user),
    loadWorkspace: vi.fn(async () => workspace()),
  };
  const result = await loadPrivateShadow(input, deps);
  expect(deps.loadWorkspace).toHaveBeenCalledExactlyOnceWith(facilityId);
  expect(result.report.metrics).toMatchObject({
    completedIntervals: 1,
    comparedIntervals: 0,
    maeMw: null,
  });
  expect(result.report.automaticDispatchAuthorized).toBe(false);
});
it("rejects session changes and mismatched workspace identities", async () => {
  const getVerifiedUser = vi
    .fn()
    .mockResolvedValueOnce(user)
    .mockResolvedValueOnce({ ...user, id: "another" });
  await expect(
    loadPrivateShadow(input, { getVerifiedUser, loadWorkspace: async () => workspace() }),
  ).rejects.toThrow("session changed");
  const other = workspace();
  other.facility.id = "33333333-3333-4333-8333-333333333333";
  await expect(
    loadPrivateShadow(input, {
      getVerifiedUser: async () => user,
      loadWorkspace: async () => other,
    }),
  ).rejects.toThrow("scope mismatch");
});

it("blocks job metadata retrieval from anonymous sessions and rejects foreign job ownership", async () => {
  const { loadPrivateShadowFromJob } = await import("./monitor-loader");
  const jobId = "00000000-0000-4000-8000-000000000001";
  const loadOwnedJob = vi.fn(async () => ({
    id: jobId,
    owner_id: "33333333-3333-4333-8333-333333333333",
    job_type: "facility_plan",
    status: "succeeded",
    result_payload: {},
    input_payload: {},
    input_fingerprint: fingerprint,
    error: null,
    created_at: "2026-10-06T07:00:00Z",
    completed_at: "2026-10-06T08:00:00Z",
    started_at: null,
    attempt_count: 1,
    lease_owner: null,
    lease_expires_at: null,
    heartbeat_at: null,
    checkpoint_payload: {},
    cancellation_requested: false,
  }));
  const loadWorkspace = vi.fn(async () => workspace());
  await expect(
    loadPrivateShadowFromJob({ ...input, verifiedMetadata: null }, jobId, "interval_start", {
      getVerifiedUser: async () => ({ ...user, is_anonymous: true }),
      loadOwnedJob,
      loadWorkspace,
    }),
  ).rejects.toThrow("private authenticated");
  expect(loadOwnedJob).not.toHaveBeenCalled();
  await expect(
    loadPrivateShadowFromJob({ ...input, verifiedMetadata: null }, jobId, "interval_start", {
      getVerifiedUser: async () => user,
      loadOwnedJob,
      loadWorkspace,
    }),
  ).rejects.toThrow("Owned completed");
  expect(loadWorkspace).not.toHaveBeenCalled();
});

it("accepts an exact owned completed canonical fixture only with valid completion chronology", async () => {
  const { loadPrivateShadowFromJob } = await import("./monitor-loader");
  const { selectCanonicalPresentation } = await import("../canonical-presentation");
  const { buildSyntheticMilpRequest } = await import("../synthetic-milp-request");
  const { defaultOperationsScenario } = await import("../scenario-engine");
  const { canonicalMilpJob } = await import("../../../../tests/fixtures/canonical-milp-job");
  const request = buildSyntheticMilpRequest(defaultOperationsScenario);
  request.facility.facility_id = facilityId;
  const start = Date.parse(String(request.intervals[0].start));
  const iso = (offset: number) => new Date(start + offset * 60_000).toISOString();
  const base = canonicalMilpJob(request);
  const job = { ...base, owner_id: ownerId, created_at: iso(-60), completed_at: iso(-15) };
  const assessment = selectCanonicalPresentation(job, request);
  const ws = workspace();
  ws.generatedAt = iso(16);
  ws.evidenceWindow = { start: iso(-30), end: iso(16) };
  const deps = {
    getVerifiedUser: async () => user,
    loadOwnedJob: async () => job,
    loadWorkspace: vi.fn(async () => ws),
  };
  const loaded = await loadPrivateShadowFromJob(
    { selectedFacilityId: facilityId, assessment, verifiedMetadata: null },
    job.id,
    "interval_start",
    deps,
  );
  expect(loaded.report.resultFingerprint).toBe(assessment.projected.identity.resultFingerprint);
  expect(loaded.report.metrics.completedIntervals).toBe(1);
  expect(deps.loadWorkspace).toHaveBeenCalledExactlyOnceWith(facilityId);
  const tooLate = { ...job, completed_at: iso(1) };
  await expect(
    loadPrivateShadowFromJob(
      { selectedFacilityId: facilityId, assessment, verifiedMetadata: null },
      job.id,
      "interval_start",
      { ...deps, loadOwnedJob: async () => tooLate },
    ),
  ).rejects.toThrow("Verified model identity");
  expect(deps.loadWorkspace).toHaveBeenCalledTimes(1);
});
