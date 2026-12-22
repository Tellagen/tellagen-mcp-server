/**
 * The fields of a result that only a screen reads. A model may leave them out;
 * they are filled here before the result is sent. Nothing that is a judgment
 * or a measured number is filled: Tellagen works out the tone, the eyebrow and
 * the signals checked itself.
 */

type Record_ = Record<string, unknown>;

const isRecord = (value: unknown): value is Record_ => typeof value === "object" && value !== null && !Array.isArray(value);

export function withResultDefaults(summary: unknown): unknown {
  if (!isRecord(summary)) return summary;
  const conclusion = isRecord(summary.conclusion) ? summary.conclusion : {};
  const assessment = isRecord(summary.assessment) ? summary.assessment : {};
  // The cause has a short name only when the run says it found one.
  const found = assessment.diagnosis_state === "confirmed" || assessment.diagnosis_state === "likely";
  const out: Record_ = {
    ...summary,
    likely_cause_label: summary.likely_cause_label ?? (found ? (conclusion.sentence ?? "") : ""),
    takeaways: (Array.isArray(summary.takeaways) ? summary.takeaways : []).map((takeaway, index) =>
      isRecord(takeaway) ? { id: `t${index + 1}`, ...takeaway } : takeaway,
    ),
  };
  if (isRecord(summary.customer_impact)) {
    out.customer_impact = { verified: false, label: "", ...summary.customer_impact };
  }
  return out;
}
