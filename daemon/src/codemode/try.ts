/**
 * Code mode experiments, off unless PLUG_CODEMODE_TRY names them (comma-separated). For evals: the same
 * tree serves the baseline and each variant, so nothing else differs (evals/README.md).
 *
 * - unwrap: a result that wraps JSON in marked text (Supabase's untrusted-data, Datadog's JSON_DATA) reaches
 *   scripts as that JSON. Not on by default: scripts and hooks written for the text would get rows instead.
 */
export type Experiment = "unwrap";

const on = new Set((process.env.PLUG_CODEMODE_TRY ?? "").split(",").map((name) => name.trim()).filter(Boolean));

export function trying(name: Experiment): boolean {
	return on.has(name);
}
