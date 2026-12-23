import type { CanonicalPresentation } from "../canonical-presentation";
import type { OperationsWorkspace } from "../workspace-contract";
import { bindCanonicalShadowPlan, inspectShadowMonitoring } from "./shadow-monitor";

export type VerifiedShadowMetadata = {
  issuedAt: string;
  eventConvention: "interval_start" | "interval_end";
  resultFingerprint: string;
};
export type ShadowMonitoringInput = {
  selectedFacilityId: string | null;
  assessment: CanonicalPresentation | null;
  verifiedMetadata: VerifiedShadowMetadata | null;
};
type Dependencies = {
  getVerifiedUser: () => Promise<{ id: string; is_anonymous?: boolean; role?: string } | null>;
  loadWorkspace: (facilityId: string) => Promise<OperationsWorkspace>;
};
export function preparePrivateShadow(input: ShadowMonitoringInput) {
  const { selectedFacilityId, assessment, verifiedMetadata } = input;
  if (
    !selectedFacilityId ||
    !assessment ||
    !verifiedMetadata ||
    !["interval_start", "interval_end"].includes(verifiedMetadata.eventConvention) ||
    !/^[a-f0-9]{64}$/.test(verifiedMetadata.resultFingerprint) ||
    verifiedMetadata.resultFingerprint !== assessment.projected.identity.resultFingerprint ||
    assessment.request.facility.facility_id !== selectedFacilityId ||
    !Number.isFinite(Date.parse(verifiedMetadata.issuedAt))
  )
    return null;
  if (
    !assessment.points.length ||
    assessment.points.some(
      (point) =>
        point.durationMinutes !== 15 ||
        !Number.isFinite(Date.parse(point.timestamp)) ||
        Date.parse(verifiedMetadata.issuedAt) > Date.parse(point.timestamp),
    )
  )
    return null;
  return bindCanonicalShadowPlan(
    selectedFacilityId,
    assessment,
    verifiedMetadata.issuedAt,
    verifiedMetadata.eventConvention,
  );
}
export async function loadPrivateShadow(input: ShadowMonitoringInput, deps: Dependencies) {
  const plan = preparePrivateShadow(input);
  if (!plan)
    throw new Error(
      "Verified model identity, issue time, and meter interval convention are required.",
    );
  const user = await deps.getVerifiedUser();
  if (!user || user.is_anonymous !== false || user.role !== "authenticated")
    throw new Error("A private authenticated session is required.");
  // Existing authenticated, bounded workspace loader enforces server-side RLS.
  const workspace = await deps.loadWorkspace(plan.facilityId);
  const current = await deps.getVerifiedUser();
  if (
    !current ||
    current.id !== user.id ||
    current.is_anonymous !== false ||
    current.role !== "authenticated"
  )
    throw new Error("Authenticated session changed; evidence discarded.");
  if (workspace.facility.id !== plan.facilityId) throw new Error("Facility scope mismatch.");
  // Loader defaults its server-side evidence window end to its generatedAt. Do not invent issue time.
  const cutoff = workspace.evidenceWindow?.end;
  if (!cutoff || cutoff !== workspace.generatedAt)
    throw new Error("The current workspace evidence cutoff is unavailable.");
  return {
    ownerId: user.id,
    report: inspectShadowMonitoring(workspace, plan, plan.facilityId, cutoff),
  };
}

/** One explicit job retrieval in private analytics mode; no job creation or polling. */
export async function loadPrivateShadowFromJob(
  input: ShadowMonitoringInput,
  jobId: string,
  eventConvention: VerifiedShadowMetadata["eventConvention"],
  deps: Dependencies & { loadOwnedJob: (id: string) => Promise<unknown> },
) {
  const { selectedFacilityId, assessment } = input;
  if (
    !selectedFacilityId ||
    !assessment ||
    assessment.request.facility.facility_id !== selectedFacilityId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId) ||
    !["interval_start", "interval_end"].includes(eventConvention)
  )
    throw new Error("A matching private model and confirmed meter convention are required.");
  const owner = await deps.getVerifiedUser();
  if (!owner || owner.is_anonymous !== false || owner.role !== "authenticated")
    throw new Error("A private authenticated session is required.");
  const { analyticsJobSchema } = await import("../../analytics/job-contracts");
  const { selectCanonicalPresentation } = await import("../canonical-presentation");
  const job = analyticsJobSchema.parse(await deps.loadOwnedJob(jobId));
  if (
    job.id !== jobId ||
    job.owner_id !== owner.id ||
    !job.completed_at ||
    Date.parse(job.completed_at) < Date.parse(job.created_at)
  )
    throw new Error("Owned completed model could not be verified.");
  // Reaccept the exact submitted request; client-side display state is not authority.
  const accepted = selectCanonicalPresentation(job, assessment.request);
  if (
    accepted.projected.identity.resultFingerprint !==
    assessment.projected.identity.resultFingerprint
  )
    throw new Error("Accepted plan fingerprint mismatch.");
  const verifiedMetadata: VerifiedShadowMetadata = {
    issuedAt: job.completed_at,
    eventConvention,
    resultFingerprint: accepted.projected.identity.resultFingerprint,
  };
  // Completion is evidence of earliest availability, not dispatch approval. Earlier intervals fail closed.
  return loadPrivateShadow(
    { selectedFacilityId, assessment: accepted, verifiedMetadata },
    {
      ...deps,
      getVerifiedUser: async () => {
        const current = await deps.getVerifiedUser();
        return current?.id === owner.id ? current : null;
      },
    },
  );
}
