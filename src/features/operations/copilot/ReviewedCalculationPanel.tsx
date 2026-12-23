import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { qualifiedPrivateCalculationCapabilities } from "./private-calculation-capabilities";
import type { ReviewedProposal } from "./experiment-proposal";
import {
  prepareAgentCalculation, submitReviewedAgentCalculation, recoverReviewedAgentCalculation,
  cancelReviewedAgentCalculation, existingAgentCalculationApi, memoryCalculationJournal,
  type ReviewedAgentCalculation, type CalculationCapabilities, type CalculationApi,
  type CalculationJournal, type AgentCalculation, type CalculationContext,
} from "./reviewed-agent-calculation";

type Recovered = Awaited<ReturnType<typeof recoverReviewedAgentCalculation>>;
export function ReviewedCalculationPanel({ action, context, flags, api, journal, current, onExperiment }: {
  action: AgentCalculation;
  context: Omit<CalculationContext, "ownerId">;
  flags: CalculationCapabilities;
  api: CalculationApi;
  journal: CalculationJournal;
  current: boolean;
  onExperiment?: (jobId: string) => void;
}) {
  const [review,setReview] = useState<ReviewedAgentCalculation | null>(null);
  const [confirmed,setConfirmed] = useState(false);
  const [cancelConfirmed,setCancelConfirmed] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [jobId,setJobId] = useState<string | null>(null);
  const [recovered,setRecovered] = useState<Recovered | null>(null);
  const [attempted,setAttempted] = useState(false);
  const active = useRef(false);
  useEffect(() => {
    if (!review) return;
    const subscription = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session || session.user.is_anonymous !== false || session.user.id !== review.context.ownerId) {
        setReview(null);setConfirmed(false);setCancelConfirmed(false);setJobId(null);setRecovered(null);
        setError("Owner session changed; private calculation evidence discarded.");
      }
    });
    return () => subscription.data.subscription.unsubscribe();
  },[review]);
  const available = flags.privateAccess === true && flags[action.kind] === true &&
    flags.supportedRequestSchemas?.includes(action.request.schema_version) === true &&
    flags.supportedJobTypes?.includes(action.kind === "uncertainty" ? "facility_uncertainty" :
      action.kind === "chronological_shadow" ? "rolling_facility_plan" : "facility_historical_replay") === true;
  async function perform(task: () => Promise<void>) {
    if (active.current || !current || !available) return;
    active.current=true; setBusy(true);setError("");
    try { await task(); } catch(reason) { setError(reason instanceof Error ? reason.message : "Reviewed calculation unavailable."); }
    finally { active.current=false;setBusy(false); }
  }
  async function prepare() {
    await perform(async()=>{
      const {data:{session}}=await supabase.auth.getSession();
      if (!session || session.user.is_anonymous !== false) throw new Error("A named owner session is required.");
      const prepared=await prepareAgentCalculation(action,{...context,ownerId:session.user.id},flags,api);
      setReview(prepared);setConfirmed(false);setAttempted(journal.get(prepared.digest)?.attempted ?? false);
      setJobId(journal.get(prepared.digest)?.jobId ?? null);
    });
  }
  async function verifyOwner() {
    const {data:{session}}=await supabase.auth.getSession();
    if (!session || session.user.is_anonymous !== false || session.user.id!==review?.context.ownerId)
      throw new Error("Owner session changed. No calculation action taken.");
  }
  return <section className="ops-operator-card" aria-label="Reviewed separate calculation">
    <h4>Separate calculation review</h4>
    <p>The accepted plan is preserved. An experiment or accounting result is not operational approval.</p>
    {!available ? <p role="status">This action requires a qualified private calculation runtime and exact supported request schema. No job can be submitted here.</p> :
      !current ? <p role="status">The accepted plan is not current. Load an exact current baseline before preparing a review.</p> : <>
      {!review ? <button type="button" disabled={busy} onClick={()=>void prepare()}>Prepare exact review</button> : <>
        <p>Baseline {review.context.baselineJobId} · facility {review.context.facilityId}</p>
        <details><summary>Exact reviewed request and digest</summary><p>Digest {review.digest}</p><pre tabIndex={0}>{JSON.stringify(review.action,null,2)}</pre></details>
        {!attempted ? <>
          <label className="ops-chat-alternative-confirm"><input type="checkbox" checked={confirmed} disabled={busy}
            onChange={event=>setConfirmed(event.target.checked)}/> Confirm this exact separate calculation</label>
          <button type="button" disabled={!confirmed||busy} onClick={()=>void perform(async()=>{
            await verifyOwner();setAttempted(true);
            const id=await submitReviewedAgentCalculation(review,confirmed?review.digest:null,flags,api,journal);
            await verifyOwner(); setJobId(id);
          })}>Submit reviewed calculation</button>
        </> : <>
          <p role="status">{jobId ? "Calculation job "+jobId : "Submission outcome unknown. Recover the exact job; do not resubmit."}</p>
          <button type="button" disabled={busy} onClick={()=>void perform(async()=>{
            await verifyOwner();
            const result=await recoverReviewedAgentCalculation(review,flags,api,journal);
            await verifyOwner();setRecovered(result);setJobId(result.job.id);
            if(result.result && action.kind==="experiment") onExperiment?.(result.job.id);
          })}>Check / recover existing calculation</button>
          {jobId && !recovered?.result && (!recovered || ["queued","running"].includes(recovered.job.status)) ? <>
            <label className="ops-chat-alternative-confirm"><input type="checkbox" checked={cancelConfirmed} disabled={busy}
              onChange={event=>setCancelConfirmed(event.target.checked)}/> Confirm cancellation request for this exact job</label>
            <button type="button" disabled={!cancelConfirmed||busy} onClick={()=>void perform(async()=>{
              await verifyOwner();const job=await cancelReviewedAgentCalculation(review,jobId,flags,api,journal);
              await verifyOwner(); if(job) setRecovered({job,result:null});setCancelConfirmed(false);
            })}>Request cancellation</button>
          </> : null}
          {recovered ? <section aria-label="Verified calculation result"><p>Status: {recovered.job.status}</p>
            {recovered.result ? <><small>Result identity verified against reviewed request and baseline.</small>
              {"cases" in recovered.result ? <ul>{recovered.result.cases.map(item=><li key={item.case_id}>
                <strong>{item.mode === "frozen_plan" ? "Frozen accepted schedule" : "Separate re-optimisation"}</strong>
                <p>{item.status === "unsupported_or_invalid" ? "Not assessed" : item.accepted ? "Passed supplied model checks" : "Did not pass supplied checks"}
                  {item.peak_import_mw !== undefined ? " · Modelled peak "+item.peak_import_mw+" MW" : ""}</p>
              </li>)}</ul> : null}
              <details><summary>Result evidence and receipt</summary>
              <pre tabIndex={0}>{JSON.stringify(recovered.result,null,2)}</pre></details></> : <p>No accepted calculation result yet.</p>}</section> : null}
        </>}
      </>}
      {busy ? <p role="status">Checking exact owned calculation…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </>}
  </section>;
}

export function ReviewedExperimentProposal({ proposal, facilityId, jobId, fingerprint, current, onExperiment }: {
  proposal: ReviewedProposal; facilityId: string; jobId: string; fingerprint: string; current: boolean;
  onExperiment?: (id: string) => void;
}) {
  const api=useRef(existingAgentCalculationApi()).current;
  const journal=useRef(memoryCalculationJournal()).current;
  const flags=qualifiedPrivateCalculationCapabilities();
  return <section aria-label="Proposed alternative" className="ops-operator-card">
    <h4>Proposed alternative · review before calculation</h4>
    <dl>{proposal.changes.map((change,index)=><div key={index}><dt>{change.label}{change.assetId ? " · "+change.assetId : ""}</dt>
      <dd>{change.before ?? "Not supplied"} → {change.after} {change.unit}</dd></div>)}</dl>
    <small>{proposal.preserved.join(" · ")}</small>
    <ReviewedCalculationPanel key={fingerprint+":"+proposal.digest} action={{kind:"experiment",request:proposal.request}}
      context={{baselineJobId:jobId,baselineFingerprint:fingerprint,facilityId}} flags={flags} api={api} journal={journal}
      current={current} onExperiment={onExperiment}/>
  </section>;
}
