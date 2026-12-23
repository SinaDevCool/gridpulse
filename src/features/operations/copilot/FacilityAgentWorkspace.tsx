import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { ShadowMonitoringPanel } from "../operator-readiness/ShadowMonitoringPanel";
import type { CanonicalPresentation } from "../canonical-presentation";
import { publicMilpEnabled } from "@/lib/public-milp-session";
import { AGENT_VERSION, agentRequestSchema, agentResponseSchema, type AgentResponse } from "./agent-contracts";

const labels = {
  measured: "Measured", forecast: "Forecast", simulated: "Synthetic / simulated",
  missing: "Missing", knowledge: "Reference knowledge", declared: "Declared", derived: "Derived",
} as const;
const tools = { status: "Facility status", interval: "Interval evidence", diagnosis: "Diagnosis",
  comparison: "Comparison", knowledge: "Reference knowledge" } as const;

export function FacilityAgentAnswer({ answer, question }: { answer: AgentResponse; question: string }) {
  const sources = useRef<HTMLDivElement>(null);
  function openReferences(ids: string[]) {
    const index = answer.references.findIndex(ref => ids.includes(ref.id));
    if (index < 0) return;
    const node = sources.current?.querySelector<HTMLElement>('[data-reference-index="' + index + '"]');
    node?.scrollIntoView({ block: "nearest" }); node?.focus();
  }
  return <section className="ops-operator-card" aria-label="Facility agent evidence">
    <h4>Read-only facility findings</h4>
    <p>{question}</p>
    <small>Evidence window {answer.window.start} → {answer.window.end} · {answer.planner} interpretation · generated {answer.generatedAt}</small>
    <ol className="ops-operator-claims">
      {answer.claims.map(claim => <li key={claim.id}>
        <p>{claim.text}</p>
        <button type="button" onClick={() => openReferences(claim.referenceIds)}>Inspect {claim.referenceIds.length} supporting reference(s)</button>
        <small>{claim.referenceIds.map(id => answer.references.find(ref => ref.id === id)?.label ?? id).join(" · ")}</small>
      </li>)}
    </ol>
    <h4>Supporting references</h4>
    <div ref={sources}>
      <dl>{answer.references.map((ref,index) => <div key={ref.id} className="ops-operator-reference" data-reference-index={index} tabIndex={-1}>
        <dt>{ref.label} <span className="ops-operator-tag">{labels[ref.kind]}</span></dt>
        <dd>{ref.value == null ? "Not available" : String(ref.value)}{ref.value == null || !ref.unit ? "" : " " + ref.unit}</dd>
        <dd><small>{ref.source}</small><small>{ref.observedAt ? "Evidence time " + ref.observedAt : "Evidence time not supplied"}</small></dd>
      </div>)}</dl>
    </div>
    <details className="ops-operator-trace"><summary>Tool trace · {answer.trace.length} steps</summary>
      <ol>{answer.trace.map(step => <li key={step.tool}>
        <strong>{tools[step.tool]}</strong> · {step.status === "ok" ? "Returned evidence" : "Evidence missing"}
        <p>{step.referenceIds.map(id => answer.references.find(ref => ref.id === id)?.label ?? id).join(" · ")}</p>
        <button type="button" onClick={() => openReferences(step.referenceIds)}>Inspect tool references</button>
      </li>)}</ol>
    </details>
    <details><summary>Scope and limitations</summary><ul>{answer.limitations.map(item => <li key={item}>{item}</li>)}</ul>
      {answer.evidenceFingerprint ? <p>Evidence fingerprint: <code>{answer.evidenceFingerprint}</code></p> : null}
      <small>Informational only. No schedule submitted or executed.</small></details>
  </section>;
}

/** Named-user evidence read is explicitly requested; public anonymous MILP session is never used. */
export function FacilityAgentWorkspace({ active, baseline }: { active: boolean; baseline?: CanonicalPresentation }) {
  const [facilityId, setFacilityId] = useState("");
  const [question, setQuestion] = useState("What is the current facility evidence status?");
  const [allowQuestionPlanning, setAllowQuestionPlanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error,setError] = useState("");
  const [results,setResults] = useState<{ question: string; answer: AgentResponse; ownerId: string }[]>([]);
  const result = results.at(-1);
  const controller = useRef<AbortController | null>(null);
  const publicMode = publicMilpEnabled();
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!result) return;
    const subscription = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session || session.user.id !== result.ownerId || session.user.is_anonymous !== false) {
        controller.current?.abort(); controller.current = null; setBusy(false); setResults([]);
        setError("Private session changed; evidence discarded.");
      }
    });
    return () => subscription.data.subscription.unsubscribe();
  }, [result]);
  function changeFacility(id: string) {
    controller.current?.abort(); controller.current = null;
    setFacilityId(id); setResults([]); setBusy(false); setError(""); setAllowQuestionPlanning(false);
  }
  async function ask() {
    if (busy || publicMode) return;
    const parsed = agentRequestSchema.safeParse({version: AGENT_VERSION,facilityId: facilityId.trim(),
      question, allowQuestionPlanning,
      ...(result?.answer.facilityId === facilityId.trim() ? {previousTools:[...new Set(result.answer.trace.map(step=>step.tool))].slice(0,4)} : {})});
    if (!parsed.success) { setError("Enter a valid facility identifier and question."); return; }
    const abort = new AbortController(); controller.current = abort;
    setBusy(true); setError("");
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)]);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session || session.user.is_anonymous !== false) throw new Error("A named-user facility session is required. No private evidence read was made.");
      if (result && result.ownerId !== session.user.id) {
        setResults([]); throw new Error("Private session changed; evidence discarded. Ask again for the selected facility.");
      }
      signal.throwIfAborted();
      const response = await fetch("/api/operations/conversation", {method:"POST",
        headers:{"content-type":"application/json",authorization:"Bearer "+session.access_token},
        signal, body: JSON.stringify(parsed.data)});
      if (!response.ok) throw new Error("Facility evidence unavailable or access not granted. No private findings accepted.");
      const answer = agentResponseSchema.parse(await response.json());
      if (answer.facilityId !== parsed.data.facilityId) throw new Error("Facility evidence identity mismatch.");
      const {data:{session:currentSession}}=await supabase.auth.getSession();
      if (!currentSession || currentSession.user.id !== session.user.id || currentSession.user.is_anonymous !== false)
        throw new Error("Private session changed; evidence discarded.");
      if (!abort.signal.aborted && controller.current === abort) setResults(previous=>[...previous,{question: parsed.data.question,answer,ownerId:session.user.id}].slice(-6));
    } catch (reason) {
      if (!abort.signal.aborted && controller.current === abort)
        setError(reason instanceof Error ? reason.message : "Facility evidence could not be loaded.");
    } finally { if (controller.current === abort) setBusy(false); }
  }
  return <section className="ops-operator-card" aria-label="Private facility evidence" hidden={!active}>
    <h4>Private facility evidence</h4>
    {publicMode ? <><span className="ops-operator-tag">Not connected</span><p>This public demonstration cannot read private facility records. A qualified authenticated facility workspace is required.</p></> :
      <><p>Read authorised facility records for a bounded evidence window. This does not load or replace a plan.</p>
      <form className="ops-operator-agent-form" onSubmit={event => {event.preventDefault(); void ask();}}>
        <label>Facility identifier<input value={facilityId} onChange={event => changeFacility(event.target.value)} autoComplete="off" placeholder="Facility UUID" maxLength={36} /></label>
        {agentRequestSchema.shape.facilityId.safeParse(baseline?.request.facility.facility_id).success ?
          <button type="button" onClick={()=>changeFacility(String(baseline?.request.facility.facility_id))}>Use current plan facility</button> : null}

        <label>Facility question<textarea value={question} onChange={event=>setQuestion(event.target.value)} maxLength={1000} rows={3}/></label>
        <label className="ops-chat-alternative-confirm"><span><input type="checkbox" checked={allowQuestionPlanning} onChange={e=>setAllowQuestionPlanning(e.target.checked)}/> Allow configured AI provider to interpret this question</span>
          <small>Question only, not facility evidence. Do not include confidential site information. Otherwise deterministic interpretation is used.</small>
        </label>
        <div className="ops-operator-actions">
          <button type="submit" disabled={busy || !facilityId.trim() || !question.trim()}>Read facility evidence</button>
          {busy ? <button type="button" onClick={()=>{controller.current?.abort();controller.current=null;setBusy(false);setError("Evidence read stopped.");}}>Stop read</button>:null}
        </div>
      </form>
      {busy ? <p role="status">Reading authorised evidence…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {result ? <FacilityAgentAnswer answer={result.answer} question={result.question} /> : null}
      {results.length > 1 ? <details><summary>Previous facility investigations · {results.length-1}</summary>
        {results.slice(0,-1).reverse().map((entry,index)=><details key={entry.answer.generatedAt+":"+index}>
          <summary>{entry.question}</summary><FacilityAgentAnswer answer={entry.answer} question={entry.question}/>
        </details>)}</details> : null}
      <small>Session only · up to six investigations for this facility. Changing facility or signing out clears them.</small>
      </>}
    <ShadowMonitoringPanel selectedFacilityId={result?.answer.facilityId ?? null}
      assessment={baseline && result?.answer.facilityId === baseline.request.facility.facility_id ? baseline : null}
      verifiedMetadata={null} />
  </section>;
}
