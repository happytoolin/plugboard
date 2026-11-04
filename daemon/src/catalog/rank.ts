/**
 * Reranks full-text hits the way an agent means a query. BM25 over OR'd prefix terms finds the
 * candidates but ranks them poorly: "issue" prefix-matches "issuer", plurals miss ("issues" is not a
 * prefix of "issue"), a tool matching one word many times beats one matching every word, and servers
 * name the same action differently (Linear creates with save_issue).
 *
 * Each query word scores by where it matches (name, server, parameters, description) and how (the
 * same word, a plural, a synonym, a prefix). A tool's score is how much of the query it covers, then
 * how much of its own name the query explains (list_projects over list_access_group_projects), with
 * BM25 breaking ties.
 */

/** Words that say nothing about which tool: dropped unless the query has nothing else. */
const STOP = new Set(["a", "an", "the", "to", "of", "on", "in", "for", "by", "i", "is", "are", "am", "all", "any", "with", "from", "and", "or", "our", "we", "us", "it", "this", "that", "be", "do", "does", "can", "how", "what", "which", "there", "right", "now"]);

/** Verbs servers use for the same action. A synonym counts for less than the word itself. */
const SYNONYMS: string[][] = [
	["create", "add", "new", "make", "save", "upsert", "insert", "post"],
	["update", "edit", "modify", "change", "save", "upsert", "set", "patch"],
	["get", "fetch", "retrieve", "read", "show", "view", "lookup", "describe"],
	["delete", "remove", "destroy", "drop"],
	["run", "execute", "exec"],
	["open", "navigate", "visit", "goto", "load"],
	["screenshot", "capture"],
	["latest", "recent", "newest", "last"],
	["me", "my", "whoami", "self", "current", "authenticated"],
];

/** Verbs that change things. A query that asks for none wants to read, so tools named for one rank lower. */
const WRITE_VERBS = new Set(["create", "add", "new", "make", "save", "upsert", "insert", "post", "update", "edit", "modify", "change", "set", "patch", "delete", "remove", "destroy", "drop", "cancel", "retire", "restore", "merge", "submit", "share", "unshare", "mark", "resolve", "assign", "promote", "rollback", "purge", "invalidate", "move", "transfer", "pause", "unpause", "rerequest", "verify", "buy", "renew", "accept", "reject", "approve", "deny", "close", "send", "upload", "prepare", "trigger", "rerun", "dispatch", "star", "unstar", "fork", "follow", "unfollow", "lock", "unlock", "dismiss"]);

/** Verbs that only say "show me": a query without a verb of its own leaves them unexplained no more. */
const GENERIC_VERBS = new Set(["list", "get", "search", "find", "query", "fetch", "retrieve"]);
const SYNONYM_OF = new Map<string, Set<string>>();
for (const group of SYNONYMS) for (const word of group) SYNONYM_OF.set(word, new Set([...(SYNONYM_OF.get(word) ?? []), ...group.filter((w) => w !== word)]));

/** Other words for the same action, for finding candidates. */
export function synonyms(word: string): string[] {
	return [...(SYNONYM_OF.get(word) ?? [])];
}

/** Plural to singular, roughly: "issues" → "issue", "aliases" → "alias", "entities" → "entity". */
export function stem(word: string): string {
	if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
	if (word.length > 4 && /(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
	if (word.length > 3 && word.endsWith("s") && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
	return word;
}

/** The query's words that pick a tool: stop words go, unless that leaves nothing. */
export function queryWords(all: readonly string[]): string[] {
	const kept = [...new Set(all.filter((w) => !STOP.has(w)))];
	return kept.length ? kept : [...new Set(all)];
}

/** How well one query word matches one word of a tool: 1 the same, 0.7 a synonym, 0.6 a prefix. */
function wordMatch(query: string, word: string): number {
	if (word === query) return 1;
	const q = stem(query);
	const w = stem(word);
	if (w === q) return 1;
	if (SYNONYM_OF.get(q)?.has(w) || SYNONYM_OF.get(query)?.has(word)) return 0.7;
	if (q.length >= 3 && word.startsWith(q)) return 0.6;
	// An abbreviation in the tool: "env" for "environment", "repo" for "repository".
	if (word.length >= 3 && q.startsWith(word)) return 0.5;
	return 0;
}

function best(query: string, words: readonly string[]): number {
	let top = 0;
	for (const word of words) {
		const m = wordMatch(query, word);
		if (m > top) top = m;
		if (top === 1) break;
	}
	return top;
}

export interface RankFields {
	name: readonly string[];
	server: readonly string[];
	params: readonly string[];
	description: readonly string[];
}

/** Where a word matches matters: a name says what the tool does; a description mentions much. */
const FIELD_WEIGHT = { name: 1, server: 0.8, params: 0.3, description: 0.4 } as const;

export function rankScore(query: readonly string[], fields: RankFields, bm25: number, topBm25: number): number {
	if (query.length === 0) return 0;
	let covered = 0;
	for (const q of query) {
		const inDescription = best(q, fields.description);
		const top = Math.max(
			best(q, fields.name) * FIELD_WEIGHT.name,
			best(q, fields.server) * FIELD_WEIGHT.server,
			best(q, fields.params) * FIELD_WEIGHT.params,
			inDescription * FIELD_WEIGHT.description,
		);
		// The description saying the very word backs up a weaker match in the name ("Create or update" on save_issue).
		covered += Math.min(1, top + (inDescription === 1 && top < 1 ? 0.25 : 0));
	}
	const coverage = covered / query.length;
	// Of the tool's name, how much the query explains: fewer unexplained words is a tighter fit.
	const bare = !query.some((q) => GENERIC_VERBS.has(q) || SYNONYM_OF.has(q));
	const name = bare ? fields.name.filter((word) => !GENERIC_VERBS.has(word)) : fields.name;
	const explained = name.length ? name.filter((word) => query.some((q) => wordMatch(q, word) > 0)).length / name.length : 0;
	const writes = fields.name.some((word) => WRITE_VERBS.has(word)) && !query.some((q) => WRITE_VERBS.has(q));
	return coverage * 10 + explained * 2 + (topBm25 > 0 ? bm25 / topBm25 : 0) - (writes ? 1.5 : 0);
}
