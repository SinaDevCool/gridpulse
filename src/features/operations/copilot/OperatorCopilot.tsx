import { useEffect, useState } from "react";
import type { ReviewedProposal } from "./experiment-proposal";
import type { CanonicalPresentation } from "../canonical-presentation";
import type { OperationsScenario } from "../scenario-engine";
import type { OperationsDataMode } from "../operating-context";
import { AlternativePlanReview } from "./AlternativePlanReview";
import { AccountingReview } from "./AccountingReview";
import { PrivateAnalysisReview } from "./PrivateAnalysisReview";
import { PlanConversation } from "./PlanConversation";
import { PlanCopilot, type CopilotTab } from "./PlanCopilot";
import { usePlanConversation } from "./use-plan-conversation";
import { usePlanCopilot } from "./use-plan-copilot";
import { contextLabel } from "./conversation-presentation";
import type { CopilotNavigation } from "./conversation-contracts";
import { OperatorCopilotWorkspace } from "./OperatorCopilotWorkspace";
import { ReviewedExperimentProposal } from "./ReviewedCalculationPanel";
import { qualifiedPrivateCalculationCapabilities } from "./private-calculation-capabilities";
import "./operator-copilot.css";

export function OperatorCopilot({ scenario, canonical, mode, current, open, onClose, onInputs, context, onNavigate }: {
  scenario: OperationsScenario;
  canonical: { assessment: CanonicalPresentation; jobId?: string } | null;
  mode: OperationsDataMode;
  current: boolean;
  open: boolean;
  onClose: () => void;
  onInputs: (evidence?: boolean) => void;
  context: CopilotNavigation;
  onNavigate: (target: CopilotNavigation) => void;
}) {
  const fingerprint = canonical?.assessment.projected.identity.resultFingerprint ?? "";
  const conversation = usePlanConversation(canonical?.jobId, fingerprint, current, context);
  const copilot = usePlanCopilot({ jobId: canonical?.jobId, fingerprint, current, experimentJobId: conversation.experimentJobId });
  const [preset, setPreset] = useState<{ question: string; revision: number } | null>(null);
  const answer = conversation.turns.at(-1)?.answer;
  const qualified = qualifiedPrivateCalculationCapabilities();
  const baseline = canonical?.assessment;
  const jobId = canonical?.jobId;
  const [retainedProposal,setRetainedProposal] = useState<{ fingerprint:string; proposal:ReviewedProposal } | null>(null);
  useEffect(() => {
    if (answer?.proposal && current) setRetainedProposal({fingerprint,proposal:answer.proposal});
  }, [answer?.proposal, current, fingerprint]);
  const proposal = answer?.proposal ?? (retainedProposal?.fingerprint === fingerprint ? retainedProposal.proposal : undefined);
  function openInputs(evidence = false) { onClose(); onInputs(evidence); }
  return <PlanCopilot state={copilot} jobId={jobId} current={current} open={open} onClose={onClose}
    context={<>{scenario.facilityName} · {mode === "historical" ? "Uploaded evidence" : "Public model / scenario"}<br/>
      {contextLabel(context, baseline?.points.find(point => point.timestamp === context.timestamp)?.endTimestamp)}
      {context.workloadId ? <strong>{String(baseline?.request.workloads.find(job => job.workload_id === context.workloadId)?.name ?? context.workloadId)}</strong> : null}</>}
    onNavigate={view => onNavigate({ view, timestamp: null, workloadId: null })}
    workspace={(tab, selectTab) => <OperatorCopilotWorkspace tab={tab} selectTab={selectTab} scenario={scenario}
      mode={mode} baseline={baseline} current={current} reviewed={copilot.reviewed}
      proposalReview={proposal && baseline && jobId ? <ReviewedExperimentProposal proposal={proposal}
        facilityId={String(baseline.request.facility.facility_id)} jobId={jobId} fingerprint={fingerprint}
        current={current} onExperiment={conversation.selectExperiment} /> : null}
      onInputs={openInputs} onQuestion={question => {
        setPreset(old => ({ question, revision: (old?.revision ?? 0) + 1 }));
        selectTab("conversation");
      }} />}>
    <PlanConversation alternative={baseline ? <>
      <PrivateAnalysisReview key={"private-analysis:" + fingerprint} baseline={baseline} enabled={current && qualified.privateAccess && qualified.uncertainty === true && qualified.chronological_shadow === true && !!qualified.supportedRequestSchemas?.includes("gridpulse-facility-uncertainty-request-v1") && !!qualified.supportedRequestSchemas?.includes("gridpulse-chronological-shadow-request-v1") && !!answer?.analysisCapabilities?.uncertainty} />
      <AccountingReview key={"accounting:" + fingerprint} baseline={baseline} jobId={jobId}
        enabled={current && qualified.privateAccess && qualified.accounting === true && !!qualified.supportedRequestSchemas?.includes("gridpulse-facility-accounting-request-v1") && !!qualified.supportedRequestSchemas?.includes("gridpulse-facility-accounting-request-v2") && !!answer?.capabilities?.some(cap => cap.intent === "accounting" && cap.available) && !!answer?.resolvedQueries?.some(query => query.intent === "accounting")} />
      {proposal ? <p>Review the proposed exact change in Compare or Review before calculating.</p> : <AlternativePlanReview key={fingerprint + ":" + (answer?.proposal?.digest ?? "manual")}
        proposal={answer?.proposal} exactAvailable={false}
        scenario={scenario} baseline={baseline} baselineJobId={jobId} onExperiment={conversation.selectExperiment}
        enabled={current && answer?.kind === "requires_calculation"} />}
    </> : undefined} active={open} state={conversation} enabled={current} context={context}
      identity={jobId + ":" + fingerprint} onNavigate={onNavigate} preset={preset} />
  </PlanCopilot>;
}

export type { CopilotTab };
