/**
 * Whether a SQL text only reads, so a call to a "run any SQL" tool can go ahead without asking.
 *
 * This is a careful tokenizer, not a parser for one dialect: the same text goes to Postgres,
 * ClickHouse, MySQL, and others. It says yes only when it is sure, and anything unclear asks the
 * user as before:
 * - Every statement starts with SELECT, WITH, SHOW, EXPLAIN, DESCRIBE, VALUES, or TABLE.
 * - No word that writes or locks appears anywhere outside a string or quoted name (`WITH x AS (DELETE …)`, `SELECT … INTO`, `FOR UPDATE`, `EXPLAIN ANALYZE`).
 * - Every function called is on a list of functions known to only compute a value. A function the
 *   list doesn't know (a user's own, `pg_terminate_backend`, `nextval`, `dblink`) could do anything.
 * - Text the dialects read differently is refused: a backslash in a string, `$$` quoting, nested or
 *   executable (`/*!`) comments.
 */

export type SqlVerdict = { reads: true } | { reads: false; why: string };

const MAX_SQL = 100_000;

const FIRST_WORDS = new Set(["select", "with", "show", "explain", "describe", "desc", "values", "table"]);

/**
 * Words that write or lock inside a statement that starts out reading: a CTE that deletes, SELECT …
 * INTO, FOR UPDATE / FOR SHARE, EXPLAIN ANALYZE (which runs what it explains). Statements that start
 * with any other word (SET, COPY, CALL, BEGIN, …) are already refused by their first word, so
 * columns named start, end, or comment don't trip this.
 */
const DENIED = new Set(["insert", "update", "delete", "merge", "upsert", "into", "analyze", "analyse", "share", "drop", "alter", "create", "truncate", "grant", "revoke", "copy", "outfile", "dumpfile"]);

/** Words that may stand before "(" without being a function call. */
const PAREN_WORDS = new Set([
	"select", "from", "join", "on", "using", "where", "and", "or", "not", "in", "exists", "any", "all", "some", "as", "with", "values", "over",
	"filter", "within", "group", "by", "partition", "order", "having", "union", "intersect", "except", "lateral", "case", "when", "then", "else",
	"between", "is", "like", "ilike", "array", "row", "recursive", "window", "range", "rows", "limit", "offset", "explain", "distinct", "similar",
	"to", "returning", "tuple", "materialized", "cube", "rollup", "grouping", "sets", "is",
]);

/** Functions that only compute a value from their arguments (Postgres, ClickHouse, MySQL). */
const PURE_FUNCTIONS = new Set(
	`
abs acos asin atan atan2 avg bit_and bit_or bit_xor bit_length bool_and bool_or btrim cbrt ceil ceiling char_length character_length chr
coalesce concat concat_ws corr cos cot count covar_pop covar_samp cume_dist current_date current_time current_timestamp date_part date_trunc
date_bin degrees dense_rank div encode decode every exp extract first_value floor format greatest initcap lag last_value lead least left
length ln localtime localtimestamp log log10 lower lpad ltrim max md5 min mod now nth_value ntile nullif octet_length overlay percent_rank
percentile_cont percentile_disc pi position power radians random rank regexp_match regexp_matches regexp_replace regexp_split_to_array
regexp_split_to_table regexp_like regexp_count regexp_substr regexp_instr repeat replace reverse right round row_number rpad rtrim sign sin
split_part sqrt starts_with stddev stddev_pop stddev_samp string_agg strpos substr substring sum tan to_char to_date to_hex to_number
to_timestamp translate trim trunc upper var_pop var_samp variance width_bucket array_agg array_length array_position array_positions
array_remove array_replace array_to_string array_cat array_append array_prepend array_dims array_lower array_upper cardinality unnest
string_to_array generate_series age clock_timestamp statement_timestamp transaction_timestamp timeofday make_date make_time make_timestamp
make_timestamptz make_interval justify_days justify_hours justify_interval isfinite date_add date_sub date_diff datediff dateadd interval
json_agg jsonb_agg json_object_agg jsonb_object_agg json_build_object jsonb_build_object json_build_array jsonb_build_array to_json to_jsonb
json_array_length jsonb_array_length json_each jsonb_each json_each_text jsonb_each_text json_extract_path jsonb_extract_path
json_extract_path_text jsonb_extract_path_text json_object_keys jsonb_object_keys json_array_elements jsonb_array_elements
json_array_elements_text jsonb_array_elements_text json_typeof jsonb_typeof jsonb_pretty jsonb_strip_nulls json_strip_nulls jsonb_set
jsonb_insert jsonb_path_query jsonb_path_query_array jsonb_path_query_first jsonb_path_exists jsonb_path_match row_to_json json_populate_record
jsonb_populate_record json_to_record jsonb_to_record json_to_recordset jsonb_to_recordset cast convert try_cast safe_cast nvl ifnull if
iif isnull length_in_bytes char_length uuid_generate_v4 gen_random_uuid sha256 sha224 sha384 sha512 digest hashtext quote_ident quote_literal
quote_nullable split string_split left right instr locate lcase ucase mid space ascii unicode char hex unhex bin oct conv
date_format str_to_date from_unixtime unix_timestamp timestampdiff timestampadd curdate curtime sysdate utc_timestamp utc_date
dayofweek dayofmonth dayofyear weekday week weekofyear month monthname year quarter day dayname hour minute second microsecond last_day
pg_size_pretty pg_total_relation_size pg_relation_size pg_table_size pg_indexes_size pg_database_size pg_column_size pg_typeof format_type
obj_description col_description has_table_privilege has_schema_privilege has_column_privilege current_schema current_schemas current_user
current_database version session_user user inet_client_addr bool int int2 int4 int8 float4 float8 numeric text varchar timestamp timestamptz
date time timetz uuid
toDate toDateTime toDateTime64 toString toInt8 toInt16 toInt32 toInt64 toUInt8 toUInt16 toUInt32 toUInt64 toFloat32 toFloat64 toDecimal32
toDecimal64 toDecimal128 toStartOfMinute toStartOfFiveMinutes toStartOfFiveMinute toStartOfTenMinutes toStartOfFifteenMinutes toStartOfHour
toStartOfDay toStartOfWeek toStartOfMonth toStartOfQuarter toStartOfYear toStartOfInterval toMonday toYear toMonth toDayOfMonth toDayOfWeek
toHour toMinute toSecond toUnixTimestamp toYYYYMM toYYYYMMDD toTypeName toUUID toIntervalSecond toIntervalMinute toIntervalHour toIntervalDay
toIntervalWeek toIntervalMonth toIntervalYear fromUnixTimestamp formatDateTime parseDateTimeBestEffort parseDateTimeBestEffortOrNull
parseDateTime64BestEffort dateDiff dateAdd dateSub addDays addHours addMinutes addSeconds addWeeks addMonths subtractDays subtractHours
subtractMinutes subtractSeconds subtractWeeks subtractMonths today yesterday uniq uniqExact uniqCombined uniqHLL12 any anyLast anyHeavy argMin
argMax groupArray groupUniqArray groupArraySample topK quantile quantiles quantileExact quantileTiming quantileTDigest median medianExact
countDistinct sumMap minMap maxMap length empty notEmpty lengthUTF8 lowerUTF8 upperUTF8 substringUTF8 positionCaseInsensitive match
extractAll extractAllGroups like notLike ilike multiSearchAny multiMatchAny replaceAll replaceOne replaceRegexpAll replaceRegexpOne
splitByChar splitByString splitByRegexp arrayJoin arrayMap arrayFilter arrayExists arrayAll arrayCount arraySum arrayAvg arrayMin arrayMax
arraySort arrayReverseSort arrayDistinct arrayUniq arrayElement arrayConcat arraySlice arrayFirst arrayLast arrayEnumerate has hasAll hasAny
indexOf range tuple tupleElement untuple map mapKeys mapValues mapContains JSONExtract JSONExtractString JSONExtractInt JSONExtractUInt
JSONExtractFloat JSONExtractBool JSONExtractRaw JSONExtractArrayRaw JSONExtractKeys JSONExtractKeysAndValues JSONHas JSONLength JSONType
visitParamExtractString simpleJSONExtractString isNull isNotNull ifNull nullIf assumeNotNull toNullable multiIf round roundDown floor ceil
intDiv modulo plus minus multiply divide negate least greatest exp log log2 sqrt pow intExp2 bitAnd bitOr bitXor cityHash64 sipHash64 MD5
SHA256 xxHash64 murmurHash3_64 hex unhex base64Encode base64Decode concat format trimBoth trimLeft trimRight leftPad rightPad startsWith
endsWith position countEqual countSubstrings now64 timeSlot timeSlots runningDifference neighbor rowNumberInAllBlocks quantileIf
`
		.split(/\s+/)
		.filter(Boolean)
		.map((name) => name.toLowerCase()),
);

/** ClickHouse aggregate combinators: countIf, sumIf, uniqMerge, quantileState, avgOrNull, … */
const COMBINATOR = /(if|array|merge|state|ornull|ordefault|distinct|foreach|resample)$/;

type Token = { kind: "word"; text: string } | { kind: "quoted" } | { kind: "punct"; text: string } | { kind: "other" };

/** The text's tokens, or why it can't be read with certainty. */
function tokenize(sql: string): Token[] | string {
	const tokens: Token[] = [];
	let i = 0;
	while (i < sql.length) {
		const c = sql[i] as string;
		const next = sql[i + 1];
		if (/\s/.test(c)) {
			i++;
		} else if (c === "-" && next === "-") {
			const end = sql.indexOf("\n", i);
			i = end === -1 ? sql.length : end + 1;
		} else if (c === "/" && next === "*") {
			const end = sql.indexOf("*/", i + 2);
			if (end === -1) return "a comment is never closed";
			const body = sql.slice(i + 2, end);
			// Postgres nests comments and MySQL doesn't; MySQL runs /*! … */ as code.
			if (body.includes("/*")) return "it has a comment inside a comment";
			if (body.startsWith("!")) return "it has an executable comment (/*! … */)";
			i = end + 2;
		} else if (c === "'") {
			let j = i + 1;
			for (;;) {
				if (j >= sql.length) return "a string is never closed";
				const d = sql[j];
				// Backslashes escape quotes in MySQL and ClickHouse but not in Postgres: the end of the string is unclear.
				if (d === "\\") return "a string has a backslash, which databases read differently";
				if (d === "'") {
					if (sql[j + 1] === "'") {
						j += 2;
						continue;
					}
					break;
				}
				j++;
			}
			tokens.push({ kind: "quoted" });
			i = j + 1;
		} else if (c === '"' || c === "`") {
			let j = i + 1;
			for (;;) {
				if (j >= sql.length) return "a quoted name is never closed";
				if (sql[j] === "\\") return "a quoted name has a backslash, which databases read differently";
				if (sql[j] === c) {
					if (sql[j + 1] === c) {
						j += 2;
						continue;
					}
					break;
				}
				j++;
			}
			// A quoted name before "(" is a function call the list can't vouch for.
			tokens.push({ kind: "quoted" });
			i = j + 1;
		} else if (c === "$" && /[A-Za-z_$]/.test(next ?? "")) {
			return "it uses $-quoting, which hides code";
		} else if (/[A-Za-z_]/.test(c)) {
			let j = i + 1;
			while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j] as string)) j++;
			tokens.push({ kind: "word", text: sql.slice(i, j).toLowerCase() });
			i = j;
		} else if (c === "(" || c === ")" || c === ";" || c === "." || c === ",") {
			tokens.push({ kind: "punct", text: c });
			i++;
		} else {
			tokens.push({ kind: "other" });
			i++;
		}
	}
	return tokens;
}

export function sqlOnlyReads(sql: string): SqlVerdict {
	if (sql.length > MAX_SQL) return { reads: false, why: "it is too long to check" };
	const tokens = tokenize(sql);
	if (typeof tokens === "string") return { reads: false, why: tokens };
	let statements = 0;
	let start = true;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] as Token;
		if (token.kind === "punct" && token.text === ";") {
			start = true;
			continue;
		}
		if (start) {
			start = false;
			statements++;
			if (token.kind !== "word" || !FIRST_WORDS.has(token.text)) return { reads: false, why: "a statement doesn't start with SELECT, WITH, SHOW, EXPLAIN, DESCRIBE, or VALUES" };
		}
		const after = tokens[i + 1];
		const called = after?.kind === "punct" && after.text === "(";
		if (token.kind === "quoted" && called) return { reads: false, why: "it calls a function by a quoted name" };
		if (token.kind !== "word") continue;
		const before = tokens[i - 1];
		// A column or table after a dot (t.update, x.set) is a name, not a command.
		const qualified = before?.kind === "punct" && before.text === ".";
		if (DENIED.has(token.text) && !qualified) return { reads: false, why: `it uses ${token.text.toUpperCase()}` };
		if (!called) continue;
		if (qualified) {
			const schema = tokens[i - 2];
			if (!(schema?.kind === "word" && schema.text === "pg_catalog" && PURE_FUNCTIONS.has(token.text))) return { reads: false, why: `it calls ${token.text}(), which Plugboard doesn't know to be read-only` };
			continue;
		}
		if (PAREN_WORDS.has(token.text) || PURE_FUNCTIONS.has(token.text)) continue;
		const base = token.text.replace(COMBINATOR, "");
		if (base !== token.text && PURE_FUNCTIONS.has(base)) continue;
		return { reads: false, why: `it calls ${token.text}(), which Plugboard doesn't know to be read-only` };
	}
	if (statements === 0) return { reads: false, why: "there is no statement" };
	return { reads: true };
}
