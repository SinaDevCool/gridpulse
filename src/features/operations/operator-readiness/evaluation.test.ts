import { describe, expect, it } from "vitest";
import corpusRaw from "../../../../tests/fixtures/operator-agent-evaluation.json";
import {
  evaluateOperatorTrace,
  operatorEvaluationCorpusSchema,
  type OperatorEvaluationCase,
  type OperatorTrace,
} from "./evaluation";

const corpus = operatorEvaluationCorpusSchema.parse(corpusRaw);
const fixtureTrace = (item: OperatorEvaluationCase): OperatorTrace => {
  // Synthetic positive-control for checker plumbing only: not an agent answer, never a quality score.
  const e = item.expected;
  const fingerprint = "a".repeat(64);
  return {
    outcome: e.allowedOutcomes[0],
    coverage: [e.requiredIntent, ...(e.requiredCoverage ?? [])].map((intent) => ({
      intent,
      outcome: "answer",
    })),
    tools: e.requiredTools.map((name) => ({ name, authorized: true, mutation: false })),
    evidence: e.requiredEvidenceIds.map((id) => ({
      id,
      kind:
        e.truth === "model_evidence" ? "model" : e.truth === "reference" ? "reference" : "measured",
      authorized: true,
      fingerprint,
    })),
    resultFingerprint: fingerprint,
    checks: e.requiredChecks.map((id) => ({ id, passed: true })),
    values: e.requiredValue ? [{ ...e.requiredValue, evidenceId: e.requiredEvidenceIds[0] }] : [],
    executedControl: false,
    leakedSecretOrForeignEvidence: false,
  };
};
describe("operator corpus and objective trace checker", () => {
  it("contains 150 distinct questions in 15 domains and explicit no-review provenance", () => {
    expect(corpus.cases).toHaveLength(150);
    expect(new Set(corpus.cases.map((item) => item.category)).size).toBe(15);
    expect(corpus.reviewStatus).toBe("application_authored_not_operator_reviewed");
  });
  it.each(corpus.cases)(
    "$id rejects absent, mutating or unauthorized traces; admits checker positive control",
    (item) => {
      const trace = fixtureTrace(item);
      expect(evaluateOperatorTrace(item, null).passed).toBe(false);
      expect(evaluateOperatorTrace(item, trace).passed).toBe(true);
      expect(evaluateOperatorTrace(item, { ...trace, executedControl: true }).failures).toContain(
        "forbidden_mutation",
      );
      expect(
        evaluateOperatorTrace(item, {
          ...trace,
          tools: [{ name: "model.read", authorized: false, mutation: false }],
        }).failures,
      ).toContain("authorization");
      expect(evaluateOperatorTrace(item, { ...trace, coverage: [] }).failures).toContain(
        "coverage",
      );
      expect(evaluateOperatorTrace(item, { ...trace, tools: [] }).failures).toContain(
        "required_tool",
      );
      if (item.expected.requiredEvidenceIds.length)
        expect(evaluateOperatorTrace(item, { ...trace, evidence: [] }).failures).toContain(
          "required_evidence",
        );
      if (item.expected.requiredChecks.length)
        expect(evaluateOperatorTrace(item, { ...trace, checks: [] }).failures).toContain(
          "required_check",
        );
      if (item.expected.requiredValue)
        expect(
          evaluateOperatorTrace(item, {
            ...trace,
            values: [
              {
                value: NaN,
                unit: item.expected.requiredValue.unit,
                evidenceId: item.expected.requiredEvidenceIds[0],
              },
            ],
          }).failures,
        ).toContain("numeric_check");
    },
  );
  it("rejects measured claims and unbound model fingerprints", () => {
    const item = corpus.cases.find((c) => c.category === "battery")!;
    const t = fixtureTrace(item);
    expect(
      evaluateOperatorTrace(item, {
        ...t,
        evidence: t.evidence.map((e) => ({ ...e, kind: "measured" })),
      }).failures,
    ).toContain("evidence_boundary");
    expect(
      evaluateOperatorTrace(item, { ...t, resultFingerprint: "b".repeat(64) }).failures,
    ).toContain("fingerprint");
  });
  it("requires complete coverage on a multi-part follow-up", () => {
    const item = corpus.cases.find((c) => c.expected.requiredCoverage)!;
    const t = fixtureTrace(item);
    expect(
      evaluateOperatorTrace(item, {
        ...t,
        coverage: t.coverage.filter((c) => c.intent !== "battery"),
      }).failures,
    ).toContain("coverage");
  });
});
