/**
 * Model-year notes built only from NHTSA counts we looked up. There are no per-make or per-model rules here:
 * a note either comes from a source or it does not exist. Not a paid history report. Unknown stays unknown.
 */

export type KnownIssueNote = {
  text: string;
  source: string;
};

export function knownModelYearIssues(input: {
  year: number | null;
  make: string | null;
  model: string | null;
  complaintCount?: number | null;
  recallCount?: number | null;
}): KnownIssueNote[] {
  const notes: KnownIssueNote[] = [];
  if (typeof input.recallCount === "number" && input.recallCount > 0) {
    notes.push({
      text: `NHTSA lists ${input.recallCount} model-year recall campaign${input.recallCount === 1 ? "" : "s"} for this year, make, and model. That is not proof this VIN is unrepaired.`,
      source: "nhtsa-recalls",
    });
  }
  if (typeof input.complaintCount === "number" && input.complaintCount > 0) {
    notes.push({
      text: `NHTSA has ${input.complaintCount} owner complaint${input.complaintCount === 1 ? "" : "s"} for this year, make, and model. Complaints are allegations, not verified defects on this VIN.`,
      source: "nhtsa-complaints",
    });
  }
  if (notes.length === 0) {
    notes.push({
      text: "NHTSA recall and complaint counts were not available for this year, make, and model. That is unknown — not a clean bill of health.",
      source: "unknown",
    });
  }
  return notes;
}
