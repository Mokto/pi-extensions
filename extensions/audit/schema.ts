/**
 * Shared data contract for the audit-lens pipeline.
 *
 * Single source of truth for the finding/synthesis shape. Consumed by:
 *  - lenses/_shared.md (prose description injected into each lens subprocess)
 *  - synthesis-system.md (prose description injected into the synthesis subprocess)
 *  - lens.ts and pipeline.ts (parse lens/synthesis output against this shape)
 * If you change a field here, update lenses/_shared.md and synthesis-system.md's
 * described JSON shape in the same commit — nothing re-derives one from the other.
 */

export type Lens =
	| "correctness"
	| "robustness"
	| "complexity"
	| "security"
	| "consistency"
	| "performance";

export const STANDARD_LENSES: Lens[] = [
	"correctness",
	"robustness",
	"complexity",
	"security",
	"consistency",
	"performance",
];

export const LENS_PREFIX: Record<Lens, string> = {
	correctness: "corr",
	robustness: "rob",
	complexity: "comp",
	security: "sec",
	consistency: "cons",
	performance: "perf",
};

/** Human-readable report label for a finding, e.g. "Complexity 1". */
export const LENS_DISPLAY: Record<Lens, string> = {
	correctness: "Correctness",
	robustness: "Robustness",
	complexity: "Complexity",
	security: "Security",
	consistency: "Consistency",
	performance: "Performance",
};

export function formatFindingLabel(finding: Finding): string {
	const prefix = LENS_PREFIX[finding.lens];
	const num = finding.id.startsWith(`${prefix}-`)
		? finding.id.slice(prefix.length + 1)
		: finding.id;
	return `${LENS_DISPLAY[finding.lens]} ${num}`;
}

export const MAX_FINDINGS_PER_LENS = 10;

export type FindingKind = "issue" | "praise";
export type Severity = "critical" | "major" | "minor";

export interface Finding {
	/** e.g. "sec-1" — prefix from LENS_PREFIX, numbered in the order this lens found them. */
	id: string;
	lens: Lens;
	kind: FindingKind;
	/** Required when kind is "issue". Omitted for "praise". */
	severity?: Severity;
	file: string;
	line?: number;
	/** About six words, the finding's heading in the report. Optional so older or
	 * incomplete lens output still renders with the source location alone. */
	title?: string;
	/** User-facing text, shown in the report as-is. */
	plain: string;
	/** The concrete next step. Issues only. */
	recommendation?: string;
	/** Full reasoning — synthesis needs this to adjudicate, not just the label. */
	detail: string;
	/** True if this finding depends on context outside the diff (a caller's behavior, a
	 * runtime invariant) rather than something verifiable from the diff alone. */
	diffOnly?: boolean;
}

export interface SynthesisContradiction {
	/** id of the other finding this one contradicts. */
	with: string;
	resolution: string;
	plain: string;
}

export interface SynthesisEntry {
	/** Matches a Finding.id from one of the lens outputs. Never invented. */
	id: string;
	verdict: "accepted" | "dismissed" | "contradiction";
	/** Context that changes how to read an accepted finding, or the reason for dismissal. */
	note?: string;
	/** Replaces the lens's recommendation when set. */
	recommendation?: string;
	/** Replaces the lens's severity when the lens misrated it. */
	severity?: Severity;
	contradiction?: SynthesisContradiction;
}

export interface NonObvious {
	file: string;
	line?: number;
	plain: string;
}

export interface SynthesisOutput {
	/** One entry per Finding across all lens outputs (issue and praise alike). */
	entries: SynthesisEntry[];
	/** Worth deliberately understanding before calling the work done. No lens counterpart —
	 * exempt from the completeness check. */
	nonObvious: NonObvious[];
}
