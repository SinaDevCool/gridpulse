import { publicMilpEnabled } from "@/lib/public-milp-session";
import type { CalculationCapabilities } from "./reviewed-agent-calculation";

/** Qualification is deployment-owned and explicit; generic API health and agent claims never enable it. */
export function qualifiedPrivateCalculationCapabilities(): CalculationCapabilities {
  if (publicMilpEnabled() || import.meta.env.VITE_AGENT_PRIVATE_CALCULATIONS_ENABLED !== "true")
    return { privateAccess: false };
  const supportedJobTypes = String(import.meta.env.VITE_AGENT_PRIVATE_JOB_TYPES ?? "").split(",").map(value => value.trim()).filter(Boolean);
  const supportedRequestSchemas = String(import.meta.env.VITE_AGENT_PRIVATE_REQUEST_SCHEMAS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  return { privateAccess: true, experiment: supportedJobTypes.includes("facility_historical_replay"),
    accounting: supportedJobTypes.includes("facility_historical_replay"), uncertainty: supportedJobTypes.includes("facility_uncertainty"),
    chronological_shadow: supportedJobTypes.includes("rolling_facility_plan"), supportedJobTypes, supportedRequestSchemas };
}
