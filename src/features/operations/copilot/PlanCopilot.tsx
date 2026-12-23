import { GuidanceReferences } from "./GuidanceReferences";
import { useEffect, useRef, useState } from "react";
import { CopilotEvidence } from "./CopilotEvidence";
import { briefText, briefContentDigest, sectionLabels } from "./brief";
import type { PlanCopilotState } from "./use-plan-copilot";
import type { ReactNode } from "react";

export function PlanBrief({ state, current, jobId, onNavigate, children }: {
  state: PlanCopilotState; current: boolean; jobId?: string;
  onNavigate: (view: "overview" | "compute" | "power") => void;
  children?: ReactNode;
}) {
  const { brief, busy, error, reviewed, reviewedAt, copied, explain, setReviewed, setCopied, setError } = state;
  const latestBrief=useRef({brief,reviewed});latestBrief.current={brief,reviewed};
  return <section className="data-panel ops-plan-copilot" aria-label="Plan brief" aria-busy={busy}>
    <h3>Plan brief</h3>
    <p>Explain and inspect this modelled plan · review evidence before a decision</p>
    {!brief ? <button type="button" className="secondary-button" disabled={!current || !jobId || busy}
      onClick={() => void explain()}>{busy ? "Checking explanation…" : "Explain this plan"}</button> : null}
    {!current ? <p>{jobId ? "Inputs changed. Calculate a new plan before requesting an explanation." : "No accepted plan yet. Calculate a plan before requesting an explanation."}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {brief && current ? <>
      <div className="ops-brief-sections">{Object.entries(sectionLabels).map(([section, label]) => <details key={section} open={section === "summary" || brief.findings.some(f => f.section === section && /not met|unavailable|failed|not proven|: No\./i.test(f.text))}><summary>{label}</summary>
        {brief.findings.filter(finding => finding.section === section).map(finding => <div key={finding.id}>
          <p>{finding.text}</p>
          <CopilotEvidence facts={finding.factIds.map(id => brief.evidence.find(fact => fact.id === id)!)} />
          {[...new Set(finding.factIds.map(id => brief.evidence.find(fact => fact.id === id)!.source.view))].map(view =>
            <button type="button" className="secondary-button" key={view} onClick={() => onNavigate(view)}>
              View {view === "power" ? "battery" : view === "compute" ? "workload" : "power outcome"} evidence
            </button>)}
        </div>)}
      </details>)}</div>
      <h3>Review next</h3><ul>{brief.actions.map(action => <li key={action}>{action}</li>)}</ul>
      {brief.investigation ? <section aria-label="Investigation brief"><h3>Investigation</h3>
        {brief.investigation.result.cases.map(item => <p key={item.case_id}>
          {item.case_id}: {item.mode === "frozen_plan" ? "Accepted schedule held fixed" : "Separate re-optimisation"} — {item.status === "unsupported_or_invalid" ? "Not assessed" : item.accepted ? "Passed supplied model checks" : "Did not pass supplied model checks"}.
        </p>)}<small>Assumed conditions; not a measured delivery or reliability probability.</small>
      </section> : null}
      <GuidanceReferences references={brief.guidance ?? []} />
      <details><summary>Receipt and limitations</summary>
        <p>Assessment {brief.resultFingerprint} · {brief.model} · {brief.generatedAt}</p>
        <ul>{brief.limitations.map(text => <li key={text}>{text}</li>)}</ul>
        <pre tabIndex={0} aria-label="Brief receipt">{JSON.stringify(brief.receipt, null, 2)}</pre>
      </details>
      <label><input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} /> I reviewed this brief against the plan.</label>
      <small>Review does not authorise equipment control or approve an operational action.</small>
      <button type="button" className="secondary-button" disabled={!reviewed} onClick={() => {
        void navigator.clipboard.writeText(briefText(brief, reviewedAt!)).then(() => setCopied(true)).catch(() => setError("Copy unavailable. Use Download brief."));
      }}>{copied ? "Copied" : "Copy brief"}</button>
      <button type="button" className="secondary-button" disabled={!reviewed} onClick={() => {
        const url = URL.createObjectURL(new Blob([briefText(brief, reviewedAt!)], { type: "text/plain;charset=utf-8" }));
        const link = document.createElement("a"); link.href = url; link.download = "gridpulse-plan-brief.txt";
        link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      }}>Download brief</button>
      <button type="button" className="secondary-button" disabled={!reviewed} onClick={async () => {
        try {
        const contentDigest=await briefContentDigest(brief);
        if(latestBrief.current.brief!==brief || !latestBrief.current.reviewed)return;
        const url = URL.createObjectURL(new Blob([JSON.stringify({ brief, contentDigest, reviewAcknowledgedAt: reviewedAt,
          operationalApproval: false }, null, 2)], { type: "application/json" }));
        const link = document.createElement("a"); link.href = url; link.download = "gridpulse-evidence-brief.json";
        link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch { setError("Evidence export unavailable. Please try again."); }
      }}>Download evidence JSON</button>
    </> : null}
    {children}
  </section>;
}


export type CopilotTab = "today" | "investigate" | "compare" | "review" | "handover" | "conversation" | "brief";
const workflows: ReadonlyArray<[CopilotTab, string]> = [
  ["today", "Today"], ["investigate", "Investigate"], ["compare", "Compare"],
  ["review", "Review"], ["handover", "Handover"], ["conversation", "Conversation"], ["brief", "Plan brief"],
];

/** The dashboard keeps requests alive when this single presentation panel closes. */
export function PlanCopilot({ state, current, jobId, onNavigate, children, open, onClose, context, workspace }: {
  state: PlanCopilotState; current: boolean; jobId?: string; onNavigate: (view: "overview" | "compute" | "power") => void;
  children: ReactNode; open: boolean; onClose: () => void; context: ReactNode;
  workspace: (tab: CopilotTab, select: (tab: CopilotTab) => void) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<CopilotTab>(jobId ? "conversation" : "today");
  const priorJob = useRef(jobId);
  useEffect(() => {
    if (jobId && priorJob.current !== jobId) setTab("conversation");
    else if (!jobId && priorJob.current) setTab("today");
    priorJob.current = jobId;
  }, [jobId]);
  useEffect(() => {
    const node = dialog.current; if (!node) return;
    const media = matchMedia("(min-width: 1800px)");
    function sync() {
      if (!node) return;
      if (node.open) node.close();
      if (open) { if (media.matches) node.show(); else node.showModal(); }
    }
    sync(); media.addEventListener("change", sync);
    return () => { media.removeEventListener("change", sync); if (node.open) node.close(); };
  }, [open]);
  const close = () => { dialog.current?.close(); onClose(); };
  return <dialog ref={dialog} className="ops-copilot-panel ops-operator-copilot" id="plan-copilot" aria-labelledby="copilot-title"
    onCancel={event => { event.preventDefault(); close(); }} onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
    }}>
    <header className="ops-copilot-header"><div><h2 id="copilot-title">Plan copilot</h2><small>Facility evidence · Read-only</small></div>
      <button type="button" className="secondary-button" onClick={close}>Close copilot</button></header>
    <nav className="ops-copilot-tabs ops-operator-tabs" aria-label="Copilot views">
      {workflows.map(([key,label]) => <button key={key} type="button" aria-pressed={tab === key}
        onClick={() => setTab(key)}>{label}</button>)}
    </nav>
    <div className="ops-copilot-context">{context}</div>
    {!current && jobId ? <p role="status" className="ops-copilot-notice">Plan is not current for these inputs. Recalculate before asking about it.</p> : null}
    <div className="ops-copilot-content" hidden={tab !== "conversation"}>{children}</div>
    <div className="ops-copilot-content ops-copilot-brief" hidden={tab !== "brief"}>
      <PlanBrief state={state} current={current} jobId={jobId} onNavigate={onNavigate} />
    </div>
    <div className="ops-copilot-content ops-operator-workspace" hidden={tab === "conversation" || tab === "brief"}>
      {workspace(tab,setTab)}
    </div>
  </dialog>;
}
