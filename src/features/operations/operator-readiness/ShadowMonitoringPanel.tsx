import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { fetchOperationsWorkspace } from "@/lib/operations-api";
import { loadAnalyticsJob } from "@/lib/analytics-api";
import { publicMilpEnabled } from "@/lib/public-milp-session";
import {
  loadPrivateShadow,
  loadPrivateShadowFromJob,
  type VerifiedShadowMetadata,
  preparePrivateShadow,
  type ShadowMonitoringInput,
} from "./monitor-loader";

const getVerifiedUser = async () => {
  const { data, error } = await supabase.auth.getUser();
  return error ? null : data.user;
};
export function ShadowMonitoringPanel(input: ShadowMonitoringInput) {
  const plan = preparePrivateShadow(input);
  const candidate = input.assessment;
  const privateJobPath =
    !!input.selectedFacilityId &&
    !!candidate &&
    candidate.request.facility.facility_id === input.selectedFacilityId &&
    !publicMilpEnabled();
  if (!plan && !privateJobPath)
    return (
      <section aria-label="Shadow monitoring">
        <h3>Shadow monitoring</h3>
        <p>
          Unavailable until a private facility assessment has a matching accepted model fingerprint,
          verified issue time and explicit meter interval convention. No live dispatch or connector
          activity.
        </p>
      </section>
    );
  return (
    <PrivateShadow
      key={`${input.selectedFacilityId}:${candidate?.projected.identity.resultFingerprint}:${plan?.issuedAt ?? "job"}:${plan?.eventConvention ?? "confirm"}`}
      input={input}
      verified={!!plan}
    />
  );
}
function PrivateShadow({ input, verified }: { input: ShadowMonitoringInput; verified: boolean }) {
  const [jobId, setJobId] = useState("");
  const [convention, setConvention] = useState<VerifiedShadowMetadata["eventConvention"] | "">("");
  const [confirmed, setConfirmed] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof loadPrivateShadow>> | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const sequence = useRef(0);
  useEffect(
    () => () => {
      sequence.current++;
    },
    [],
  );
  useEffect(() => {
    // Local session observation only after a user-initiated evidence load.
    if (!result) return;
    const subscription = supabase.auth.onAuthStateChange((_event, session) => {
      if (
        !session ||
        session.user.id !== result.ownerId ||
        session.user.is_anonymous !== false ||
        session.user.role !== "authenticated"
      ) {
        sequence.current++;
        setResult(null);
        setLoading(false);
        setNotice("Private session changed; evidence discarded.");
      }
    });
    return () => subscription.data.subscription.unsubscribe();
  }, [result]);
  async function check() {
    const token = ++sequence.current;
    setLoading(true);
    setResult(null);
    setNotice("");
    try {
      const deps = { getVerifiedUser, loadWorkspace: fetchOperationsWorkspace };
      const data = verified
        ? await loadPrivateShadow(input, deps)
        : !publicMilpEnabled() && confirmed && convention
          ? await loadPrivateShadowFromJob(input, jobId.trim(), convention, {
              ...deps,
              loadOwnedJob: loadAnalyticsJob,
            })
          : (() => {
              throw new Error("Private job and confirmed interval convention required.");
            })();
      if (sequence.current === token) setResult(data);
    } catch {
      if (sequence.current === token)
        setNotice(
          "Private shadow evidence unavailable. Verify access, accepted plan metadata and workspace data.",
        );
    } finally {
      if (sequence.current === token) setLoading(false);
    }
  }
  const report = result?.report;
  const show = (value: number | null, unit: string) =>
    value === null ? "Unavailable" : `${value} ${unit}`;
  return (
    <section aria-label="Shadow monitoring" className="space-y-3">
      <h3>Shadow monitoring · read-only</h3>
      <p>
        Compare the accepted model with completed, observed quarter-hour meter intervals. Refresh
        once when needed; no background polling.
      </p>
      {!verified && (
        <fieldset disabled={loading} className="space-y-2">
          <legend>Confirm private plan and meter timestamps</legend>
          <p>
            Use a matching owned completed job. Its server completion time establishes earliest
            availability, not approval or dispatch. Public-visitor jobs are excluded.
          </p>
          <label>
            Owned completed job ID{" "}
            <input
              value={jobId}
              onChange={(event) => {
                setJobId(event.target.value);
                setConfirmed(false);
                setResult(null);
              }}
            />
          </label>
          <label>
            Meter timestamp convention{" "}
            <select
              value={convention}
              onChange={(event) => {
                const value = event.target.value;
                setConvention(value === "interval_start" || value === "interval_end" ? value : "");
                setConfirmed(false);
                setResult(null);
              }}
            >
              <option value="">Select verified convention</option>
              <option value="interval_start">Interval start</option>
              <option value="interval_end">Interval end</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => {
                setConfirmed(event.target.checked);
                setResult(null);
              }}
            />{" "}
            I verified this meter timestamp convention against the connector specification.
          </label>
        </fieldset>
      )}
      <button
        type="button"
        disabled={loading || (!verified && (!confirmed || !convention || !jobId.trim()))}
        onClick={() => void check()}
      >
        {loading ? "Checking private evidence…" : "Check shadow evidence"}
      </button>
      {notice && <p role="status">{notice}</p>}
      {report && (
        <div role="status">
          <p>Evidence cutoff: {report.assessedAt}</p>
          <dl>
            <dt>Completed intervals with comparable actuals</dt>
            <dd>
              {report.metrics.comparedIntervals} / {report.metrics.completedIntervals}
            </dd>
            <dt>Evidence quality</dt>
            <dd>{report.quality?.status ?? "Unavailable"}</dd>
            <dt>Unusable connectors</dt>
            <dd>
              {report.sourceResults.filter((source) => !source.usable).length} /{" "}
              {report.sourceResults.length}
            </dd>
            <dt>Mean absolute import deviation</dt>
            <dd>{show(report.metrics.maeMw, "MW")}</dd>
            <dt>Signed import deviation</dt>
            <dd>{show(report.metrics.signedDeviationMwh, "MWh")}</dd>
            <dt>Observed target / submitted-model-limit exceedances</dt>
            <dd>
              {report.metrics.comparedIntervals
                ? `${report.metrics.targetExceedances} / ${report.metrics.limitExceedances}`
                : "Unavailable"}
            </dd>
          </dl>
          <h4>
            Handover:{" "}
            {report.handover.status === "review_required"
              ? "Review required"
              : "No alert in compared samples"}
          </h4>
          {report.alerts.length ? (
            <ul>
              {report.alerts.map((alert) => (
                <li key={alert.key}>
                  <strong>{alert.severity}: </strong>
                  {alert.reason} {alert.nextStep}
                </li>
              ))}
            </ul>
          ) : (
            <p>No current alert in the available evidence. This does not certify safe operation.</p>
          )}
          <p>{report.handover.boundary}</p>
          <p>
            Alert history is not persisted by this panel. Resolve earlier alerts in the approved
            operator workflow.
          </p>
        </div>
      )}
    </section>
  );
}
