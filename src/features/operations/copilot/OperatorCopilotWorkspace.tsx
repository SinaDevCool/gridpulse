import type { ReactNode } from "react";
import type { CanonicalPresentation } from "../canonical-presentation";
import type { OperationsScenario } from "../scenario-engine";
import type { OperationsDataMode } from "../operating-context";
import { useOperationsEvidenceDataStore } from "../hooks/evidence-store";
import type { CopilotTab } from "./PlanCopilot";
import { FacilityAgentWorkspace } from "./FacilityAgentWorkspace";

const prompts = {
  investigate: ["What should I investigate in this plan?", "When is grid import highest?", "When is battery reserve lowest?"],
  compare: ["What if we reduced battery energy?", "Review the power response compared with baseline", "Can you calculate cost if I provide a tariff?"],
  review: ["Review checks and constraints in this plan", "Are all workloads complete?", "Explain terminal energy."],
} as const;

function EvidenceInventory() {
  const evidence = useOperationsEvidenceDataStore();
  const reports = evidence.importReports[0];
  return <section className="ops-operator-card" aria-label="Source readiness">
    <h4>Evidence inventory</h4>
    <dl className="ops-operator-grid">
      {([["facility","Facility meter"],["battery","Battery telemetry"],["scheduler","Workload records"],["gpu","GPU telemetry"]] as const).map(([id,label]) => {
        const report = reports[id];
        return <div key={id}><dt>{label}</dt><dd><span className="ops-operator-tag">{report ? "Uploaded · not live" : "Missing"}</span>
          <small>{report ? report.rowCount + " records · " + report.validation.replaceAll("_"," ") : "No supplied measurement records"}</small>
          {report?.lastTimestamp ? <small>Last record {report.lastTimestamp}</small> : null}
        </dd></div>;
      })}
      <div><dt>Forecast</dt><dd><span className="ops-operator-tag">Missing</span><small>No accepted forecast in this scenario workspace.</small></dd></div>
      <div><dt>Live control</dt><dd><span className="ops-operator-tag">Unavailable</span><small>No dispatch authority.</small></dd></div>
    </dl>
    <small>Uploaded records and live connections are distinct. No delivered response is verified here.</small>
  </section>;
}

export function OperatorCopilotWorkspace({ tab, selectTab, scenario, mode, baseline, current, reviewed, onInputs, onQuestion, proposalReview }: {
  tab: CopilotTab; selectTab: (tab: CopilotTab) => void; scenario: OperationsScenario; mode: OperationsDataMode;
  baseline?: CanonicalPresentation; current: boolean; reviewed: boolean;
  proposalReview?: ReactNode;
  onInputs: (evidence?: boolean) => void; onQuestion: (question: string) => void;
}) {
  const title = tab === "today" ? "Today · facility workspace" : tab === "investigate" ? "Investigate evidence" :
    tab === "compare" ? "Compare scenarios" : tab === "review" ? "Review plan" : "Handover";
  const planState = current ? "Accepted model result" : baseline ? "Existing result · not current" : "No accepted plan yet";
  const truth = baseline?.request.requirement.truth_class;
  return <>
    <h3>{title}</h3>
    <section className="ops-operator-card" aria-label="Facility and plan context">
      <h4>{scenario.facilityName}</h4>
      <span className="ops-operator-tag">{mode === "historical" ? "Uploaded evidence · not live" : "Synthetic scenario"}</span>
      <p>{planState}</p>
      {current && baseline ? <dl className="ops-operator-grid">
        <div><dt>Modelled peak import</dt><dd>{baseline.planPeakMw.toFixed(1)} MW</dd></div>
        <div><dt>Submitted import limit</dt><dd>{baseline.limitMw.toFixed(1)} MW</dd></div>
        <div><dt>Horizon</dt><dd>{baseline.points.length} intervals</dd></div>
        <div><dt>Plan evidence class</dt><dd>{truth === "synthetic_demonstration" ? "Synthetic" : truth ? String(truth).replaceAll("_"," ") : "Not declared"}</dd></div>
      </dl> : <p>{baseline ? "The accepted result remains separate; its evidence is stale for these inputs." : "Create a submitted model only when you choose to run a calculation."}</p>}
      <small>Assessment only. Not a forecast, operational approval or equipment command.</small>
      {tab === "today" ? <div className="ops-operator-actions">
        <button type="button" onClick={() => onInputs(true)}>Open evidence inputs</button>
        {!current ? <button type="button" onClick={() => onInputs()}>Open planning inputs</button> : <button type="button" onClick={() => selectTab("conversation")}>Ask about accepted plan</button>}
      </div> : null}
    </section>
    {tab === "today" || tab === "investigate" ? <EvidenceInventory /> : null}
    <FacilityAgentWorkspace active={tab === "today" || tab === "investigate"} baseline={current ? baseline : undefined} />
    {tab === "investigate" || tab === "compare" || tab === "review" ? <section className="ops-operator-card" aria-label="Guided plan questions">
      <h4>{tab === "compare" ? "Prepare an alternative" : tab === "review" ? "Check constraints and evidence" : "Ask the plan copilot"}</h4>
      <p>{tab === "compare" ? "Alternative calculations require a separate explicit review and submission. The current plan stays unchanged." :
        "Use checked model evidence; hypotheses still need independent validation."}</p>
      {!current ? <p role="status">A current accepted plan is required for these questions.</p> : null}
      <div className="ops-operator-actions">{prompts[tab].map(question => <button key={question} type="button" disabled={!current}
        onClick={() => onQuestion(question)}>{question}</button>)}</div>
      <small>Questions open in the composer for editing. Nothing is sent or calculated automatically.</small>
      {tab === "review" ? <button type="button" disabled={!current} onClick={() => selectTab("brief")}>Open evidence brief</button> : null}
    </section> : null}
    <div hidden={tab !== "compare" && tab !== "review"}>{proposalReview}</div>
    {tab === "handover" ? <section className="ops-operator-card" aria-label="Handover preparation">
      <h4>Shift handover</h4>
      <p>{reviewed ? "Brief acknowledged for review. Export it with its evidence and limitations." : "Prepare and acknowledge an evidence-linked plan brief before exporting."}</p>
      <small>No handover is sent automatically. Review is not operational approval.</small>
      <button type="button" disabled={!current} onClick={() => selectTab("brief")}>Review and export plan brief</button>
    </section> : null}
    {tab === "today" ? <section className="ops-operator-card" aria-label="Next actions">
      <h4>Operator workflows</h4>
      <div className="ops-operator-actions">{(["investigate","compare","review","handover"] as const).map(next =>
        <button key={next} type="button" onClick={() => selectTab(next)}>{next[0].toUpperCase()+next.slice(1)}</button>)}</div>
    </section> : null}
  </>;
}
