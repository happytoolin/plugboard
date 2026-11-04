/**
 * Whether a field, header, variable, or flag name looks like it holds a secret. One list for every
 * place that hides or refuses values by name (traces, imports, plain-text secrets in the config,
 * agents' settings), so a name counts as secret everywhere or nowhere.
 */
const SECRET_WORDS = /authorization|auth(?!or)|token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|cookie|credential|session|bearer/i;

export function looksSecret(name: string): boolean {
	// "key" alone or as the last word (stripe_key, x-key, stripeKey), but not inside a word (monkey).
	return SECRET_WORDS.test(name) || /(^|[-_.\s])key$/i.test(name) || /[a-z0-9]Key$/.test(name);
}
