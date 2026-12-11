/* Decision Studio front end: a vanilla ES module with no build step and no external requests.
 *
 * Page flow (spec section 7): GET /api/config and /api/health on load; on submit, in open mode
 * POST /api/candidates first, then POST /api/decide, then /api/rationale and /api/testing in parallel
 * with the signed run_token. Each section fills its own reserved slot as its response arrives. "Cite evidence"
 * (under a rationale, when /api/config says evidence.enabled) POSTs /api/evidence with the same request and run
 * token plus the shown rationale (rationale_text, rationale_attempt): the server searches PubMed with sanitised
 * queries, re-ranks the abstracts and returns the model's revision of that rationale with "[1]" / "[2,3]" citations,
 * the reference list (study type, year) and the original text it revised ("Show changes" diffs the two); the page
 * never contacts PubMed itself (each reference only gets a link built from its PMID).
 *
 * Privacy: clinical data (case, question, options, results, rationale, suggestions, run tokens) lives
 * only in this module's memory. localStorage holds UI preferences only (PREF_KEYS). Nothing is written
 * to the console. All requests are same-origin JSON to /api/*. Text is rendered with textContent only.
 *
 * CSP (style-src 'self'): dynamic values are set through the CSSOM (el.style.*), never style="".
 *
 * Static demo build: DEMO_BUILD (below) is switched on by the demo build, which loads demo-mock.js first; the seven
 * API calls are then answered in the browser by that simulated backend and nothing is fetched. Off (the studio's
 * own page), every call goes to the studio server. A demo build that ships recorded outputs (demo-recorded.json)
 * replays the model's real responses for the sample questions: those runs carry backend 'recorded' and are labelled
 * "Recorded output of <model>"; every other run is simulated and labelled so (/api/config's demo_recording says a
 * recording is loaded; without one the demo behaves exactly as before).
 */

// ===========================================================================
// Pure helpers (exported; importable without a DOM, e.g. by node in tests)
// ===========================================================================

/** Display formatting rule (mirrors the server's display rule exactly).
 *  p >= 0.10: integer, half up (">99%" if it rounds to 100 while p < 1); 0.001 <= p < 0.10: one
 *  decimal, half up; p < 0.001: "<0.1%"; p == 1: "100%". Values are cut to 12 significant digits
 *  before rounding so binary noise does not decide a tie (0.995 -> 99.5 -> ">99%"). */
function halfUp12(v) { return Math.round(Number(v.toPrecision(12))); }

export function fmtPct(p) {
  const x = Number(p);
  if (!Number.isFinite(x)) return '—';
  if (x >= 1) return '100%';
  if (x >= 0.1) {
    const n = halfUp12(x * 100);
    return n >= 100 ? '>99%' : `${n}%`;
  }
  if (x >= 0.001) {
    const t = halfUp12(x * 1000);
    return `${Math.floor(t / 10)}.${t % 10}%`;
  }
  return '<0.1%';
}

/** Confidence display rule (mirrors the server's confidence display exactly): one decimal, half up
 *  ("62.5%"); exactly 0 / 1 -> "0%" / "100%"; a value that would round to 0.0 / 100.0 without being
 *  exactly 0 / 1 -> "<0.1%" / ">99.9%". */
export function fmtConf(c) {
  const x = Number(c);
  if (!Number.isFinite(x)) return '—';
  if (x >= 1) return '100%';
  if (x <= 0) return '0%';
  const t = halfUp12(x * 1000);
  if (t >= 1000) return '>99.9%';
  if (t <= 0) return '<0.1%';
  return `${Math.floor(t / 10)}.${t % 10}%`;
}

/** Value band of a testing suggestion: a visible word plus a 3-dot level (●●● / ●●○ / ●○○), so the band
 *  never rests on colour alone. Unknown or missing -> "Not rated" with no filled dot. */
export const BANDS = Object.freeze({
  high: Object.freeze({ key: 'high', label: 'High', dots: 3 }),
  medium: Object.freeze({ key: 'medium', label: 'Medium', dots: 2 }),
  low: Object.freeze({ key: 'low', label: 'Low', dots: 1 }),
});
const NO_BAND = Object.freeze({ key: 'none', label: 'Not rated', dots: 0 });
export function bandView(band) {
  return Object.prototype.hasOwnProperty.call(BANDS, band) ? BANDS[band] : NO_BAND;
}

/** "●●○" for a band (text form of the dot level, used in copied results). */
export function bandDots(band) {
  const n = bandView(band).dots;
  return '●'.repeat(n) + '○'.repeat(3 - n);
}

/** "72%" -> "72 percent", ">99%" -> "more than 99 percent", "<0.1%" -> "less than 0.1 percent". */
export function pctSpeech(display) {
  const s = String(display || '');
  const n = s.replace(/[<>%\s]/g, '');
  if (s.startsWith('>')) return `more than ${n} percent`;
  if (s.startsWith('<')) return `less than ${n} percent`;
  return `${n} percent`;
}

/** Loose text key used to recognise Yes/No options. */
export function normText(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function isYesNo(texts) {
  if (!Array.isArray(texts) || texts.length !== 2) return false;
  const k = texts.map(normText).sort();
  return k[0] === 'no' && k[1] === 'yes';
}

/** Margin between two unrounded probabilities, in percentage points. */
export function marginPoints(diff, percentage = false) {
  const d = Math.max(0, Number(diff) || 0) * 100;
  const unit = (one) => (percentage ? (one ? 'percentage point' : 'percentage points') : (one ? 'point' : 'points'));
  if (d < 1) return `less than 1 ${unit(true)}`;
  const n = halfUp12(d);
  // never "100": the probabilities themselves display ">99%", so the margin cannot honestly read as 100
  if (n >= 100) return `more than 99 ${unit(false)}`;
  return n === 1 ? `1 ${unit(true)}` : `${n} ${unit(false)}`;
}

/** Mirrors the server's option normalization: NFKC, casefold, punctuation to spaces, whitespace
 *  collapsed, a leading a/an/the dropped. The server uses it to detect duplicate options. */
export function normalizeOption(s) {
  const t = String(s || '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]|_/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.replace(/^(?:a|an|the)\s+/, '');
}

/** Strips "A." / "1)" / "-" style markers from a pasted option line. */
export function stripListMarker(line) {
  return String(line || '').replace(/^\s*(?:[A-Za-z][.)]|\d{1,2}[.)]|[-*•–])\s+/, '').trim();
}

/** Length in code points (matches Python's len()). */
export function cpLen(s) {
  let n = 0;
  for (const _ of String(s || '')) n += 1;
  return n;
}

/** True when the displayed percentages do not add up to exactly 100. */
export function needsRoundingNote(displays) {
  let sum = 0;
  for (const d of displays) {
    const s = String(d);
    if (/[<>]/.test(s)) return true;
    const v = parseFloat(s);
    if (!Number.isFinite(v)) return true;
    sum += v;
  }
  return Math.abs(sum - 100) > 1e-6;
}

/** Same-origin endpoints used by the page (spec section 6). */
export const API = Object.freeze({
  config: 'api/config',
  health: 'api/health',
  candidates: 'api/candidates',
  decide: 'api/decide',
  rationale: 'api/rationale',
  testing: 'api/testing',
  evidence: 'api/evidence',
});

/** PubMed's public record page. The only external address the page knows: a reference links to PUBMED_URL + its
 *  digits-only PMID + '/' (built here, never taken from a response); the page itself never fetches it. */
const PUBMED_URL = 'https://pubmed.ncbi.nlm.nih.gov/';

/** The PubMed link for a PMID, or null unless the PMID is 1 to 9 digits (anything else gets no link). */
export function pubmedHref(pmid) {
  const s = typeof pmid === 'number' && Number.isInteger(pmid) && pmid > 0 ? String(pmid) : pmid;
  return typeof s === 'string' && /^[0-9]{1,9}$/.test(s) ? `${PUBMED_URL}${s}/` : null;
}

/** One reference as "Authors. Title. Journal. Year." (empty parts left out; no doubled full stop); ``year: false``
 *  leaves the year out (the page shows it next to the study-type badge instead). */
export function referenceLine(ref, { year = true } = {}) {
  const r = ref && typeof ref === 'object' ? ref : {};
  return ['authors', 'title', 'journal', ...(year ? ['year'] : [])]
    .map((k) => (typeof r[k] === 'string' || typeof r[k] === 'number' ? String(r[k]).replace(/\s+/g, ' ').trim() : ''))
    .filter(Boolean)
    .map((p) => (/[.?!]$/.test(p) ? p : `${p}.`))
    .join(' ');
}

/** The references of an evidence response that the page can show: objects with a positive integer n, first one per
 *  n, in n order. */
export function evidenceRefs(refs) {
  const seen = new Set();
  return (Array.isArray(refs) ? refs : [])
    .filter((r) => r && typeof r === 'object' && Number.isInteger(r.n) && r.n > 0 && !seen.has(r.n) && seen.add(r.n))
    .sort((a, b) => a.n - b.n);
}

/** Splits cited text into segments: {text} for prose, {cite: [n, ...]} for a marker whose numbers are references
 *  (``valid``: the reference numbers). The server writes markers as "[1]" or "[2,3]" (sorted, comma, no space, no
 *  ranges); older forms ("[1, 3]", "[2-4]") are still read. A segment's numbers are unique and sorted (the page
 *  renders them "[2,3]"). Numbers that are not references are dropped from a marker; a marker with none left stays
 *  as plain text. */
export function citationSegments(text, valid) {
  const ok = new Set(Array.isArray(valid) ? valid : []);
  const s = String(text || '');
  const out = [];
  const re = /\[(\d{1,3}(?:\s*[,;\u2013-]\s*\d{1,3})*)\]/g;
  let last = 0;
  let m;
  const push = (t) => {
    if (!t) return;
    if (out.length && out[out.length - 1].text != null) out[out.length - 1].text += t;
    else out.push({ text: t });
  };
  while ((m = re.exec(s))) {
    const nums = [];
    for (const part of m[1].split(/\s*[,;]\s*/)) {
      const r = part.split(/\s*[\u2013-]\s*/).map(Number);
      if (r.length === 2 && r[1] > r[0] && r[1] - r[0] <= 20) for (let n = r[0]; n <= r[1]; n += 1) nums.push(n);
      else for (const n of r) nums.push(n);
    }
    const keep = [...new Set(nums.filter((n) => ok.has(n)))].sort((a, b) => a - b);
    push(s.slice(last, m.index));
    if (keep.length) out.push({ cite: keep });
    else push(m[0]);
    last = m.index + m[0].length;
  }
  push(s.slice(last));
  return out;
}

/** A citation marker as the page writes it: "[1]", "[2,3]" (sorted, unique, comma without a space, no ranges). */
export function citationMarker(nums) {
  return `[${[...new Set(nums)].sort((a, b) => a - b).join(',')}]`;
}

/** A reference's study type (the server's code: guideline, systematic_review, meta_analysis, rct, review, study /
 *  other; spaces, hyphens and case ignored) -> {label, title} for its badge, or null when the reference carries no
 *  study type (an unknown code reads "Study"). */
const STUDY_TYPES = Object.freeze({
  guideline: ['Guideline', 'Practice guideline'],
  practice_guideline: ['Guideline', 'Practice guideline'],
  systematic_review: ['Systematic review', 'Systematic review'],
  meta_analysis: ['Meta-analysis', 'Meta-analysis'],
  rct: ['RCT', 'Randomized controlled trial'],
  randomized_controlled_trial: ['RCT', 'Randomized controlled trial'],
  randomised_controlled_trial: ['RCT', 'Randomized controlled trial'],
  review: ['Review', 'Review article'],
  study: ['Study', 'Other study type'],
  other: ['Study', 'Other study type'],
});
export function studyTypeBadge(t) {
  if (typeof t !== 'string' || !t.trim()) return null;
  const k = t.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const [label, title] = STUDY_TYPES[k] || STUDY_TYPES.study;
  return { label, title };
}

/** A reference's publication year (4 digits, from a string or a number), or ''. */
export function referenceYear(ref) {
  const y = ref && (typeof ref.year === 'string' || typeof ref.year === 'number') ? String(ref.year).trim() : '';
  const m = /^(\d{4})\b/.exec(y);
  return m ? m[1] : '';
}

/** Word-level diff of ``before`` -> ``after``: [{op: 'eq' | 'ins' | 'del', text}], consecutive tokens of one kind
 *  merged; every token keeps the whitespace that followed it (eq / ins from ``after``, del from ``before``), so the
 *  eq + ins parts joined give ``after`` back (without leading space).
 *  Tokens: a citation marker, a word (letters / digits with inner ' - . ,), or one other character. Longest common
 *  subsequence over the tokens; past ``maxCells`` (very long texts) the whole text reads as replaced. */
export function wordDiff(before, after, maxCells = 400000) {
  const tok = (s) => {
    const out = [];
    const re = /(\[\d{1,3}(?:\s*[,;–-]\s*\d{1,3})*\]|[\p{L}\p{N}]+(?:['’.,-][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}])(\s*)/gu;
    let m;
    const src = String(s == null ? '' : s).replace(/^\s+/, '');
    while ((m = re.exec(src))) out.push({ t: m[1], ws: m[2] });
    return out;
  };
  const a = tok(before);
  const b = tok(after);
  const ops = [];
  if (a.length * b.length > maxCells) {
    for (const x of a) ops.push(['del', x]);
    for (const y of b) ops.push(['ins', y]);
  } else {
    // lcs[i][j]: the LCS length of a[i:] and b[j:] (one flat array)
    const W = b.length + 1;
    const lcs = new Uint32Array((a.length + 1) * W);
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        lcs[i * W + j] = a[i].t === b[j].t ? lcs[(i + 1) * W + j + 1] + 1 : Math.max(lcs[(i + 1) * W + j], lcs[i * W + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i].t === b[j].t) { ops.push(['eq', b[j]]); i += 1; j += 1; }
      else if (lcs[(i + 1) * W + j] >= lcs[i * W + j + 1]) { ops.push(['del', a[i]]); i += 1; }
      else { ops.push(['ins', b[j]]); j += 1; }
    }
    for (; i < a.length; i += 1) ops.push(['del', a[i]]);
    for (; j < b.length; j += 1) ops.push(['ins', b[j]]);
  }
  const out = [];
  for (const [op, x] of ops) {
    const text = x.t + x.ws;
    if (out.length && out[out.length - 1].op === op) out[out.length - 1].text += text;
    else out.push({ op, text });
  }
  return out;
}

/** Build-time flag: true only in the static demo build (its build script switches this one line on and loads
 *  demo-mock.js before this module). The studio's own page leaves it false: nothing below changes for it. */
const DEMO_BUILD = true;

/** The clinician-facing view (the demo is for clinicians). On in the demo build: the page never
 *  shows how the probabilities are produced (readout, thinking, option-order averaging), prompt modes or versions,
 *  calibration / confidence method names or testing-engine details, in page text, tooltips, aria labels, the Details
 *  panel or the copied result; what remains is said in clinical language. The studio's own page (off) keeps the
 *  technical details. */
const CLINICIAN_VIEW = DEMO_BUILD;

// ===========================================================================
// Constants
// ===========================================================================
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MAX_RATIONALE_ATTEMPT = 5; // the server accepts attempt 0..5
const THEMES = ['system', 'light', 'dark'];
const PREF_KEYS = Object.freeze({
  theme: 'ds.theme',
  sort: 'ds.sort',
  openRule: 'ds.openRule',
  topK: 'ds.topK',
  cutoff: 'ds.cutoff',
  keepOpen: 'ds.keepOpen',
});

const DEFAULT_CONFIG = {
  backend: 'live',
  model: { name: 'Proprietary Decision Model', version: 'v1', label: 'Proprietary Decision Model v1' },
  protocol: { readout: 'answer_probability', thinking: false, candidate_prompt_version: null, rationale_prompt_version: null },
  rationale: { mode: 'separate', max_tokens: 200, include_numbers: false, numbers_policy: 'strip_sentence' },
  evidence: { enabled: false }, // the "Cite evidence" button shows only when /api/config says enabled
  voi: {
    enabled: true, available: false, entry_point: null, reason: null, trigger: 'always', gate_top_prob: 0.8,
    allow_override: true, max_suggestions: 3, timeout_s: 45, max_model_calls: 40,
    value_bands: {
      high: { p_top_changes: 0.25, uncertainty_reduction: 0.3 },
      medium: { p_top_changes: 0.1, uncertainty_reduction: 0.1 },
    },
  },
  display: {
    model_name: 'Proprietary Decision Model', model_version: 'v1',
    open_rule: 'cutoff', default_cutoff: 0.02, default_top_k: 5,
    mass_warn: 0.9, timezone_label: 'EST', utc_offset_minutes: -300,
  },
  calibration: { method: 'identity' },
  confidence: { method: 'chance_top' },
  limits: {
    min_case_chars: 20, max_case_chars: 20000, max_question_chars: 1000, max_option_chars: 200, max_options: 26,
    min_candidates: 3, max_candidates: 25, default_candidates: 8,
  },
  mock: null,
};

// Fixed messages (client fallbacks; the server sends the same fixed templates, never clinical text).
const FIXED = {
  bad_json: 'The request body is not valid JSON.',
  bad_token: "This result can't be verified. Re-run the estimate.",
  bad_origin: 'Requests must come from the Decision Studio page.',
  run_mismatch: 'The inputs changed since this result. Re-run the estimate.',
  run_expired: 'This result is from an earlier server session. Re-run the estimate.',
  too_large: 'The request is larger than 64 KB.',
  unsupported_media_type: 'Send application/json.',
  invalid_input: 'Some fields need attention.',
  case_too_long: "Too long for the model's context. Shorten the case.",
  unsupported_input: "The text contains reserved model control tokens or formatting the prompt can't carry; remove them.",
  too_few_candidates: 'The model proposed fewer than two distinct answers. Rephrase the question or use Given options.',
  upstream_unreachable: "Can't reach the model server.",
  model_not_served: 'The model server is up but does not list the configured model.',
  upstream_error: 'The model server returned an error.',
  candidates_unparsable: "The model's candidate list couldn't be read. Try again or switch to Given options.",
  timeout: "The model server didn't answer in time.",
  internal: 'Something went wrong.',
  studio_unreachable: "Can't reach Decision Studio's own server. Is it still running?",
};

const CAUSE = {
  upstream_unreachable: 'Decision Studio is running, but the model server does not answer. Start the model server, then retry.',
  model_not_served: 'The model server does not list the model name in the studio configuration. Check how the model server was started.',
  upstream_error: 'The request reached the model server but failed there. The model server log has the details.',
  timeout: 'The model may be busy, or the case very long. Retry, or shorten the case.',
  candidates_unparsable: 'Retry, rephrase the question, or enter the options yourself.',
  too_few_candidates: 'Rephrase the question, or enter the options yourself.',
  internal: 'Decision Studio hit an unexpected error. Its log has the request id and error class, never the case text.',
  studio_unreachable: 'Check the terminal where Decision Studio was started.',
  too_large: 'Shorten the case or the options.',
  bad_origin: 'Reload the page from the address Decision Studio printed when it started.',
  unsupported_media_type: 'Reload the page and try again.',
  bad_json: 'Reload the page and try again.',
};

const RETRYABLE = new Set([
  'upstream_unreachable', 'model_not_served', 'upstream_error', 'timeout', 'candidates_unparsable',
  'internal', 'studio_unreachable',
]);
const FIELD_CODES = new Set(['invalid_input', 'case_too_long', 'unsupported_input']);
const TOKEN_CODES = new Set(['run_mismatch', 'run_expired', 'bad_token']);

// Confidence line under the bars (chance-corrected; the server computes it on the final values).
const CONF_TIP = {
  chance_top: 'Chance-corrected: 0% = no better than spreading evenly over the options, 100% = all probability on one answer.',
  entropy: 'Entropy-based (1 − H / ln K): 0% = probability spread evenly over the options, 100% = all probability on one answer.',
};
const CONF_TIP_TAIL = 'Describes how the model spreads its probability, not how accurate it is.';
const CONF_METHOD = { chance_top: 'chance-corrected top probability', entropy: 'normalized entropy' };
// The method in a word, on the line itself: screen readers hear it on screen and paper prints it (no tooltip there).
const CONF_QUAL = { chance_top: 'chance-corrected', entropy: 'entropy-based' };
// Clinician view: what the number means, not how it is computed (no method name on the line or in the tooltip).
const CONF_TIP_CLINICAL = 'How concentrated the probability is on a single answer: 0% means it is spread evenly '
  + 'across all the options, 100% means it is all on one answer. It shows how decided the model is, not how likely '
  + 'it is to be right.';

const RAT_CODE_TEXT = {
  timeout: 'timeout',
  upstream_unreachable: 'server unreachable',
  upstream_error: 'server error',
  model_not_served: 'model not served',
  context_too_long: 'case too long for a rationale',
};

// Cited rationale (/api/evidence): plain-language text for its stable codes (empty / error / disabled).
const EVIDENCE_TEXT = {
  evidence_disabled: 'Evidence search is turned off in the configuration (evidence.enabled: false).',
  evidence_offline_demo: 'Evidence search is not available in this demo: it needs to search PubMed online, and this page never goes online.',
  evidence_no_articles: "PubMed returned no articles for the model's searches, so no cited rationale was written.",
  evidence_no_valid_citations: 'Articles were found, but the model’s revision did not cite any of them, so no cited version is shown. The probabilities and rationale above are unaffected.',
  evidence_no_supported_citations: "None of the revision's citations were supported by the abstracts they cited, so its text is not shown.",
  evidence_no_queries: "The model didn't produce a usable PubMed search for this case.",
  evidence_withheld: 'The cited rationale stated probabilities for the answers throughout, so it was withheld (rationale.include_numbers: false).',
  evidence_unparsable: "The model's response couldn't be read.",
  evidence_network: "PubMed could not be reached from the computer running Decision Studio, or it did not return a usable answer. Check its internet connection.",
  timeout: 'The model or PubMed did not answer in time.',
  upstream_unreachable: "Can't reach the model server.",
  upstream_error: 'The model server returned an error.',
  model_not_served: 'The model server does not list the configured model.',
  context_too_long: 'The case and the retrieved abstracts are too long for the model.',
  studio_unreachable: "Can't reach Decision Studio's own server.",
};
// Clinician view: the same messages without the configuration keys they name.
const EVIDENCE_TEXT_CLINICAL = {
  evidence_disabled: 'Evidence search is turned off.',
  evidence_withheld: 'The cited rationale stated probabilities for the answers throughout, so it was withheld.',
};

const VOI_NAMES = ['studio_suggestions', 'suggest_tests', 'recommend_tests', 'rank_tests', 'suggest',
  'value_of_information', 'voi_suggestions'];
const VOI_REASON = {
  not_installed: 'The value-of-information system is not installed in this build.',
  no_entry_point: 'The value-of-information system has no recognised entry point.',
  incompatible: "The value-of-information system needs inputs Decision Studio can't provide.",
  disabled: 'VOI is turned off (voi.enabled: false).',
};

// Sample questions from published medical question sets (offered in every mode; each is labelled by its scenario):
// eight exam-style multiple-choice cases and two research questions (yes / no / maybe). For this page each question
// was split into a case and a question and stray formatting characters were removed; the option 'None of the above'
// is written 'None of the listed options' and one misspelled drug name ('Nadalol') is corrected to 'Nadolol' (the
// model sees that wording too; the credits say so); the text is otherwise unchanged. The static demo credits the
// sources in its footer and README. Exported for the tests (every sample's simulated top answer is a named option)
// and read by the sample recorder (the demo replays the model's recorded outputs for exactly these inputs).
export const SAMPLES = [
  {
    label: 'Pelvic bulge · older woman',
    mode: 'given',
    case: 'A 79-year-old woman comes to the physician because of a 1-month history of difficulty starting urination and a vague sensation of fullness in the pelvis. Pelvic speculum examination in the lithotomy position shows a pink structure at the vaginal introitus that protrudes from the anterior vaginal wall when the patient is asked to cough.',
    question: 'Which of the following is the most likely cause of this patient\'s symptoms?',
    options: ['Vaginal rhabdomyosarcoma', 'Cystocele', 'Rectocele', 'Uterine leiomyomata', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Flank pain with daily aspirin',
    mode: 'given',
    case: 'A 48-year-old woman with chronic tension headaches comes to the physician because of several episodes of bilateral flank pain and reddish urine within the past month. Current medications include aspirin, which she takes almost daily for headaches. Her temperature is 37.4°C (99.3°F) and her blood pressure is 150/90 mm Hg. Physical examination shows costovertebral tenderness to percussion bilaterally. Laboratory studies show a hemoglobin concentration of 10.2 g/dL and serum creatinine concentration of 2.4 mg/dL. Urine studies show:\nUrine\nProtein\n3+\nRBC > 16/hpf\nWBC 2/hpf\nThere are no casts or dysmorphic RBCs visualized on microscopic analysis of the urine.',
    question: 'Which of the following is the most likely underlying cause of this patient\'s hematuria?',
    options: ['Tubular lumen obstruction by protein casts', 'Necrotizing inflammation of the renal glomeruli', 'Bacterial infection of the renal parenchyma', 'Vasoconstriction of the medullary vessels', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Down syndrome · weakness and unsteadiness',
    mode: 'given',
    case: 'A 40-year-old woman with Down syndrome comes to the physician for the evaluation of fatigue, progressive clumsiness when using her hands, and difficulty walking for 3 months. During this period, the patient has had several episodes of dizziness as well as double vision. She also reports that she has lost control of her bladder on several occasions lately. She has not had any trauma or weight changes. She lives with her sister and works as a cashier in a local retail store. She takes no medications. Her vital signs are within normal limits. On mental status examination, she is oriented to person and place only. There is moderate weakness of the upper and lower extremities. Sensory examination shows no abnormalities. Deep tendon reflexes are 3+ bilaterally. Babinski\'s sign is present bilaterally.',
    question: 'Which of the following would most likely improve this patient\'s symptoms?',
    options: ['Administration of botulism antitoxin', 'Surgical fusion of C1/C2', 'Administration of methylprednisolone', 'Administration of pyridostigmine', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Variceal bleed · after treatment',
    mode: 'given',
    case: 'A 57-year-old female with a past medical history of alcoholism presents to the emergency room vomiting bright red blood. She is accompanied by her partner, who reports that she had been complaining of black and tarry stools for the past several days. Vital signs are temperature 37 degrees celsius, heart rate 141 beats per minute, blood pressure 90/60, respiratory rate 20, and oxygen saturation 99% on room air. On physical examination, she has splenomegaly and a positive fluid wave. The remainder of her examination is within normal limits. The patient is stabilized with intravenous fluids, and her blood pressure improves. Subsequent emergent upper endoscopy reveals bleeding from the submucosal veins in the lower 1/3 of the esophagus, but no gastric bleed. In the endoscopy suite she also receives IV octreotide.',
    question: 'After intervention and resolution of her acute bleed, which of the following pharmacologic agents is indicated?',
    options: ['Phentolamine', 'Prazosin', 'Nifedipine', 'Nadolol', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Pale toddler after bloody diarrhoea',
    mode: 'given',
    case: 'A 2-year-old boy is brought to the physician for evaluation of pallor and increasing lethargy for 2 days. One week ago, he experienced abdominal pain, vomiting, and bloody diarrhea that have since subsided. The patient\'s father states that they returned early from a 6-week roadtrip in Mexico because of these symptoms. His parents have been giving him oral rehydration solution. His immunizations are up-to-date. He appears pale. His temperature is 38.4°C (101.1°F), pulse is 130/min, respirations are 35/min, and blood pressure is 95/50 mm Hg. Examination shows scleral icterus. The abdomen is soft and nontender; there is no rebound or guarding. Bowel sounds are hyperactive. The remainder of the examination shows no abnormalities. Laboratory studies show:\nHemoglobin 8.5 g/dL\nMean corpuscular volume 94 μm3\nLeukocyte count 18,000/mm3\nPlatelet count 45,000/mm3\nProthrombin time 12 sec\nPartial thromboplastin time 34 sec\nSerum\nUrea nitrogen 28 mg/dL\nCreatinine 1.6 mg/dL\nBilirubin\nTotal 2.5 mg/dL\nDirect 0.1 mg/dL\nLactate dehydrogenase 1658 U/L\nA blood smear shows schistocytes.',
    question: 'Which of the following is the most likely diagnosis?',
    options: ['Henoch-Schönlein Purpura', 'Thrombotic thrombocytopenic purpura', 'Hemolytic uremic syndrome', 'Immune thrombocytopenic purpura', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Recurrent infections · silver hair',
    mode: 'given',
    case: 'A 6-month-old boy presents to a pediatrician for the evaluation of recurrent bacterial infections. He has a history of a variety of bacterial infections since birth. Physical examination reveals light-colored skin with silver-colored hair. The pediatrician suspects an immunodeficiency disorder and decides to order several tests. Study of the boy’s neutrophils reveals that they contain large cytoplasmic vacuoles. Genetic studies show a mutation in the LYST gene.',
    question: 'Which of the following is the most likely diagnosis in this patient?',
    options: ['Acquired immunodeficiency syndrome (AIDS)', 'Common variable immunodeficiency', 'Chediak-Higashi syndrome', 'Leukocyte adhesion deficiency–1', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Upper abdominal pain · heavy drinker',
    mode: 'given',
    case: 'A 40-year old man presents to the clinic with vague upper abdominal pain that has been worsening for the last several days. He says that he often gets similar pain but less severe and that it worsens with meals. The pain sometimes radiates to his back. He recently lost 15 kg (33.6 lb) of weight secondary to his lack of appetite since his last visit 2 months ago. He admits to drinking alcohol almost every night since the age of 17. His temperature is 37.0° C (98.6°F), respirations are 15/min, pulse is 67/min, and blood pressure is 122/98 mm Hg. Physical examination reveals moderate epigastric tenderness. An abdominal CT scan reveals calcifications as shown by the white arrows.',
    question: 'Which of the following organs is affected in this patient?',
    options: ['Pancreas', 'Jejunum', 'Duodenum', 'Gall bladder', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Chest pain on exertion · walks with crutches',
    mode: 'given',
    case: 'A 58-year-old woman comes to the physician because of intermittent painful retrosternal dullness for 4 weeks. The pain is recurrent and occurs when she exerts herself or when she is outside during cold weather. She also experiences shortness of breath and palpitations during these episodes. The symptoms resolve spontaneously when she stops or sits down for a while. Over the past few days, the episodes have increased in frequency. She has hypertension, type 2 diabetes mellitus, and osteoarthritis. Her left leg was amputated below the knee after a motorcycle accident 25 years ago. She is currently waiting for a new prosthesis and walks with crutches. Current medications include captopril, glyburide, and ibuprofen. She does not smoke or drink alcohol. Her pulse is 88/min, respirations are 20/min, and blood pressure is 144/90 mm Hg. Cardiac examination shows no abnormalities. An x-ray of the chest shows no abnormalities. An ECG shows a normal sinus rhythm without any signs of ischemia. Serum cardiac markers are within the reference range.',
    question: 'Which of the following is the most appropriate next step in diagnosis?',
    options: ['Myocardial perfusion scan under pharmacological stress', 'Upper endoscopy', 'Coronary angiography', 'Echocardiography at rest', 'None of the listed options', 'I don\'t know or cannot answer'],
  },
  {
    label: 'Eye melanoma radiotherapy · research question',
    mode: 'given',
    case: 'PURPOSE: To show the results of treating posterior uveal melanomas with 106Ru plaque beta-ray radiotherapy and to review and discuss the literature concerning the optimal apical dose prescription (100 vs. 160 Gy).\n\nMETHODS AND MATERIALS: Forty-eight patients with uveal melanomas (median height 3.85 mm + 1 mm sclera) were treated with ruthenium plaques. The median apical dose was 120 Gy, the median scleral dose 546 Gy.\n\nRESULTS: After 5.8 years of follow-up, the overall 5-year survival rate was 90%, the disease specific 5-year survival rate was 92% (3 patients alive with metastasis). Six percent received a second ruthenium application, 10% of the eyes had to be enucleated. Local control was achieved in 90% of the patients with conservative therapy alone. Central or paracentral tumors showed 50% of the pretherapeutic vision after 4 years, and 80% of the vision was preserved in those with peripheral tumors. The main side effects were mostly an uncomplicated retinopathy (30%); macular degeneration or scarring led to poor central vision in 30% of cases.',
    question: 'Does escalation of the apical dose change treatment outcome in beta-radiation of posterior choroidal melanomas with 106Ru plaques?',
    options: ['yes', 'no', 'maybe'],
  },
  {
    label: 'Breast reconstruction and chemotherapy · research question',
    mode: 'given',
    case: 'BACKGROUND: Immediate breast reconstruction (IBR) provides psychological benefit to many early breast cancer patients however concerns persist regarding its potential impact on chemotherapy delivery. We investigated the association between IBR, complications and adjuvant chemotherapy delivery.\n\nMETHOD: Retrospective analysis of patients in an academic breast service, who underwent mastectomy, with or without reconstruction, and received adjuvant chemotherapy.\n\nRESULTS: Comparisons were made between 107 patients who received IBR and 113 who received mastectomy alone. Those receiving IBR were on average younger, with lower body mass index (BMI) and better prognoses. Overall complication rates were comparable (mastectomy alone: 45.1% versus IBR: 35.5%, p = 0.2). There was more return to surgery in the IBR group with 11.5% of tissue expanders requiring removal, whilst more seromas occurred in the mastectomy group. There was no significant difference in the median time to chemotherapy.',
    question: 'Does immediate breast reconstruction compromise the delivery of adjuvant chemotherapy?',
    options: ['yes', 'no', 'maybe'],
  },
];

// ===========================================================================
// State
// ===========================================================================
const S = {
  cfg: clone(DEFAULT_CONFIG),
  configLoaded: false,
  health: null,
  lastHealthAt: 0,
  mode: 'given',
  options: ['', ''],
  n: 8,
  nTouched: false,
  submitted: false,
  clientErrors: new Map(),
  serverErrors: new Map(),
  run: null,
  seq: 0,
  running: false,
  metaTimer: null,
  prefs: { theme: 'system', sort: 'prob', openRule: null, topK: null, cutoffPct: null, keepOpen: false },
  showHidden: false,
  showRaw: false,
  view: null,
  undo: null,
  toastTimer: null,
  sampleIdx: 0,
  sampleLoaded: null,
  samplesKey: '',
  tipSeq: 0,
  isMac: false,
  sheetReturn: null,
  toastExpire: null,
};

let E = {}; // element references, filled at boot

// ===========================================================================
// Small utilities
// ===========================================================================
function clone(o) { return JSON.parse(JSON.stringify(o)); }

function merge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') out[k] = merge(base[k], v);
    else out[k] = v;
  }
  return out;
}

function num(x) { const v = Number(x); return Number.isFinite(v) ? v : 0; }
function fixed(x, d) { const v = Number(x); return x != null && Number.isFinite(v) ? v.toFixed(d) : '—'; }
function fmtInt(n) { const v = Number(n); return Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '—'; }
function plural(n, one, many) { return n === 1 ? one : many; }
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function reducedMotion() {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/** DOM builder. Never sets style attributes (CSP) and never parses HTML. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'style') throw new Error('style attributes are not allowed');
      if (k === 'class') el.className = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat()) {
    if (c == null || c === false || c === '') continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

let SVG_NS = null;
function icon(name, extra = '') {
  if (!SVG_NS) SVG_NS = document.getElementById('sprite').namespaceURI;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `icon ${extra}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function button(label, cls, onClick, attrs = {}) {
  return h('button', { type: 'button', class: cls, onclick: onClick, ...attrs }, label);
}

function prefGet(name) {
  if (!(name in PREF_KEYS)) return null;
  try { return window.localStorage.getItem(PREF_KEYS[name]); } catch { return null; }
}
function prefSet(name, value) {
  if (!(name in PREF_KEYS)) return;
  try { window.localStorage.setItem(PREF_KEYS[name], String(value)); } catch { /* storage unavailable */ }
}

function clock(wallMs) {
  const d = S.cfg.display;
  const off = Number.isFinite(Number(d.utc_offset_minutes)) ? Number(d.utc_offset_minutes) : 0;
  const t = new Date(wallMs + off * 60000);
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}${d.timezone_label ? ` ${d.timezone_label}` : ''}`;
}

function secs(ms) { return `${(Math.max(0, ms) / 1000).toFixed(1)} s`; }

/** Whether a result is mock data. A run's own /api/decide response (`backend`) wins over the page's cached
 *  config, which can be stale (the server restarted in another mode, or /api/config failed at boot). */
function isMockRun(run) {
  if (run && run.decide && typeof run.decide.backend === 'string') return run.decide.backend === 'mock';
  return S.cfg.backend === 'mock';
}

/** Demo build only: whether a result is a RECORDED output (the model's real response to a sample question, replayed
 *  by demo-mock.js; backend 'recorded'). */
function isRecordedRun(run) {
  return !!(run && run.decide && run.decide.backend === 'recorded');
}

/** Demo build with recorded outputs: what /api/config says about the recording ({model_label, readout,
 *  recorded_at, samples}), else null (the studio's own page, or a demo build without one: labels as before). */
function demoRecording(c = S.cfg) {
  const r = DEMO_BUILD && c ? c.demo_recording : null;
  return r && typeof r === 'object' ? r : null;
}

const SIMULATED_LABEL = 'Simulated: this demo shows real model output only for the sample questions';
// Above "Most likely" on a simulated demo result: it must not read like a real answer (clinician review)
const SIMULATED_BANNER = 'Simulated result, not from the model. This demo shows real model output only for the sample questions, unedited.';

/** The model as the page names it: the configured display name and version (display.model_name /
 *  display.model_version via /api/config). The page never learns anything else about the model. */
function modelName(c = S.cfg) {
  const m = (c && c.model) || {};
  const d = (c && c.display) || {};
  const name = m.name || d.model_name || 'Proprietary Decision Model';
  const version = m.version || d.model_version || '';
  return version ? `${name} ${version}` : name;
}

function modelLabel(run = S.run) {
  if (isRecordedRun(run)) return `recorded output of ${modelName()}`;
  if (isMockRun(run)) return demoRecording() || CLINICIAN_VIEW ? 'simulated, not from the model' : 'mock backend';
  return modelName();
}

/** The chip under the probabilities of a recorded run (demo build). Its tooltip says what the run is in plain words
 *  (the model's own output for this sample, when it was recorded), never how it was produced. */
function recordedChip() {
  const r = demoRecording() || {};
  const when = r.recorded_at ? `, recorded ${String(r.recorded_at).slice(0, 10)}` : '';
  return h('span', { class: 'rec-chip', title: `The model's actual output for this sample question${when}, replayed in your browser.` },
    `Recorded output of ${modelName()}`);
}

/** The exact-value tooltip of a probability ("p = 0.12345") on the studio's own page; none in the clinician view
 *  (the displayed percentage is the value a clinician reads). */
function pTitle(p, prefix = 'p') {
  return CLINICIAN_VIEW ? null : `${prefix} = ${fixed(p, 5)}`;
}

/** A decide response's survey-data note: the server's plain-language sentence, only when the answer used US national
 *  health survey figures ({used: true, note}); null otherwise. The page never sees how the figures were looked up. */
export function lookupNote(d) {
  const l = d && typeof d === 'object' ? d.lookup : null;
  if (!l || typeof l !== 'object' || l.used !== true || typeof l.note !== 'string') return null;
  const t = l.note.replace(/\s+/g, ' ').trim();
  return t || null;
}

/** An evidence response's major-flaw check as the page uses it: {checked, flagged, p} (p: the model's probability that
 *  the cited evidence reveals a major flaw in the original reasoning, or null), or null when it was not checked. */
export function flawCheck(d) {
  const f = d && typeof d === 'object' ? d.flaw : null;
  if (!f || typeof f !== 'object' || f.checked !== true) return null;
  const p = Number(f.p_major_flaw);
  return { checked: true, flagged: f.flagged === true, p: f.p_major_flaw != null && Number.isFinite(p) ? p : null };
}

/** The re-estimated probabilities of a flagged evidence response, matched to the original options by key, in the
 *  original's order: [{key, text, before, after, beforeDisplay, afterDisplay}] plus the two top keys; null when there
 *  is no re-estimate, the check did not flag a major flaw, or the re-estimate does not cover the same options. */
export function adjustedRows(decide, ev) {
  const fc = flawCheck(ev);
  const a = ev && typeof ev === 'object' ? ev.adjusted : null;
  if (!fc || !fc.flagged || !a || typeof a !== 'object' || !Array.isArray(a.options)) return null;
  const orig = (decide && Array.isArray(decide.options) ? decide.options : []).map((o, i) => ({
    key: o.key || LETTERS[i], text: String(o.text ?? ''), prob: num(o.prob), display: o.display || fmtPct(num(o.prob)),
  }));
  const adj = new Map();
  for (const o of a.options) {
    if (o && typeof o.key === 'string' && Number.isFinite(Number(o.prob)) && !adj.has(o.key)) adj.set(o.key, o);
  }
  if (!orig.length || adj.size !== orig.length || orig.some((o) => !adj.has(o.key))) return null;
  const rows = orig.map((o) => {
    const x = adj.get(o.key);
    const after = num(x.prob);
    return { key: o.key, text: o.text, before: o.prob, after, beforeDisplay: o.display,
      afterDisplay: typeof x.display === 'string' && x.display ? x.display : fmtPct(after) };
  });
  const top = (k) => rows.reduce((b, r) => (r[k] > b[k] ? r : b), rows[0]).key;
  const topAfter = typeof a.top_key === 'string' && adj.has(a.top_key) ? a.top_key : top('after');
  return { rows, topBefore: top('before'), topAfter };
}

/** A change between two probabilities in percentage points, in plain words: "up 12", "down 3", "up <1" (a change
 *  under half a point is never called "no change": the two shown values can visibly differ), "no change" only when
 *  the values are equal. */
export function changeWords(before, after) {
  const d = (Number(after) - Number(before)) * 100;
  if (!Number.isFinite(d) || d === 0) return 'no change';
  if (Math.abs(d) < 0.5) return `${d > 0 ? 'up' : 'down'} <1 point`;
  const n = halfUp12(Math.abs(d));
  return `${d > 0 ? 'up' : 'down'} ${n} ${n === 1 ? 'point' : 'points'}`;
}

/** "option orders averaged (N)" when the shown probabilities average N option orders (protocol.option_orders). */
function ordersNote(p) {
  const n = Number(p && p.option_orders);
  return Number.isInteger(n) && n > 1 ? `option orders averaged (${n})` : null;
}

/** The "SIMULATED" / "MOCK" pill at the end of simulated text. */
function simPill(what) {
  return CLINICIAN_VIEW
    ? h('span', { class: 'pill-inline', title: `Simulated ${what}: not written by the model` }, 'SIMULATED')
    : h('span', { class: 'pill-inline', title: `Mock ${what}: not written by a model` }, 'MOCK');
}

function rationaleModeLabel(mode) {
  if (mode === 'same_prompt') return 'same prompt';
  if (mode === 'off') return 'off';
  return 'separate prompt';
}

function announce(msg) {
  if (!E.live) return;
  const p = h('p', null, msg);
  E.live.append(p);
  setTimeout(() => p.remove(), 7000);
}

// ===========================================================================
// API client
// ===========================================================================
class ApiError extends Error {
  constructor(status, info) {
    super((info && info.code) || 'error');
    this.name = 'ApiError';
    this.status = status;
    this.info = info || {};
    this.code = this.info.code || codeForStatus(status);
  }
}

function codeForStatus(status) {
  if (status === 413) return 'too_large';
  if (status === 415) return 'unsupported_media_type';
  if (status === 403) return 'bad_origin';
  if (status === 504) return 'timeout';
  if (status === 502) return 'upstream_error';
  return 'internal';
}

async function api(path, body, signal) {
  if (DEMO_BUILD) return demoApi(path, body, signal);
  const init = {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, { code: 'studio_unreachable' });
  }
  let data = null;
  try { data = await res.json(); } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    data = null;
  }
  if (!res.ok) {
    const info = data && typeof data.error === 'object' && data.error ? data.error : null;
    throw new ApiError(res.status, info);
  }
  return data || {};
}

/** Demo build only: the simulated backend (demo-mock.js, running in this page) answers instead of the network,
 *  with the server's contract: JSON body in; {status, data} out, data.error on failure; an aborted signal rejects
 *  with an AbortError. Nothing leaves the page. */
async function demoApi(path, body, signal) {
  const demo = globalThis.DecisionStudioDemo;
  if (!demo || typeof demo.request !== 'function') throw new ApiError(0, { code: 'studio_unreachable' });
  let res;
  try {
    res = await demo.request(path, body === undefined ? undefined : JSON.parse(JSON.stringify(body)), signal);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, { code: 'studio_unreachable' });
  }
  const status = Number(res && res.status) || 500;
  const data = res && res.data && typeof res.data === 'object' ? res.data : null;
  if (status < 200 || status > 299) {
    const info = data && typeof data.error === 'object' && data.error ? data.error : null;
    throw new ApiError(status, info);
  }
  return data || {};
}

function isCurrent(run) { return !!run && S.run === run; }

async function runFetch(run, path, body) {
  const ctrl = new AbortController();
  run.ctrls.add(ctrl);
  scheduleRunningUpdate();
  try {
    const data = await api(path, body, ctrl.signal);
    if (!isCurrent(run) || ctrl.signal.aborted) {
      const err = new Error('stale');
      err.name = isCurrent(run) ? 'AbortError' : 'StaleRun';
      throw err;
    }
    return data;
  } finally {
    run.ctrls.delete(ctrl);
    scheduleRunningUpdate();
  }
}

// ===========================================================================
// Boot
// ===========================================================================
function boot() {
  const $ = (id) => document.getElementById(id);
  E = {
    header: $('site-header'), modelPill: $('model-pill'),
    status: $('status'), statusText: $('status-text'), statusShort: $('status-short'),
    modelBtn: $('model-btn'), pop: $('model-popover'), popClose: $('model-close'), provList: $('prov-list'),
    keepOpen: $('keep-open'), themeBtn: $('theme-btn'), themeIcon: $('theme-icon'), helpBtn: $('help-btn'),
    skip: $('skip-link'),
    form: $('case-form'), case: $('case'), caseCounter: $('case-counter'), caseError: $('case-error'),
    sampleChip: $('sample-chip'), samples: $('samples'), samplesCallout: $('samples-callout'), samplePicks: $('sample-picks'),
    summaryPicks: $('summary-picks'),
    question: $('question'), questionCounter: $('question-counter'), questionError: $('question-error'),
    modeRadios: [...document.querySelectorAll('input[name="mode"]')],
    givenPanel: $('given-panel'), openPanel: $('open-panel'),
    presetYesNo: $('preset-yesno'), clearOptions: $('clear-options'),
    replaceConfirm: $('replace-confirm'), replaceText: $('replace-text'), replaceYes: $('replace-yes'), replaceNo: $('replace-no'),
    optionRows: $('option-rows'), addOption: $('add-option'), optionsCount: $('options-count'), optionsError: $('options-error'),
    nStepper: $('n-stepper'), nInput: $('n-candidates'), nDec: $('n-dec'), nInc: $('n-inc'), nError: $('n-error'),
    sampleBtn: $('sample-btn'), clearBtn: $('clear-btn'),
    submitBtn: $('submit-btn'), submitSpinner: $('submit-spinner'), submitLabel: $('submit-label'), submitKbd: $('submit-kbd'),
    summary: $('summary'), summaryCase: $('summary-case'), summaryQuestion: $('summary-question'), summaryMeta: $('summary-meta'),
    summaryEdit: $('summary-edit'), summaryRerun: $('summary-rerun'),
    results: $('results'), stale: $('stale'), staleRerun: $('stale-rerun'),
    runMeta: $('run-meta'), copyBtn: $('copy-btn'), banner: $('prob-error'), probs: $('probs'),
    ratSection: $('rationale'), ratMeta: $('rationale-meta'), ratBody: $('rationale-body'),
    evSection: $('evidence'), evHeading: $('evidence-h'), evMeta: $('evidence-meta'), evBody: $('evidence-body'),
    evLabel: $('evidence-label'), ratLabel: $('rationale-label-text'),
    evBtn: null,
    testsSection: $('tests'), testsMeta: $('tests-meta'), testsBody: $('tests-body'),
    live: $('live'), footerProtocol: $('footer-protocol'), footerLocal: $('footer-local'),
    sheet: $('shortcuts'), sheetClose: $('shortcuts-close'), toasts: $('toasts'),
  };

  try {
    const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '';
    S.isMac = /mac|iphone|ipad|ipod/i.test(plat);
  } catch { S.isMac = false; }

  loadPrefs();
  applyTheme(S.prefs.theme);
  applyKbdHints();
  bindHeader();
  bindForm();
  bindResults();
  bindGlobal();

  renderOptionRows();
  setN(S.n, { silent: true });
  updateCounters();
  autogrowAll();
  applyConfig();
  renderSamples();
  renderStatus();

  loadConfig().finally(() => checkHealth(true));
  setInterval(() => { if (document.visibilityState === 'visible') checkHealth(); }, 30000);
  window.addEventListener('focus', () => checkHealth());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkHealth(); });
}

function loadPrefs() {
  const t = prefGet('theme');
  if (THEMES.includes(t)) S.prefs.theme = t;
  const s = prefGet('sort');
  if (s === 'prob' || s === 'input') S.prefs.sort = s;
  const r = prefGet('openRule');
  if (r === 'top_k' || r === 'cutoff') S.prefs.openRule = r;
  const k = parseInt(prefGet('topK'), 10);
  if (k >= 1 && k <= 25) S.prefs.topK = k;
  const c = parseFloat(prefGet('cutoff'));
  if (c >= 0.5 && c <= 20) S.prefs.cutoffPct = Math.round(c * 2) / 2;
  S.prefs.keepOpen = prefGet('keepOpen') === '1';
}

function applyKbdHints() {
  E.submitKbd.textContent = S.isMac ? '⌘↵' : 'Ctrl ↵';
  for (const k of document.querySelectorAll('.mod-key')) k.textContent = S.isMac ? '⌘' : 'Ctrl';
  for (const k of document.querySelectorAll('.alt-key')) k.textContent = S.isMac ? '⌥' : 'Alt';
}

// ===========================================================================
// Config and health
// ===========================================================================
async function loadConfig() {
  try {
    const data = await api(API.config);
    S.cfg = merge(clone(DEFAULT_CONFIG), data);
    S.configLoaded = true;
  } catch {
    // Keep defaults; the status indicator reports the problem.
  }
  applyConfig();
  if (!E.pop.hidden) renderProv();
}

function applyConfig() {
  const c = S.cfg;
  const L = c.limits;
  E.modelPill.textContent = modelName(c);
  E.modelPill.title = `Model: ${E.modelPill.textContent}`;
  renderSamplePicks();

  E.nInput.min = String(L.min_candidates);
  E.nInput.max = String(L.max_candidates);
  if (!S.nTouched) setN(clamp(Number(L.default_candidates) || 8, L.min_candidates, L.max_candidates), { silent: true });
  else setN(S.n, { silent: true });

  if (S.prefs.openRule == null) S.prefs.openRule = c.display.open_rule === 'top_k' ? 'top_k' : 'cutoff';
  if (S.prefs.topK == null) S.prefs.topK = clamp(Number(c.display.default_top_k) || 5, 1, 25);
  if (S.prefs.cutoffPct == null) S.prefs.cutoffPct = clamp(Math.round(num(c.display.default_cutoff) * 200) / 2 || 2, 0.5, 20);
  E.keepOpen.checked = !!S.prefs.keepOpen;

  E.footerProtocol.textContent = modelName(c);

  E.footerLocal.replaceChildren();
  if (DEMO_BUILD) {
    E.footerLocal.textContent = demoRecording(c)
      ? `About this demo: the sample questions show recorded outputs of ${modelName(c)}; anything else is simulated in your browser. Nothing you enter is sent anywhere.`
      : 'About this demo: runs entirely in your browser with a simulated model. Nothing you enter is sent anywhere.';
  } else {
    // (live server only: not part of the demo build)
  }

  updateCounters();
  renderRationaleMetaIdle();
}

async function checkHealth(force = false) {
  const now = Date.now();
  if (!force && now - S.lastHealthAt < 3000) return;
  S.lastHealthAt = now;
  try {
    S.health = await api(API.health);
  } catch {
    S.health = { status: 'studio_unreachable' };
  }
  // The server may have been restarted with another backend (or /api/config failed at boot): 'mock' only comes
  // from the mock backend and 'ok' / 'model_missing' only from the live model server ('down' can be either).
  const st = S.health && S.health.status;
  const serverMock = st === 'mock' ? true : (st === 'ok' || st === 'model_missing') ? false : null;
  if (!S.configLoaded || (serverMock !== null && serverMock !== (S.cfg.backend === 'mock'))) await loadConfig();
  renderStatus();
  if (!E.pop.hidden) renderProv();
}

/** Re-read /api/config when a response names a different backend than the cached config. */
function syncBackend(backend) {
  if (DEMO_BUILD && backend === 'recorded') return; // a replayed recording: the demo backend itself is unchanged
  if (typeof backend === 'string' && backend !== S.cfg.backend) loadConfig().then(() => { renderResults(); });
}

function renderStatus() {
  const hl = S.health;
  let state = 'checking';
  let text = 'Checking…';
  let title = 'Checking the model server…';
  if (hl) {
    const st = hl.status;
    if (st === 'mock') {
      // the page's one "Demo" badge (no separate MOCK pill next to the model name)
      state = 'mock'; text = 'Demo';
      title = !DEMO_BUILD ? 'Demo mode (mock backend): numbers are not from a model.'
        : 'Interactive demo running in your browser (the note at the top of the page says what is real).';
    } else if (st === 'ok') {
      state = 'ok'; text = 'Connected';
      const bits = [`${modelName()} is ready`];
      if (Number.isFinite(hl.latency_ms)) bits.push(`${fmtInt(hl.latency_ms)} ms`);
      title = bits.join(' · ');
    } else if (st === 'model_missing') {
      state = 'missing'; text = 'Model not served';
      title = 'The model server is up but does not list the configured model.';
    } else if (st === 'studio_unreachable') {
      state = 'down'; text = 'Server unreachable'; title = "Decision Studio's own server isn't responding.";
    } else {
      state = 'down'; text = 'Server unreachable'; title = "Can't reach the model server.";
    }
  }
  E.status.dataset.state = state;
  E.statusText.textContent = text;
  // Shown only on narrow screens, where the full text is visually hidden (aria-hidden: the full text is read).
  if (E.statusShort) E.statusShort.textContent = state === 'down' ? 'Offline' : state === 'missing' ? 'No model' : '';
  E.status.title = title;
}

// ===========================================================================
// Header: model popover, theme, shortcuts
// ===========================================================================
function bindHeader() {
  window.addEventListener('scroll', () => {
    E.header.classList.toggle('is-scrolled', window.scrollY > 8);
  }, { passive: true });

  E.modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (E.pop.hidden) openPopover(); else closePopover(true);
  });
  E.popClose.addEventListener('click', () => closePopover(true));
  E.pop.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...E.pop.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled);
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!E.pop.hidden && !E.pop.contains(e.target) && !E.modelBtn.contains(e.target)) closePopover(false);
    if (!e.target.closest || !e.target.closest('.tip')) closeTips();
  });
  E.keepOpen.addEventListener('change', () => {
    S.prefs.keepOpen = E.keepOpen.checked;
    prefSet('keepOpen', S.prefs.keepOpen ? '1' : '0');
    if (S.prefs.keepOpen && E.form.hidden) expandForm();
  });

  E.themeBtn.addEventListener('click', () => {
    const next = THEMES[(THEMES.indexOf(S.prefs.theme) + 1) % THEMES.length];
    S.prefs.theme = next;
    prefSet('theme', next);
    applyTheme(next);
  });

  E.helpBtn.addEventListener('click', openSheet);
  E.sheetClose.addEventListener('click', () => E.sheet.close());
  E.sheet.addEventListener('click', (e) => {
    if (e.target !== E.sheet) return;
    const r = E.sheet.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) E.sheet.close();
  });
  E.sheet.addEventListener('close', () => {
    if (S.sheetReturn && document.contains(S.sheetReturn)) S.sheetReturn.focus();
    S.sheetReturn = null;
  });
}

function openSheet() {
  if (E.sheet.open) return;
  S.sheetReturn = document.activeElement instanceof HTMLElement ? document.activeElement : E.helpBtn;
  try { E.sheet.showModal(); } catch { E.sheet.setAttribute('open', ''); }
  E.sheetClose.focus();
}

function applyTheme(t) {
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t);
  else root.removeAttribute('data-theme');
  const next = THEMES[(THEMES.indexOf(t) + 1) % THEMES.length];
  E.themeIcon.setAttribute('href', t === 'light' ? '#i-sun' : t === 'dark' ? '#i-moon' : '#i-auto');
  E.themeBtn.setAttribute('aria-label', `Theme: ${t}. Switch to ${next}.`);
  E.themeBtn.title = `Theme: ${t} (click for ${next})`;
}

function openPopover() {
  renderProv();
  E.pop.hidden = false;
  E.modelBtn.setAttribute('aria-expanded', 'true');
  E.popClose.focus();
  loadConfig(); // re-discovers VOI availability on the server
}

function closePopover(restoreFocus) {
  if (E.pop.hidden) return;
  E.pop.hidden = true;
  E.modelBtn.setAttribute('aria-expanded', 'false');
  if (restoreFocus) E.modelBtn.focus();
}

function renderProv() {
  const c = S.cfg;
  const p = c.protocol || {};
  const dl = E.provList;
  dl.replaceChildren();
  const add = (k, v, mono = false, wide = false) => {
    const cls = [mono ? 'mono' : '', wide ? 'prov-wide' : ''].filter(Boolean).join(' ') || null;
    dl.append(h('dt', { class: wide ? 'prov-wide' : null }, k), h('dd', { class: cls }, v == null || v === '' ? '—' : String(v)));
  };
  add('Model', modelName(c), false, true);   // its own full-width row: the name is never broken across lines
  if (CLINICIAN_VIEW) {
    // what a clinician needs to read the page: where the outputs come from and what each section is
    const r = c.rationale || {};
    const v = c.voi || {};
    add('Outputs', c.backend !== 'mock' ? 'Written by the model for the case you enter.'
      : demoRecording(c) ? 'Sample questions: recorded outputs of the model. Anything else: simulated in your browser.'
        : 'Simulated in your browser (numbers are not from a model).');
    add('Rationale', r.include_numbers ? 'A short explanation written by the model.'
      : 'A short explanation written by the model; it does not state numeric probabilities.');
    const nTests = Number.isInteger(v.max_suggestions) && v.max_suggestions > 0 ? v.max_suggestions : 3;
    add('Further testing', `Up to ${nTests} ${plural(nTests, 'test', 'tests')}, each rated by how much its result could change the probabilities.`);
    return;
  }
  add('Backend', c.backend !== 'mock' ? 'live model server'
    : !DEMO_BUILD ? 'mock (numbers are not from a model)'
      : demoRecording(c) ? 'demo: recorded outputs for the sample questions; anything else simulated in your browser'
        : 'demo: simulated in your browser (numbers are not from a model)');
  add('Readout', `answer probability · ${p.thinking ? 'thinking on' : 'thinking off'}`);
  add('Candidates', p.candidate_prompt_version, true);
  const r = c.rationale || {};
  add('Rationale', `${rationaleModeLabel(r.mode)} · ${r.max_tokens ?? 200} tokens max · numbers ${r.include_numbers ? 'allowed' : 'not allowed'}${p.rationale_prompt_version ? ` · ${p.rationale_prompt_version}` : ''}`);
  add('Calibration', (c.calibration && c.calibration.method) || 'identity');
  const cm = (c.confidence && c.confidence.method) || 'chance_top';
  add('Confidence', `${CONF_METHOD[cm] || cm} (${cm})`);
  const v = c.voi || {};
  let voi;
  if (v.enabled === false) voi = 'off (voi.enabled: false)';
  else if (v.available) voi = `available${v.entry_point ? ` · ${v.entry_point}` : ''} · ${v.trigger === 'gate' ? `below ${fmtPct(v.gate_top_prob ?? 0.8)} only` : 'runs for every result'}`;
  else voi = `not available${v.reason ? ` (${v.reason})` : v.error_class ? ` (${v.error_class})` : ''}`;
  add('VOI', voi);
  if (c.version) add('Studio', c.version, true);
}

// ===========================================================================
// Tooltips (open on hover, focus and tap)
// ===========================================================================
function tip(text, label = 'About this') {
  S.tipSeq += 1;
  const id = `tip-${S.tipSeq}`;
  const bubble = h('span', { class: 'tip-bubble', role: 'tooltip', id }, text);
  const btn = h('button', { type: 'button', class: 'tip-btn', 'aria-label': label, 'aria-describedby': id }, icon('info'));
  const wrap = h('span', { class: 'tip' }, btn, bubble);
  const place = () => positionTip(wrap, bubble);
  wrap.addEventListener('mouseenter', place);
  btn.addEventListener('focus', () => { wrap.classList.remove('is-dismissed'); place(); });
  btn.addEventListener('blur', () => wrap.classList.remove('is-open', 'is-dismissed'));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !wrap.classList.contains('is-open');
    closeTips();
    if (open) { wrap.classList.add('is-open'); wrap.classList.remove('is-dismissed'); place(); }
  });
  return wrap;
}

function positionTip(wrap, bubble) {
  bubble.style.setProperty('--tip-shift', '0px');
  wrap.classList.remove('is-below');
  const r = bubble.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  let shift = 0;
  if (r.left < 12) shift = 12 - r.left;
  else if (r.right > vw - 12) shift = vw - 12 - r.right;
  bubble.style.setProperty('--tip-shift', `${Math.round(shift)}px`);
  const headerBottom = E.header ? E.header.getBoundingClientRect().bottom : 0;
  if (r.top < headerBottom + 4) wrap.classList.add('is-below');
}

function closeTips(dismissFocused = false) {
  let closed = false;
  for (const t of document.querySelectorAll('.tip.is-open')) { t.classList.remove('is-open'); closed = true; }
  if (dismissFocused) {
    const a = document.activeElement;
    if (a && a.classList && a.classList.contains('tip-btn')) {
      const w = a.closest('.tip');
      if (w && !w.classList.contains('is-dismissed')) { w.classList.add('is-dismissed'); closed = true; }
    }
  }
  return closed;
}

// ===========================================================================
// Form
// ===========================================================================
function bindForm() {
  E.form.addEventListener('submit', (e) => e.preventDefault());

  E.case.addEventListener('input', () => {
    E.sampleChip.hidden = true;
    renderSamplePicks();
    autogrow(E.case);
    updateCounters();
    onFormInput('case');
  });
  E.question.addEventListener('input', () => {
    autogrow(E.question);
    updateCounters();
    onFormInput('question');
  });

  for (const r of E.modeRadios) r.addEventListener('change', () => { if (r.checked) setMode(r.value); });

  E.presetYesNo.addEventListener('click', presetYesNo);
  E.clearOptions.addEventListener('click', () => {
    hideReplaceConfirm();
    S.options = ['', ''];
    renderOptionRows(0);
    onFormInput('options');
  });
  E.replaceYes.addEventListener('click', applyYesNo);
  E.replaceNo.addEventListener('click', () => { hideReplaceConfirm(); E.presetYesNo.focus(); });
  E.addOption.addEventListener('click', () => addOption(S.options.length));

  E.nDec.addEventListener('click', () => { S.nTouched = true; setN(clampN((Number.isFinite(S.n) ? S.n : 8) - 1)); });
  E.nInc.addEventListener('click', () => { S.nTouched = true; setN(clampN((Number.isFinite(S.n) ? S.n : 8) + 1)); });
  E.nInput.addEventListener('input', () => {
    S.nTouched = true;
    const v = Number(E.nInput.value);
    setN(Number.isInteger(v) ? v : NaN, { write: false });
  });
  E.nInput.addEventListener('change', () => {
    const v = Number(E.nInput.value);
    setN(clampN(Number.isFinite(v) ? Math.round(v) : S.cfg.limits.default_candidates));
  });
  E.nInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); E.nInput.dispatchEvent(new Event('change')); }
  });

  E.sampleBtn.addEventListener('click', () => loadSample());
  E.clearBtn.addEventListener('click', clearAll);
  E.submitBtn.addEventListener('click', () => { if (S.running) stopRun(); else submit(); });

  E.form.addEventListener('focusout', () => {
    if (!S.submitted) return;
    S.clientErrors = validate(readInputs());
    renderErrors();
  });
  window.addEventListener('resize', () => autogrowAll());
}

function clampN(v) {
  const L = S.cfg.limits;
  return clamp(v, L.min_candidates, L.max_candidates);
}

function setN(v, { write = true, silent = false } = {}) {
  const L = S.cfg.limits;
  S.n = v;
  if (write && Number.isFinite(v)) E.nInput.value = String(v);
  E.nDec.disabled = Number.isFinite(v) && v <= L.min_candidates;
  E.nInc.disabled = Number.isFinite(v) && v >= L.max_candidates;
  if (!silent) onFormInput('n');
}

function setMode(mode) {
  S.mode = mode === 'open' ? 'open' : 'given';
  for (const r of E.modeRadios) r.checked = r.value === S.mode;
  E.givenPanel.hidden = S.mode !== 'given';
  E.openPanel.hidden = S.mode !== 'open';
  hideReplaceConfirm();
  onFormInput('mode');
}

function onFormInput(field) {
  if (field === 'options') {
    for (const k of [...S.serverErrors.keys()]) if (k.startsWith('options')) S.serverErrors.delete(k);
  } else {
    S.serverErrors.delete(field);
    if (field === 'case' || field === 'question') S.serverErrors.delete('case');
  }
  if (S.submitted) {
    const fresh = validate(readInputs());
    // While typing, only update or clear messages that are already showing.
    for (const k of [...S.clientErrors.keys()]) {
      if (fresh.has(k)) S.clientErrors.set(k, fresh.get(k)); else S.clientErrors.delete(k);
    }
  }
  renderErrors();
  renderStale();
  renderSamples();
}

function autogrow(el) {
  if (!el || el.offsetParent === null) return;
  el.style.height = 'auto';
  const max = el === E.case ? Math.round(window.innerHeight * 0.6) : 320;
  const needed = el.scrollHeight + 2;
  el.style.height = `${Math.min(needed, max)}px`;
  el.classList.toggle('is-scrolling', needed > max);
}
function autogrowAll() { autogrow(E.case); autogrow(E.question); }

function updateCounters() {
  const L = S.cfg.limits;
  const n = cpLen(E.case.value);
  const max = L.max_case_chars;
  E.caseCounter.textContent = `${fmtInt(n)} / ${fmtInt(max)}`;
  E.caseCounter.classList.toggle('is-warn', n >= 0.9 * max && n <= max);
  E.caseCounter.classList.toggle('is-danger', n > max);
  const q = cpLen(E.question.value);
  const qmax = L.max_question_chars;
  E.questionCounter.hidden = q < 0.8 * qmax;
  E.questionCounter.textContent = `${fmtInt(q)} / ${fmtInt(qmax)}`;
  E.questionCounter.classList.toggle('is-warn', q >= 0.9 * qmax && q <= qmax);
  E.questionCounter.classList.toggle('is-danger', q > qmax);
}

// ----- Option rows -----
function renderOptionRows(focusIdx = null) {
  const L = S.cfg.limits;
  const ol = E.optionRows;
  ol.replaceChildren();
  S.options.forEach((val, i) => {
    const letter = LETTERS[i];
    const input = h('input', {
      type: 'text', class: 'text-input', id: `opt-${i}`, autocomplete: 'off', spellcheck: 'false',
      'aria-label': `Option ${letter}`, 'aria-describedby': `opt-err-${i}`, enterkeyhint: 'next',
    });
    input.value = val;
    input.addEventListener('input', () => { S.options[i] = input.value; onFormInput('options'); });
    input.addEventListener('keydown', (e) => onOptionKey(e, i, input));
    input.addEventListener('paste', (e) => onOptionPaste(e, i));
    const rm = h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove option ${letter}`, title: 'Remove' }, icon('x'));
    rm.addEventListener('click', () => removeOption(i));
    const err = h('p', { class: 'field-error', id: `opt-err-${i}`, hidden: true });
    ol.append(h('li', { class: 'option-row' }, h('span', { class: 'letter-badge', 'aria-hidden': 'true' }, letter), input, rm, err));
  });
  const full = S.options.length >= L.max_options;
  E.addOption.disabled = full;
  E.optionsCount.hidden = !full;
  E.optionsCount.textContent = `${S.options.length} / ${L.max_options}`;
  if (S.submitted) S.clientErrors = validate(readInputs());
  renderErrors();
  if (focusIdx != null) {
    const el = ol.children[focusIdx] && ol.children[focusIdx].querySelector('input');
    if (el) {
      el.focus();
      const end = el.value.length;
      try { el.setSelectionRange(end, end); } catch { /* not a text input */ }
    }
  }
}

function onOptionKey(e, i, input) {
  if (e.isComposing) return;
  if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    addOption(i + 1);
  } else if (e.key === 'Backspace' && input.value === '' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (S.options.length > 2) { e.preventDefault(); removeOption(i, true); }
    else if (i > 0) { e.preventDefault(); focusOption(i - 1); }
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    moveOption(i, e.key === 'ArrowUp' ? -1 : 1);
  }
}

function onOptionPaste(e, i) {
  const text = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
  if (!/[\r\n]/.test(text)) return;
  e.preventDefault();
  const L = S.cfg.limits;
  const lines = text.split(/\r\n|\r|\n/).map(stripListMarker).filter(Boolean);
  if (!lines.length) return;
  const curEmpty = !S.options[i].trim();
  const room = L.max_options - S.options.length + (curEmpty ? 1 : 0);
  const take = lines.slice(0, Math.max(0, room));
  if (!take.length) { toast(`All ${L.max_options} option rows are in use.`); return; }
  if (curEmpty) S.options.splice(i, 1, ...take); else S.options.splice(i + 1, 0, ...take);
  const lastIdx = curEmpty ? i + take.length - 1 : i + take.length;
  renderOptionRows(lastIdx);
  onFormInput('options');
  if (lines.length > take.length) {
    const left = lines.length - take.length;
    toast(`${left} ${plural(left, 'line was', 'lines were')} not added: the limit is ${L.max_options} options.`);
  }
}

function focusOption(i) {
  const el = E.optionRows.children[i] && E.optionRows.children[i].querySelector('input');
  if (el) { el.focus(); const end = el.value.length; try { el.setSelectionRange(end, end); } catch { /* ignore */ } }
}

function addOption(at) {
  const L = S.cfg.limits;
  if (S.options.length >= L.max_options) return;
  S.options.splice(at, 0, '');
  renderOptionRows(at);
  onFormInput('options');
}

function removeOption(i, focusPrev = false) {
  if (S.options.length <= 2) {
    S.options[i] = '';
    renderOptionRows(i);
  } else {
    S.options.splice(i, 1);
    renderOptionRows(focusPrev ? Math.max(0, i - 1) : Math.min(i, S.options.length - 1));
  }
  onFormInput('options');
}

function moveOption(i, d) {
  const j = i + d;
  if (j < 0 || j >= S.options.length) return;
  [S.options[i], S.options[j]] = [S.options[j], S.options[i]];
  renderOptionRows(j);
  onFormInput('options');
}

function presetYesNo() {
  const filled = S.options.filter((v) => v.trim()).length;
  if (S.options.length === 2 && normText(S.options[0]) === 'yes' && normText(S.options[1]) === 'no') return;
  if (filled > 0) {
    E.replaceText.textContent = `Replace ${filled} ${plural(filled, 'option', 'options')}?`;
    E.replaceConfirm.hidden = false;
    E.replaceYes.focus();
    return;
  }
  applyYesNo();
}

function applyYesNo() {
  hideReplaceConfirm();
  S.options = ['Yes', 'No'];
  renderOptionRows();
  onFormInput('options');
}

function hideReplaceConfirm() { if (E.replaceConfirm) E.replaceConfirm.hidden = true; }

// ----- Inputs and validation -----
function effectiveOptions() {
  const vals = S.options.map((v) => v.trim());
  let end = vals.length;
  while (end > 0 && !vals[end - 1]) end -= 1; // trailing empty rows are not sent
  return vals.slice(0, end);
}

function readInputs() {
  const inp = { case: E.case.value.trim(), question: E.question.value.trim(), mode: S.mode };
  if (S.mode === 'given') inp.options = effectiveOptions();
  else inp.n = S.n;
  return inp;
}

function signature(inp) {
  return JSON.stringify([inp.case, inp.question, inp.mode, inp.mode === 'given' ? inp.options : inp.n]);
}

function dupKey(t) { return normalizeOption(t) || t; }

function validate(inp) {
  const L = S.cfg.limits;
  const m = new Map();
  const cl = cpLen(inp.case);
  if (!inp.case) m.set('case', 'Required');
  else if (cl < L.min_case_chars) m.set('case', `At least ${fmtInt(L.min_case_chars)} characters`);
  else if (cl > L.max_case_chars) m.set('case', `At most ${fmtInt(L.max_case_chars)} characters`);
  if (!inp.question) m.set('question', 'Required');
  else if (cpLen(inp.question) > L.max_question_chars) m.set('question', `At most ${fmtInt(L.max_question_chars)} characters`);
  if (inp.mode === 'given') {
    const seen = new Map();
    inp.options.forEach((t, i) => {
      const k = `options[${i}]`;
      if (!t) { m.set(k, 'Empty option'); return; }
      if (cpLen(t) > L.max_option_chars) { m.set(k, `At most ${fmtInt(L.max_option_chars)} characters`); return; }
      const key = dupKey(t);
      if (seen.has(key)) m.set(k, `Same as option ${LETTERS[seen.get(key)]}`);
      else seen.set(key, i);
    });
    if (inp.options.filter(Boolean).length < 2) m.set('options', 'At least 2 options');
    else if (inp.options.length > L.max_options) m.set('options', `At most ${L.max_options} options`);
  } else {
    const n = inp.n;
    if (!Number.isInteger(n) || n < L.min_candidates || n > L.max_candidates) {
      m.set('n', `Choose between ${L.min_candidates} and ${L.max_candidates} candidates`);
    }
  }
  return m;
}

function fieldKey(raw) {
  const f = String(raw || '').replace(/^body\./, '');
  const m = /^options(?:\[(\d+)\]|\.(\d+))$/.exec(f);
  if (m) return `options[${m[1] ?? m[2]}]`;
  if (['case', 'question', 'options', 'n'].includes(f)) return f;
  return null;
}

function problemText(key, problem) {
  const L = S.cfg.limits;
  const p = String(problem || '');
  const isRow = key.startsWith('options[');
  if (p.startsWith('duplicate_of:')) return `Same as option ${p.slice('duplicate_of:'.length)}`;
  switch (p) {
    case 'required': return isRow ? 'Empty option' : 'Required';
    case 'too_long':
      if (key === 'case') return `At most ${fmtInt(L.max_case_chars)} characters`;
      if (key === 'question') return `At most ${fmtInt(L.max_question_chars)} characters`;
      if (isRow) return `At most ${fmtInt(L.max_option_chars)} characters`;
      return 'Too long';
    case 'too_short':
      if (key === 'case') return `At least ${fmtInt(L.min_case_chars)} characters`;
      if (key === 'options') return 'At least 2 options';
      return 'Too short';
    case 'reserved': return "'Something else' is added automatically";
    case 'too_many': return key === 'n' ? `At most ${L.max_candidates} candidates` : `At most ${L.max_options} options`;
    case 'too_few': return key === 'n' ? `At least ${L.min_candidates} candidates` : 'At least 2 options';
    default: return 'Check this field';
  }
}

function errorTarget(key) {
  if (key === 'case') return { input: E.case, err: E.caseError };
  if (key === 'question') return { input: E.question, err: E.questionError };
  if (key === 'options') return { input: null, err: E.optionsError };
  if (key === 'n') return { input: E.nInput, err: E.nError, wrap: E.nStepper };
  const m = /^options\[(\d+)\]$/.exec(key);
  if (m) {
    const row = E.optionRows.children[Number(m[1])];
    if (row) return { input: row.querySelector('input'), err: row.querySelector('.field-error') };
  }
  return null;
}

function setErr(el, msg) {
  if (!el) return;
  el.replaceChildren();
  if (msg) el.append(icon('alert-triangle', 'icon--sm'), h('span', null, msg));
  el.hidden = !msg;
}

function effectiveErrors() { return new Map([...S.clientErrors, ...S.serverErrors]); }

function renderErrors() {
  const errs = effectiveErrors();
  const keys = ['case', 'question', 'options', 'n', ...S.options.map((_, i) => `options[${i}]`)];
  for (const k of keys) {
    const t = errorTarget(k);
    if (!t) continue;
    const msg = errs.get(k) || '';
    setErr(t.err, msg);
    if (t.input) t.input.setAttribute('aria-invalid', msg ? 'true' : 'false');
    if (t.wrap) t.wrap.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
}

function focusFirstError() {
  const errs = effectiveErrors();
  const order = ['case', 'question'];
  if (S.mode === 'given') order.push(...S.options.map((_, i) => `options[${i}]`), 'options');
  else order.push('n');
  for (const k of order) {
    if (!errs.has(k)) continue;
    if (k === 'options') {
      const inputs = [...E.optionRows.querySelectorAll('input')];
      (inputs.find((x) => !x.value.trim()) || inputs[0] || E.addOption).focus();
    } else {
      const t = errorTarget(k);
      if (t && t.input) t.input.focus();
    }
    return;
  }
}

function applyServerFieldErrors(e) {
  if (e.code === 'case_too_long' || e.code === 'unsupported_input') {
    S.serverErrors.set('case', e.info.message || FIXED[e.code]);
    renderErrors();
    return true;
  }
  if (e.code !== 'invalid_input') return false;
  const fields = Array.isArray(e.info.fields) ? e.info.fields : [];
  if (!fields.length) return false;
  const mapped = [];
  for (const f of fields) {
    let key = fieldKey(f && f.field);
    if (!key) return false;
    // In open mode the options are the model's candidates: report them on the candidate stepper.
    if (S.mode === 'open' && key.startsWith('options')) key = 'n';
    mapped.push([key, problemText(key, f.problem)]);
  }
  for (const [k, msg] of mapped) S.serverErrors.set(k, msg);
  renderErrors();
  return true;
}

// ----- Samples, clear, undo -----
/** The sample questions offered above the form: SAMPLES (from published medical question sets), preceded on the
 *  studio's own page with the mock backend by that backend's own fictional sample when it is not one of them. The
 *  demo build offers SAMPLES only (its simulated backend reports the same fictional sample; the demo's chips are the
 *  sample questions, in their order). */
function samples() {
  const srv = S.cfg.mock && S.cfg.mock.sample;
  const ok = srv && typeof srv.case === 'string' && typeof srv.question === 'string'
    && Array.isArray(srv.options) && srv.options.length >= 2;
  if (DEMO_BUILD || !ok || SAMPLES.some((x) => x.case === srv.case)) return SAMPLES;
  const label = typeof srv.label === 'string' && srv.label.trim() ? srv.label.trim() : 'Fictional sample';
  return [{ label, mode: 'given', case: srv.case, question: srv.question, options: srv.options.map(String) }, ...SAMPLES];
}

/** One chip per sample scenario, in the form's samples box and (compact) in the summary card shown after a run, so
 *  another scenario is one click away from a result too. Rebuilt only when the list changes (so a focused chip keeps
 *  focus); the loaded sample's chip carries aria-current until the case is edited. */
function renderSamplePicks() {
  const list = samples();
  const key = list.map((x) => x.label).join('\u0001');
  const hosts = [E.samplePicks, E.summaryPicks].filter(Boolean);
  if (key !== S.samplesKey) {
    S.samplesKey = key;
    for (const host of hosts) {
      const fromSummary = host === E.summaryPicks;
      host.replaceChildren(...list.map((x, i) => {
        const b = h('button', { type: 'button', class: 'chip-btn sample-pick', title: `Load the sample question “${x.label}”` }, x.label);
        b.addEventListener('click', () => loadSample(i, { fromSummary }));
        return b;
      }));
    }
  }
  const current = E.sampleChip.hidden ? null : S.sampleLoaded;
  for (const host of hosts) {
    [...host.children].forEach((b, i) => {
      if (current === i) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
    });
  }
}

function formIsEmpty() {
  return !E.case.value.trim() && !E.question.value.trim() && !S.options.some((v) => v.trim()) && !S.run;
}

/** Whether the form holds input of the person's own: anything other than nothing or an unedited sample. Loading a
 *  sample over such input offers Undo. */
function formHasOwnInput() {
  if (!E.case.value.trim() && !E.question.value.trim() && !S.options.some((v) => v.trim())) return false;
  const s = !E.sampleChip.hidden && Number.isInteger(S.sampleLoaded) ? samples()[S.sampleLoaded] : null;
  if (!s || E.case.value !== s.case || E.question.value !== s.question || S.mode !== s.mode) return true;
  if (s.mode === 'given') return S.options.length !== s.options.length || S.options.some((v, i) => v !== s.options[i]);
  return S.n !== s.n;
}

/** The empty-state callout ("New here? ...") shows only while the form is empty; the sample button and chips stay. */
function renderSamples() {
  if (!E.samples) return;
  const empty = formIsEmpty();
  E.samplesCallout.hidden = !empty;
  E.samples.classList.toggle('is-compact', !empty);
}

/** What Undo restores after Clear or after a sample replaced the person's own input. */
function snapshotForm(kind) {
  return {
    kind, case: E.case.value, question: E.question.value, mode: S.mode, options: [...S.options], n: S.n,
    run: S.run, collapsed: E.form.hidden, sample: !E.sampleChip.hidden, sampleLoaded: S.sampleLoaded,
    submitted: S.submitted,
  };
}

/** The "... · Undo" toast for snapshot ``snap`` (S.undo). A toast that expires or is replaced forgets only its own
 *  snapshot, never a newer one. */
function offerUndo(text, snap) {
  toast(text, {
    action: 'Undo',
    onAction: undoClear,
    duration: 8000,
    onExpire: () => { if (S.undo === snap) S.undo = null; },
  });
}

/** Loads sample ``idx`` (a chip), or the next one in turn (the "Try a sample question" button). Input of the
 *  person's own is never lost: it is kept for Undo (the "Replaced your case" toast), as Clear does. */
function loadSample(idx = null, { fromSummary = false } = {}) {
  const list = samples();
  const i = Number.isInteger(idx) ? clamp(idx, 0, list.length - 1) : S.sampleIdx % list.length;
  const s = list[i];
  if (S.running) stopRun({ silent: true });
  const own = formHasOwnInput();
  if (own) S.undo = snapshotForm('sample');
  S.sampleIdx = i + 1;
  S.sampleLoaded = i;
  if (E.form.hidden) expandForm();
  E.case.value = s.case;
  E.question.value = s.question;
  if (s.mode === 'given') { S.options = [...s.options]; renderOptionRows(); }
  else { S.nTouched = true; setN(s.n, { silent: true }); }
  setMode(s.mode);
  E.sampleChip.hidden = false;
  S.clientErrors.clear();
  S.serverErrors.clear();
  updateCounters();
  autogrowAll();
  renderErrors();
  renderStale();
  renderSamplePicks();
  renderSamples();
  E.sampleBtn.title = `Loaded sample question ${i + 1} of ${list.length}: ${s.label}`;
  if (fromSummary) {
    // The clicked chip was in the summary card, now hidden: keep focus on the same chip in the form's samples box.
    const twin = E.samplePicks && E.samplePicks.children[i];
    if (twin) twin.focus({ preventScroll: true });
    E.samples.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
  }
  if (own) offerUndo('Replaced your case with a sample question', S.undo);
  announce(`Sample question loaded: ${s.label}.`);
}

function clearAll() {
  const any = E.case.value || E.question.value || S.options.some((v) => v.trim()) || S.run;
  if (!any) return;
  if (S.running) stopRun({ silent: true });
  S.undo = snapshotForm('clear');
  E.case.value = '';
  E.question.value = '';
  S.options = ['', ''];
  S.run = null;
  S.view = null;
  S.submitted = false;
  S.clientErrors.clear();
  S.serverErrors.clear();
  E.sampleChip.hidden = true;
  hideReplaceConfirm();
  hideResults();
  E.summary.hidden = true;
  E.form.hidden = false;
  E.form.classList.remove('is-leaving');
  renderOptionRows();
  updateCounters();
  autogrowAll();
  renderErrors();
  renderSamplePicks();
  renderSamples();
  offerUndo('Cleared', S.undo);
}

/** Undo for Clear and for a sample that replaced the person's input: restores the case, question, mode, options and
 *  candidate count, and the result shown then (after a sample, only while it is still the current result). */
function undoClear() {
  const u = S.undo;
  if (!u) return;
  S.undo = null;
  E.case.value = u.case;
  E.question.value = u.question;
  S.options = u.options;
  S.n = u.n;
  setN(u.n, { silent: true });
  setMode(u.mode);
  renderOptionRows();
  E.sampleChip.hidden = !u.sample;
  S.sampleLoaded = u.sampleLoaded;
  S.submitted = u.submitted;
  updateCounters();
  const restoreRun = u.run && (u.kind !== 'sample' || S.run === u.run);
  if (restoreRun) {
    S.run = u.run;
    showResults();
    renderResults();
    if (u.collapsed) {
      E.form.hidden = true;
      renderSummary();
      E.summary.hidden = false;
    }
  }
  autogrowAll();
  renderStale();
  renderSamplePicks();
  renderSamples();
  announce(u.kind === 'sample' ? 'Your case is back.' : 'Restored.');
}

// ===========================================================================
// Run flow
// ===========================================================================
function submit() {
  if (!S.configLoaded) {
    // Never run with the built-in defaults: they would mislabel the backend and the limits.
    loadConfig().then(() => {
      if (S.configLoaded) submit();
      else toast("Can't load Decision Studio's configuration. Is the studio server running?", { iconName: 'alert-triangle' });
    });
    return;
  }
  hideReplaceConfirm();
  S.submitted = true;
  S.serverErrors.clear();
  const inp = readInputs();
  S.clientErrors = validate(inp);
  renderErrors();
  if (S.clientErrors.size) { focusFirstError(); return; }
  startRun(inp);
}

function newRun(inp) {
  S.seq += 1;
  return {
    seq: S.seq,
    inputs: inp,
    sig: signature(inp),
    ctrls: new Set(),
    t0: performance.now(),
    stage: inp.mode === 'open' ? 'candidates' : 'decide',
    ratAttempt: 0,
    nScoring: inp.mode === 'given' ? inp.options.length : null,
    candidates: null,
    decideReq: null,
    decide: null,
    decidedWall: null,
    finishedPerf: null,
    endPerf: null,
    endWall: null,
    probs: { state: 'loading' },
    rationale: { state: 'loading' },
    testing: { state: 'loading' },
    evidence: { state: 'idle' }, // the cited rationale: only on request ("Cite evidence"); a new run clears it
    error: null,
  };
}

function startRun(inp) {
  if (S.run) for (const c of S.run.ctrls) c.abort();
  const run = newRun(inp);
  S.run = run;
  S.view = null;
  S.showHidden = false;
  S.showRaw = false;
  showResults();
  renderResults();
  updateRunning();
  // Progress must be visible: the results sit below a tall form, so bring the run rule into view now.
  requestAnimationFrame(() => { if (isCurrent(run)) scrollToResultsIfNeeded(); });
  execute(run);
}

async function execute(run) {
  const inp = run.inputs;
  try {
    let options = inp.options;
    if (inp.mode === 'open') {
      const c = await runFetch(run, API.candidates, { case: inp.case, question: inp.question, n: inp.n });
      run.candidates = c;
      options = Array.isArray(c.candidates) ? c.candidates : [];
      run.stage = 'decide';
      run.nScoring = options.length + 1;
      renderProbs();
      renderRunMeta();
    }
    run.decideReq = { case: inp.case, question: inp.question, mode: inp.mode, options };
    const d = await runFetch(run, API.decide, run.decideReq);
    run.decide = d;
    run.decidedWall = Date.now();
    syncBackend(d.backend);
    run.probs = { state: 'ok' };
    renderProbs({ animate: true });
    renderRationale();
    renderTesting();
    renderRunMeta();
    announceDecide(run);
    collapseForm();
    startRationale(run);
    startTesting(run, false);
  } catch (e) {
    if (!isCurrent(run) || (e && e.name === 'StaleRun')) return;
    if (e && e.name === 'AbortError') { markStopped(run); return; }
    handleStageError(run, e instanceof ApiError ? e : new ApiError(0, { code: 'internal' }));
  }
}

function handleStageError(run, e) {
  run.endPerf = performance.now();
  run.endWall = Date.now();
  if (FIELD_CODES.has(e.code) && applyServerFieldErrors(e)) {
    S.run = null;
    S.view = null;
    hideResults();
    scheduleRunningUpdate();
    focusFirstError();
    return;
  }
  run.error = e;
  run.probs = { state: 'error' };
  run.rationale = { state: 'idle' };
  run.testing = { state: 'idle' };
  run.evidence = { state: 'idle' };
  renderResults();
  scheduleRunningUpdate();
}

async function startRationale(run, { retry = false } = {}) {
  if (!isCurrent(run) || !run.decide) return;
  if (retry) {
    run.ratAttempt = Math.min(MAX_RATIONALE_ATTEMPT, run.ratAttempt + 1);
    // a revision with cited evidence belonged to the previous rationale: cleared (one in flight is dropped)
    if (run.evidence.state !== 'idle') { run.evidence = { state: 'idle' }; renderEvidence(); }
  }
  if ((S.cfg.rationale && S.cfg.rationale.mode) === 'off') {
    run.rationale = { state: 'off', data: { mode: 'off' } };
    renderRationale();
    finishCheck(run);
    return;
  }
  run.rationale = { state: 'loading' };
  renderRationale();
  renderRunMeta();
  try {
    const data = await runFetch(run, API.rationale, { ...run.decideReq, run_token: run.decide.run_token, attempt: run.ratAttempt });
    run.rationale = { state: data.state || 'error', data };
    announce(data.state === 'ok' ? 'Rationale ready.' : data.state === 'off' ? 'Rationale is turned off.' : 'Rationale not available.');
  } catch (e) {
    if (!isCurrent(run) || (e && e.name === 'StaleRun')) return;
    if (e && e.name === 'AbortError') run.rationale = { state: 'stopped' };
    else if (TOKEN_CODES.has(e.code)) run.rationale = { state: 'token', error: e };
    else run.rationale = { state: 'error', data: { code: e.code }, error: e };
  }
  renderRationale();
  finishCheck(run);
}

async function startTesting(run, override) {
  if (!isCurrent(run) || !run.decide) return;
  run.testing = { state: 'loading', override };
  renderTesting();
  renderRunMeta();
  try {
    const data = await runFetch(run, API.testing, { ...run.decideReq, run_token: run.decide.run_token, override: !!override });
    run.testing = { state: data.state || 'error', data };
    const n = Array.isArray(data.items) ? data.items.length : 0;
    if (data.state === 'ok') announce(`${n} testing ${plural(n, 'suggestion', 'suggestions')} ready.`);
    else if (data.state === 'gated') announce('No further testing suggested.');
    else if (data.state === 'empty') announce('No testing suggestions found.');
    else announce('Testing suggestions not available.');
  } catch (e) {
    if (!isCurrent(run) || (e && e.name === 'StaleRun')) return;
    if (e && e.name === 'AbortError') run.testing = { state: 'stopped' };
    else if (TOKEN_CODES.has(e.code)) run.testing = { state: 'token', error: e };
    else run.testing = { state: 'error', data: { error_class: clientErrorLabel(e) } };
  }
  renderTesting();
  finishCheck(run);
}

const EVIDENCE_STATES = new Set(['ok', 'empty', 'error', 'disabled']);

/** The /api/evidence request body: the run's request and token, plus the rationale the page shows now (its text and
 *  its "Try again" attempt), which the model revises with the evidence it retrieves. */
export function evidenceRequest(decideReq, runToken, rationaleText, attempt) {
  return { ...decideReq, run_token: runToken, rationale_text: String(rationaleText), rationale_attempt: attempt };
}

/** The rationale text "Cite evidence" revises: the shown rationale's, or null when none is shown. */
function shownRationaleText(run) {
  const r = run && run.rationale;
  return r && r.state === 'ok' && r.data && typeof r.data.text === 'string' && r.data.text.trim() ? r.data.text : null;
}

/** "Cite evidence": one /api/evidence request at a time for the current run (same request and run token as the
 *  rationale, plus the shown rationale's text and attempt). The model revises that rationale with the evidence; the
 *  original stays as it is and the revision renders in its own block below it. A "Try again" on the rationale clears
 *  the revision (it belonged to the previous text) and drops a revision still in flight. */
async function startEvidence(run) {
  if (!isCurrent(run) || !run.decide || run.probs.state !== 'ok') return;
  if (run.evidence.state === 'loading') return;                  // one request at a time
  if (run.evidence.state === 'ok') { focusEvidence(); return; }  // already shown: go to it
  const text = shownRationaleText(run);
  if (text == null) return;                                      // nothing to revise
  const pending = { state: 'loading', attempt: run.ratAttempt, sent: text };
  run.evidence = pending;
  renderEvidence();
  renderRunMeta();
  announce('Searching PubMed…');
  let next;
  let said = null;
  try {
    const data = await runFetch(run, API.evidence, evidenceRequest(run.decideReq, run.decide.run_token, text, run.ratAttempt));
    let state = EVIDENCE_STATES.has(data.state) ? data.state : 'error';
    // an "ok" without text or without a reference to show is not a cited rationale
    if (state === 'ok' && (typeof data.text !== 'string' || !data.text.trim() || !evidenceRefs(data.references).length)) {
      state = 'empty';
      data.code = data.code || 'evidence_no_valid_citations';
    }
    next = { state, data, attempt: pending.attempt, sent: text };
    said = state === 'ok' ? 'Rationale revised with cited evidence ready.' : 'Rationale revised with cited evidence not available.';
  } catch (e) {
    if (!isCurrent(run) || (e && e.name === 'StaleRun')) return;
    if (e && e.name === 'AbortError') next = { state: 'stopped' };
    else if (TOKEN_CODES.has(e.code)) next = { state: 'token', error: e };
    else next = { state: 'error', data: { code: e.code }, error: e };
  }
  if (run.evidence !== pending) return;                          // the rationale changed meanwhile: not for it
  run.evidence = next;
  if (said) announce(said);
  // the button keeps focus while the request runs (aria-disabled, never removed); the result then takes it, unless
  // the reader has moved on
  const active = document.activeElement;
  const follow = !active || active === document.body || active === E.evBtn;
  renderEvidence();
  finishCheck(run);
  if (follow && isCurrent(run)) focusEvidence();
}

function focusEvidence() {
  if (!E.evSection || E.evSection.hidden) return;
  E.evHeading.focus({ preventScroll: true });
  E.evSection.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
}

function clientErrorLabel(e) {
  if (!e) return 'error';
  if (e.code === 'studio_unreachable') return "Decision Studio's server unreachable";
  if (e.status) return `HTTP ${e.status}`;
  return e.code || 'error';
}

function finishCheck(run) {
  if (!isCurrent(run)) return;
  if (run.probs.state === 'ok' && run.rationale.state !== 'loading' && run.testing.state !== 'loading' && !run.finishedPerf) {
    run.finishedPerf = performance.now();
  }
  renderRunMeta();
}

function markStopped(run) {
  if (!run) return;
  let changed = false;
  for (const k of ['probs', 'rationale', 'testing', 'evidence']) {
    if (run[k].state === 'loading') { run[k] = { state: 'stopped' }; changed = true; }
  }
  if (!run.endPerf) { run.endPerf = performance.now(); run.endWall = Date.now(); }
  if (run.probs.state === 'ok' && !run.finishedPerf) run.finishedPerf = performance.now();
  if (changed && isCurrent(run)) renderResults();
}

function stopRun({ silent = false } = {}) {
  const run = S.run;
  if (!run || !run.ctrls.size) return;
  for (const c of run.ctrls) c.abort();
  run.ctrls.clear();
  markStopped(run);
  updateRunning();
  if (!silent) toast('Stopped', { iconName: 'stop' });
}

let runningTimer = null;
function scheduleRunningUpdate() {
  // Deferred so the gap between one request ending and the next starting does not flicker the UI.
  if (runningTimer) return;
  runningTimer = setTimeout(() => { runningTimer = null; updateRunning(); }, 0);
}

function updateRunning() {
  const run = S.run;
  const running = !!run && run.ctrls.size > 0;
  if (running !== S.running) {
    S.running = running;
    E.submitSpinner.hidden = !running;
    E.submitLabel.textContent = running ? 'Stop' : 'Estimate probabilities';
    E.submitKbd.textContent = running ? 'Esc' : (S.isMac ? '⌘↵' : 'Ctrl ↵');
    E.submitBtn.classList.toggle('is-running', running);
    if (running && !S.metaTimer) S.metaTimer = setInterval(renderRunMeta, 100);
    if (!running && S.metaTimer) { clearInterval(S.metaTimer); S.metaTimer = null; }
  }
  renderRunMeta();
}

function announceDecide(run) {
  const vm = probModel(run.decide, run.inputs.mode);
  if (!vm.leader) return;
  announce(`Probabilities ready. Most likely: ${vm.leader.text}, ${pctSpeech(vm.leader.display)}.`);
}

// ----- Form collapse / expand -----
function collapseForm() {
  if (E.form.hidden) return;
  if (S.prefs.keepOpen) { scrollToResultsIfNeeded(); return; }
  const active = document.activeElement;
  // Never collapse the form under someone who is editing it: focus in a text field AND inputs changed since the
  // run started. A run started with the shortcut from the Case box (nothing typed since) still collapses.
  const typing = active && E.form.contains(active) && (active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && /^(text|number)$/.test(active.type)));
  if (typing && S.run && signature(readInputs()) !== S.run.sig) {
    renderStale();
    return;
  }
  const hadFocus = active && E.form.contains(active);
  const done = () => {
    if (!S.run || !S.run.decide) { E.form.classList.remove('is-leaving'); return; }
    E.form.hidden = true;
    E.form.classList.remove('is-leaving');
    renderSummary();
    E.summary.hidden = false;
    E.summary.classList.remove('enter');
    void E.summary.offsetWidth;
    E.summary.classList.add('enter');
    if (hadFocus) E.summaryEdit.focus({ preventScroll: true });
    renderStale();
    scrollToResultsIfNeeded();
  };
  if (reducedMotion()) { done(); return; }
  E.form.classList.add('is-leaving');
  setTimeout(done, 200);
}

function expandForm(focusEl) {
  E.summary.hidden = true;
  E.form.hidden = false;
  E.form.classList.remove('is-leaving');
  E.form.classList.remove('enter');
  void E.form.offsetWidth;
  E.form.classList.add('enter');
  autogrowAll();
  renderStale();
  if (focusEl) focusEl.focus();
}

function renderSummary() {
  const run = S.run;
  if (!run) return;
  E.summaryCase.textContent = run.inputs.case;
  E.summaryQuestion.textContent = run.inputs.question;
  if (run.inputs.mode === 'given') {
    E.summaryMeta.textContent = `Given options · ${run.inputs.options.length}`;
  } else {
    const n = run.candidates && Array.isArray(run.candidates.candidates) ? run.candidates.candidates.length : run.inputs.n;
    E.summaryMeta.textContent = `Open differential · ${n} ${plural(n, 'candidate', 'candidates')}`;
  }
}

function scrollToResultsIfNeeded() {
  const r = E.results.getBoundingClientRect();
  const headerH = E.header.getBoundingClientRect().height;
  if (r.top >= headerH && r.top <= window.innerHeight - 160) return;
  window.scrollTo({ top: window.scrollY + r.top - headerH - 16, behavior: reducedMotion() ? 'auto' : 'smooth' });
}

function showResults() { E.results.hidden = false; E.skip.hidden = false; }
function hideResults() { E.results.hidden = true; E.skip.hidden = true; E.summary.hidden = true; E.form.hidden = false; }

function renderStale() {
  const run = S.run;
  const show = !!run && run.probs.state === 'ok' && !E.form.hidden && signature(readInputs()) !== run.sig;
  E.stale.hidden = !show;
}

// ===========================================================================
// Results rendering
// ===========================================================================
function bindResults() {
  E.summaryEdit.addEventListener('click', () => expandForm(E.case));
  E.summaryRerun.addEventListener('click', submit);
  E.staleRerun.addEventListener('click', submit);
  E.copyBtn.addEventListener('click', copyResult);
}

function renderResults(opts = {}) {
  renderStale();
  renderRunMeta();
  renderBanner();
  renderProbs(opts);
  renderRationale();
  renderEvidence();
  renderTesting();
}

function renderRunMeta() {
  const run = S.run;
  const el = E.runMeta;
  if (!el) return;
  el.replaceChildren();
  if (!run) { E.copyBtn.disabled = true; return; }
  const now = performance.now();
  let text;
  let live = false;
  if (run.probs.state === 'loading') {
    live = true;
    text = run.stage === 'candidates'
      ? `Proposing candidates… ${secs(now - run.t0)}`
      : `Scoring ${run.nScoring} options… ${secs(now - run.t0)}`;
  } else if (run.probs.state === 'error') {
    text = `No result · ${clock(run.endWall || Date.now())} · ${secs((run.endPerf || now) - run.t0)}`;
  } else if (run.probs.state === 'stopped') {
    text = `Stopped · ${clock(run.endWall || Date.now())} · ${secs((run.endPerf || now) - run.t0)}`;
  } else {
    const pending = [];
    if (run.rationale.state === 'loading') pending.push('Writing rationale');
    if (run.testing.state === 'loading') pending.push('Checking tests');
    if (run.evidence.state === 'loading') pending.push('Searching PubMed');
    if (pending.length && S.running) {
      live = true;
      text = run.finishedPerf ? `${pending.join(' · ')}…` : `${pending.join(' · ')} · ${secs(now - run.t0)}`;
    } else {
      text = CLINICIAN_VIEW
        ? `RESULT · ${clock(run.decidedWall || Date.now())} · ${modelLabel()}`
        : `RESULT · ${clock(run.decidedWall || Date.now())} · ${secs((run.finishedPerf || run.endPerf || now) - run.t0)} · ${modelLabel()}`;
    }
  }
  if (live) el.append(h('span', { class: 'run-pulse', 'aria-hidden': 'true' }));
  el.append(h('span', null, text));
  E.copyBtn.disabled = !(run.decide && run.probs.state === 'ok');
}

function renderBanner() {
  const el = E.banner;
  el.replaceChildren();
  const run = S.run;
  const e = run && run.probs.state === 'error' ? run.error : null;
  el.hidden = !e;
  if (!e) return;
  const code = e.code;
  const body = h('div', { class: 'banner-body' }, h('p', { class: 'banner-title' }, e.info.message || FIXED[code] || FIXED.internal));
  if (CAUSE[code]) body.append(h('p', { class: 'banner-cause' }, CAUSE[code]));
  if (e.info.request_id) body.append(h('p', { class: 'banner-req' }, `Request ${e.info.request_id}`));
  const actions = h('div', { class: 'banner-actions' });
  if (RETRYABLE.has(code)) actions.append(button('Retry', 'btn btn--outline btn--sm', submit));
  if (code === 'candidates_unparsable' || code === 'too_few_candidates') {
    actions.append(button('Switch to Given options', 'btn btn--ghost btn--sm', switchToGiven));
  }
  if (actions.childElementCount) body.append(actions);
  el.append(icon('alert-triangle'), body);
}

function switchToGiven() {
  setMode('given');
  if (E.form.hidden) expandForm();
  const first = E.optionRows.querySelector('input');
  if (first) first.focus();
}

// ----- Probabilities -----
function probModel(d, mode) {
  const opts = (Array.isArray(d.options) ? d.options : []).map((o, i) => ({
    key: o.key || LETTERS[i],
    text: String(o.text ?? ''),
    prob: num(o.prob),
    raw: o.raw_prob == null ? num(o.prob) : num(o.raw_prob),
    display: o.display || fmtPct(num(o.prob)),
    se: !!o.something_else,
    idx: i,
  }));
  const byProb = (a, b) => b.prob - a.prob || a.idx - b.idx;
  const named = opts.filter((o) => !o.se);
  const se = opts.find((o) => o.se) || null;
  const sorted = [...opts].sort(byProb);
  const namedSorted = [...named].sort(byProb);
  const topNamed = namedSorted[0] || null;
  const u = d.uncertainty || {};
  const seLeads = !!se && (u.something_else_leads === true || sorted[0] === se);
  const leader = seLeads ? se : topNamed;
  let runner = null;
  if (seLeads) runner = topNamed;
  else if (leader) runner = (u.runner_up_key && opts.find((o) => o.key === u.runner_up_key && o !== leader)) || sorted.find((o) => o !== leader) || null;
  let binary = null;
  if (d.binary && named.length === 2 && !se) {
    const yes = named.find((o) => normText(o.text) === 'yes');
    const no = named.find((o) => normText(o.text) === 'no');
    if (yes && no) binary = { yes, no };
  }
  const cal = d.calibration || {};
  const c = d.confidence;
  const conf = c && Number.isFinite(Number(c.value)) ? {
    value: num(c.value),
    display: c.display || fmtConf(c.value),
    method: c.method || (S.cfg.confidence && S.cfg.confidence.method) || 'chance_top',
    k: c.k, pMax: c.p_max,
  } : null;
  return {
    opts, named, se, sorted, namedSorted, topNamed, seLeads, leader, runner, binary, conf,
    mode: d.mode || mode,
    calibrated: !!cal.applied,
    method: cal.method || (S.cfg.calibration && S.cfg.calibration.method) || 'identity',
  };
}

function renderProbs({ animate = false } = {}) {
  const host = E.probs;
  host.replaceChildren();
  S.view = null;
  const run = S.run;
  if (!run) return;
  const st = run.probs.state;
  host.hidden = st === 'error';
  host.setAttribute('aria-busy', st === 'loading' ? 'true' : 'false');
  if (st === 'loading') { host.append(probSkeleton(run)); return; }
  if (st === 'stopped') { host.append(h('p', { class: 'stopped-line' }, 'Stopped.')); return; }
  if (st !== 'ok' || !run.decide) return;

  const d = run.decide;
  const vm = probModel(d, run.inputs.mode);
  const wrap = h('div', { class: animate ? 'enter' : null });

  if (CLINICIAN_VIEW && isMockRun(run)) {
    wrap.append(h('p', { class: 'note note--warn sim-banner', role: 'note' }, icon('alert-triangle', 'icon--sm'),
      h('span', null, SIMULATED_BANNER)));
  }
  const top = h('div', { class: 'prob-top' }, h('p', { class: 'overline', 'aria-hidden': 'true' }, vm.binary ? 'Probability of yes' : 'Most likely'));
  if (vm.mode === 'open') top.append(button(CLINICIAN_VIEW ? 'Use as answer options' : 'Edit as options', 'btn btn--ghost btn--sm', editAsOptions, { title: 'Copy these candidates into Given options' }));
  wrap.append(top);

  if (vm.binary) wrap.append(binaryView(vm, animate));
  else wrap.append(headlineView(vm));
  const cue = cueView(vm);
  if (cue) wrap.append(cue);

  if (!vm.binary) {
    wrap.append(toolbarView(vm));
    const listHost = h('div', { class: 'list-host' });
    wrap.append(listHost);
    S.view = { vm, listHost };
    renderProbList(animate);
  } else if (needsRoundingNote([vm.binary.yes.display, vm.binary.no.display])) {
    wrap.append(h('p', { class: 'round-note' }, 'Shown values may not sum to 100% because of rounding.'));
  }

  const lk = lookupView(d);
  if (lk) wrap.append(lk);
  // filled by renderFlawPointer (also after "Cite evidence" finishes, without re-rendering the probabilities)
  wrap.append(h('div', { class: 'flaw-pointer-host' }));
  wrap.append(...footnoteView(vm, d));
  host.append(wrap);
  renderFlawPointer();
}

/** A one-line pointer under the probabilities when the cited evidence led to a re-estimate (shown further down, in
 *  the evidence block): the re-estimate is otherwise easy to miss. Display only. */
function renderFlawPointer() {
  const slot = E.probs && E.probs.querySelector('.flaw-pointer-host');
  if (!slot) return;
  slot.replaceChildren();
  const run = S.run;
  const ev = run ? run.evidence : null;
  if (run && run.decide && ev && ev.state === 'ok' && adjustedRows(run.decide, ev.data || {})) {
    slot.append(h('p', { class: 'note flaw-pointer' }, icon('alert-triangle', 'icon--sm'), h('span', null, FLAW_POINTER)));
  }
}

/** Under the probabilities, only when the answer drew on US national health survey figures: the server's plain-language
 *  note (nothing about how the figures were found). The model decides on its own whether to consult them; there is
 *  no control for it on the page. */
function lookupView(d) {
  const note = lookupNote(d);
  if (!note) return null;
  return h('p', { class: 'note lookup-note' }, icon('info', 'icon--sm'), h('span', null, note));
}

function probSkeleton(run) {
  const wrap = h('div', { class: 'sk-probs' });
  if (run.inputs.mode === 'open') {
    wrap.append(h('p', { class: 'sk-caption' }, run.stage === 'candidates' ? 'Proposing candidates…' : `Scoring ${run.nScoring} options…`));
  } else {
    wrap.append(h('p', { class: 'sr-only' }, 'Scoring options…'));
  }
  const vis = h('div', { 'aria-hidden': 'true' },
    h('span', { class: 'sk sk-overline' }),
    h('div', { class: 'sk-headline' }, h('span', { class: 'sk sk-text' }), h('span', { class: 'sk sk-num' })),
    h('span', { class: 'sk sk-cue' }));
  const rows = h('div', { class: 'sk-rows' });
  for (let i = 0; i < 4; i += 1) {
    rows.append(h('div', { class: 'sk-row' }, h('span', { class: 'sk sk-letter' }), h('span', { class: 'sk sk-label' }),
      h('span', { class: 'sk sk-val' }), h('span', { class: 'sk sk-bar' })));
  }
  vis.append(rows);
  wrap.append(vis);
  return wrap;
}

function headlineView(vm) {
  const L = vm.leader;
  const box = h('div', null);
  if (!L) return box;
  box.append(h('p', { class: 'sr-only' }, `Most likely: ${L.text}, ${pctSpeech(L.display)}.`));
  box.append(h('div', { class: 'headline', 'aria-hidden': 'true' },
    h('p', { class: `headline-text${L.se ? ' is-else' : ''}`, title: L.text }, L.text),
    h('p', { class: 'headline-num', title: pTitle(L.prob) }, L.display)));
  if (vm.seLeads) {
    box.append(h('p', { class: 'headline-note' }, 'The model puts most probability outside its own candidates. Try rephrasing the question or entering options yourself.'));
  }
  return box;
}

function binaryView(vm, animate) {
  const { yes, no } = vm.binary;
  const box = h('div', { class: 'binary' });
  box.append(h('p', { class: 'sr-only' }, `Probability of yes: ${pctSpeech(yes.display)}. No: ${pctSpeech(no.display)}.`));
  const head = h('div', { class: 'binary-head', 'aria-hidden': 'true' },
    h('span', { class: 'binary-num', title: pTitle(yes.prob) }, yes.display),
    h('span', { class: 'binary-no', title: pTitle(no.prob) }, 'No ', h('b', null, no.display)));
  if (vm.calibrated && S.showRaw && !CLINICIAN_VIEW) head.append(h('span', { class: 'prob-raw' }, `raw: Yes ${fmtPct(yes.raw)} · No ${fmtPct(no.raw)}`));
  box.append(head);
  const yesSeg = h('span', { class: 'split-yes' });
  const noSeg = h('span', { class: 'split-no', hidden: no.prob <= 0 });
  box.append(h('div', { class: 'split', 'aria-hidden': 'true' }, yesSeg, noSeg));
  box.append(h('div', { class: 'split-labels', 'aria-hidden': 'true' }, h('span', null, 'Yes'), h('span', null, 'No')));
  const line = confidenceLine(vm); // directly under the split bar and its labels
  if (line) box.append(line);
  const apply = () => {
    yesSeg.style.width = yes.prob > 0 ? `max(2px, calc(${(Math.min(1, yes.prob) * 100).toFixed(4)}% - 1px))` : '0px';
  };
  if (animate && !reducedMotion()) requestAnimationFrame(() => requestAnimationFrame(apply));
  else { yesSeg.classList.add('no-anim'); apply(); }
  return box;
}

/** Margin line under the headline. The qualitative label (Confident / Leaning / Uncertain) it used to carry is
 *  gone: the numeric chance-corrected confidence under the bars replaces it (one measure, one place). */
function cueView(vm) {
  let text = '';
  if (vm.binary) {
    const { yes, no } = vm.binary;
    const lead = yes.prob >= no.prob ? 'Yes' : 'No';
    text = `“${lead}” ahead by ${marginPoints(Math.abs(yes.prob - no.prob))}`;
  } else if (vm.leader && vm.runner) {
    text = CLINICIAN_VIEW ? `${marginPoints(vm.leader.prob - vm.runner.prob, true)} ahead of “${vm.runner.text}”`
      : `Ahead of “${vm.runner.text}” by ${marginPoints(vm.leader.prob - vm.runner.prob)}`;
  }
  return text ? h('div', { class: 'cue' }, h('span', { class: 'cue-text' }, text)) : null;
}

/** "Confidence 62.5%" directly under the probability bars, set like a bar label (label left, value right). */
function confidenceLine(vm) {
  const c = vm.conf;
  if (!c) return null;
  const about = tip(CLINICIAN_VIEW ? CONF_TIP_CLINICAL : `${CONF_TIP[c.method] || CONF_TIP.chance_top} ${CONF_TIP_TAIL}`, 'About confidence');
  const line = h('p', { class: `conf-line${vm.binary ? ' conf-line--flush' : ''}` });
  if (!vm.binary) line.append(h('span', { class: 'conf-gap', 'aria-hidden': 'true' }));
  const qual = CLINICIAN_VIEW ? null : h('span', { class: 'conf-method' }, ` (${CONF_QUAL[c.method] || c.method})`);
  line.append(h('span', { class: 'conf-label' }, 'Confidence', qual, about));
  line.append(h('span', { class: 'conf-val', title: CLINICIAN_VIEW ? null : `${c.method} = ${fixed(c.value, 5)}${c.k ? ` (K = ${c.k})` : ''}` }, c.display));
  return line;
}

function toolbarView(vm) {
  const bar = h('div', { class: 'list-toolbar' });
  if (vm.mode === 'open') bar.append(displayControl());
  else if (vm.named.length > 1) bar.append(sortControl());
  return bar;
}

function sortControl() {
  const seg = (value, text) => {
    const r = h('input', { type: 'radio', class: 'seg-radio', name: 'sort-order', value });
    r.checked = S.prefs.sort === value;
    r.addEventListener('change', () => {
      if (!r.checked) return;
      S.prefs.sort = value;
      prefSet('sort', value);
      renderProbList(false);
    });
    return h('label', { class: 'seg' }, r, h('span', null, text));
  };
  return h('div', { class: 'sort-wrap' },
    h('span', { class: 'toolbar-label', id: 'sort-label' }, 'Sort:'),
    h('div', { class: 'segmented segmented--sm', role: 'radiogroup', 'aria-labelledby': 'sort-label' },
      seg('prob', 'Probability'), seg('input', 'Your order')));
}

function displayControl() {
  const L = S.cfg.limits;
  const maxK = Math.max(1, Math.min(25, Number(L.max_candidates) || 25));
  const segs = {};
  const radios = {};
  const selectRule = (value) => {
    if (S.prefs.openRule === value) return;
    S.prefs.openRule = value;
    prefSet('openRule', value);
    for (const [k, s] of Object.entries(segs)) s.classList.toggle('is-on', k === value);
    for (const [k, r] of Object.entries(radios)) r.checked = k === value;
  };
  const setRule = (value) => { selectRule(value); renderProbList(false); };
  const make = (value, label, input, suffix) => {
    const radio = h('input', { type: 'radio', class: 'seg-radio', name: 'disp-rule', value });
    radio.checked = S.prefs.openRule === value;
    radios[value] = radio;
    const seg = h('div', { class: `disp-seg${S.prefs.openRule === value ? ' is-on' : ''}` },
      h('label', { class: 'disp-label' }, radio, h('span', null, label)), input,
      suffix ? h('span', { class: 'disp-suffix', 'aria-hidden': 'true' }, suffix) : null);
    radio.addEventListener('change', () => { if (radio.checked) setRule(value); });
    input.addEventListener('focus', () => { if (S.prefs.openRule !== value) setRule(value); });
    segs[value] = seg;
    return seg;
  };
  const kInput = h('input', { type: 'number', class: 'disp-num', min: 1, max: maxK, step: 1, inputmode: 'numeric', 'aria-label': 'Number of top candidates to show' });
  kInput.value = String(S.prefs.topK);
  kInput.addEventListener('input', () => {
    const v = Number(kInput.value);
    if (Number.isInteger(v) && v >= 1 && v <= maxK) { selectRule('top_k'); S.prefs.topK = v; prefSet('topK', v); renderProbList(false); }
  });
  kInput.addEventListener('change', () => {
    const v = Number(kInput.value);
    const k = Number.isFinite(v) ? clamp(Math.round(v), 1, maxK) : S.prefs.topK;
    kInput.value = String(k);
    selectRule('top_k');
    S.prefs.topK = k;
    prefSet('topK', k);
    renderProbList(false);
  });
  const cInput = h('input', { type: 'number', class: 'disp-num', min: 0.5, max: 20, step: 0.5, inputmode: 'decimal', 'aria-label': 'Minimum probability to show, in percent' });
  cInput.value = String(S.prefs.cutoffPct);
  cInput.addEventListener('input', () => {
    const v = Number(cInput.value);
    if (Number.isFinite(v) && v >= 0.5 && v <= 20) { selectRule('cutoff'); S.prefs.cutoffPct = Math.round(v * 2) / 2; prefSet('cutoff', S.prefs.cutoffPct); renderProbList(false); }
  });
  cInput.addEventListener('change', () => {
    const v = Number(cInput.value);
    const c = Number.isFinite(v) ? clamp(Math.round(v * 2) / 2, 0.5, 20) : S.prefs.cutoffPct;
    cInput.value = String(c);
    selectRule('cutoff');
    S.prefs.cutoffPct = c;
    prefSet('cutoff', c);
    renderProbList(false);
  });
  for (const inp of [kInput, cInput]) {
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.dispatchEvent(new Event('change')); } });
  }
  return h('div', { class: 'disp', role: 'radiogroup', 'aria-label': 'Which candidates to show' },
    make('top_k', CLINICIAN_VIEW ? 'Show top' : 'Top', kInput), make('cutoff', CLINICIAN_VIEW ? 'Show those above' : 'At least', cInput, '%'));
}

function splitOpen(namedSorted) {
  if (S.prefs.openRule === 'top_k') {
    const k = clamp(Number(S.prefs.topK) || 5, 1, 25);
    return { shown: namedSorted.slice(0, k), hidden: namedSorted.slice(k) };
  }
  const cut = (Number(S.prefs.cutoffPct) || 2) / 100;
  let shown = namedSorted.filter((o) => o.prob >= cut - 1e-12);
  if (!shown.length && namedSorted.length) shown = [namedSorted[0]];
  const set = new Set(shown);
  return { shown, hidden: namedSorted.filter((o) => !set.has(o)) };
}

function renderProbList(animate = false) {
  const v = S.view;
  if (!v) return;
  const { vm, listHost } = v;
  const focusedMore = document.activeElement && document.activeElement.classList.contains('more-btn');
  listHost.replaceChildren();
  const ol = h('ol', { class: `prob-list${animate ? '' : ' no-anim'}`, 'aria-label': vm.mode === 'open' ? 'Candidates by probability' : 'Options' });
  const displays = [];
  const fills = [];
  let i = 0;
  const addRow = (o) => {
    const { li, fill } = probRow(o, vm, i);
    i += 1;
    ol.append(li);
    fills.push([fill, o.prob]);
    displays.push(o.display);
  };
  let moreBtn = null;
  if (vm.mode === 'open') {
    const { shown, hidden } = splitOpen(vm.namedSorted);
    shown.forEach(addRow);
    if (hidden.length) {
      const sum = hidden.reduce((a, o) => a + o.prob, 0);
      const sumDisp = fmtPct(sum);
      const exp = S.showHidden;
      const noun = plural(hidden.length, 'candidate', 'candidates');
      moreBtn = h('button', {
        type: 'button', class: 'more-btn', 'aria-expanded': String(exp),
        'aria-label': `${hidden.length} more ${noun}, ${pctSpeech(sumDisp)} combined, ${exp ? 'hide' : 'show'}`,
      }, icon(exp ? 'minus' : 'plus'), h('span', null, `${hidden.length} more ${noun}`), h('span', { class: 'more-sum' }, `${sumDisp} combined`));
      moreBtn.addEventListener('click', () => { S.showHidden = !S.showHidden; renderProbList(false); });
      ol.append(h('li', { class: 'prob-more' }, moreBtn));
      if (exp) hidden.forEach(addRow);
      else displays.push(sumDisp);
    }
    if (vm.se) addRow(vm.se);
  } else {
    const order = S.prefs.sort === 'input' ? [...vm.named].sort((a, b) => a.idx - b.idx) : vm.namedSorted;
    order.forEach(addRow);
    if (vm.se) addRow(vm.se);
  }
  listHost.append(ol);
  const line = confidenceLine(vm); // directly under the bars
  if (line) listHost.append(line);
  if (needsRoundingNote(displays)) listHost.append(h('p', { class: 'round-note' }, 'Shown values may not sum to 100% because of rounding.'));
  const apply = () => { for (const [f, p] of fills) setBarWidth(f, p); };
  if (animate && !reducedMotion()) requestAnimationFrame(() => requestAnimationFrame(apply));
  else apply();
  if (focusedMore && moreBtn) moreBtn.focus();
}

function setBarWidth(fill, p) {
  fill.style.width = p > 0 ? `max(2px, ${(Math.min(1, p) * 100).toFixed(4)}%)` : '0px';
}

function probRow(o, vm, i) {
  const top = o === vm.leader;
  const li = h('li', { class: `prob-row${top ? ' is-top' : ''}${o.se ? ' is-else' : ''}` });
  if (!CLINICIAN_VIEW) li.setAttribute('aria-description', `p equals ${fixed(o.prob, 4)}`);
  li.append(h('span', { class: 'sr-only' }, `${o.key}, ${o.text}, ${pctSpeech(o.display)}`));
  li.append(h('span', { class: 'prob-letter', 'aria-hidden': 'true' }, o.key));
  const text = h('span', { class: 'prob-text' }, h('span', { 'aria-hidden': 'true' }, o.text));
  if (o.se) text.append(tip('Probability that the answer is none of the candidates above.', 'About Something else'));
  li.append(text);
  const val = h('span', { class: 'prob-val', 'aria-hidden': 'true', title: pTitle(o.prob) }, o.display);
  if (vm.calibrated && S.showRaw && !CLINICIAN_VIEW) val.append(h('span', { class: 'prob-raw', title: `raw p = ${fixed(o.raw, 5)}` }, `raw ${fmtPct(o.raw)}`));
  li.append(val);
  const fill = h('span', { class: 'bar-fill' });
  fill.style.setProperty('--i', String(i));
  li.append(h('span', { class: 'bar', 'aria-hidden': 'true' }, fill));
  return { li, fill };
}

function footnoteView(vm, d) {
  if (CLINICIAN_VIEW) return clinicalFootnoteView(vm, d);
  const out = [];
  const p = d.protocol || {};
  const parts = [];
  parts.push('Answer-probability readout');
  parts.push(p.thinking ? 'thinking on' : 'thinking off');
  const orders = ordersNote(p);
  if (orders) parts.push(orders);
  const massOk = d.mass != null && Number.isFinite(Number(d.mass));
  if (massOk) parts.push(`letter-token mass ${(Number(d.mass) * 100).toFixed(1)}%`);
  if (vm.calibrated) {
    const link = button(S.showRaw ? 'Hide raw' : 'Show raw', 'inline-link', () => { S.showRaw = !S.showRaw; renderProbs(); });
    parts.push(h('span', null, `calibrated (${vm.method}) `, link));
  } else {
    parts.push(`calibration: ${vm.method}`);
  }
  if (p.prompt_variant === 'same_prompt_rationale') {
    parts.push(h('span', { class: 'foot-warn' }, h('span', { class: 'warn-dot', 'aria-hidden': 'true' }), 'modified prompt (same-prompt rationale)'));
  }
  const foot = h('p', { class: 'footnote' });
  parts.forEach((part, idx) => {
    if (idx) foot.append(h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'));
    foot.append(part instanceof Node ? part : document.createTextNode(part));
  });
  if (isRecordedRun(S.run)) foot.append(' ', recordedChip());
  else if (isMockRun(S.run) || d.backend === 'mock') foot.append(' ', h('span', { class: 'mock-chip' }, demoRecording() ? SIMULATED_LABEL : 'Mock data: numbers are not from a model'));
  out.push(foot);

  const warnAt = num(S.cfg.display.mass_warn ?? 0.9);
  if (massOk && Number(d.mass) < warnAt) {
    out.push(h('p', { class: 'note note--warn' }, icon('alert-triangle', 'icon--sm'),
      h('span', null, `Only ${Math.round(Number(d.mass) * 100)}% of the model’s next-token probability fell on the option letters; the probabilities shown are renormalized over the options.`)));
  }
  out.push(detailsView(vm, d));
  return out;
}

/** The clinician view's footnote: where the numbers come from (recorded / simulated), then Details. Nothing about how
 *  they were produced. */
function clinicalFootnoteView(vm, d) {
  const out = [];
  let chip = null;
  if (isRecordedRun(S.run)) chip = recordedChip();
  else if (isMockRun(S.run) || d.backend === 'mock') chip = h('span', { class: 'mock-chip' }, demoRecording() ? SIMULATED_LABEL : 'Mock data: numbers are not from a model');
  if (chip) out.push(h('p', { class: 'footnote' }, chip));
  out.push(clinicalDetailsView(vm));
  return out;
}

/** The clinician view's Details: the model, each option's probability to one decimal, and (open differential) how many
 *  candidates the model proposed. */
function clinicalDetailsView(vm) {
  const kv = h('dl', { class: 'kv' });
  const add = (k, v) => { if (v != null && v !== '') kv.append(h('dt', null, k), h('dd', null, String(v))); };
  add('Model', isRecordedRun(S.run) ? `${modelName()} (recorded output)` : isMockRun(S.run) ? `${modelName()} (simulated)` : modelName());
  const c = vm.mode === 'open' ? S.run.candidates : null;
  if (c) {
    const merged = Number(c.dropped_duplicates) || 0;
    const parts = [`${c.generated ?? '—'} proposed by the model`];
    if (merged) parts.push(`${merged} near-${plural(merged, 'duplicate', 'duplicates')} merged`);
    add('Candidates', parts.join(' · '));
  }
  const table = h('table', { class: 'num-table' },
    h('caption', { class: 'sr-only' }, 'Probability of each option, to one decimal place'),
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Option'), h('th', { scope: 'col', class: 'num' }, 'Probability'))));
  const tb = h('tbody');
  for (const o of vm.opts) {
    tb.append(h('tr', null, h('td', { class: 'txt' }, `${o.key}. ${o.text}`), h('td', { class: 'num' }, fmtConf(o.prob))));
  }
  table.append(tb);
  return h('details', { class: 'details' },
    h('summary', null, icon('chevron'), 'Details'),
    h('div', { class: 'details-body' }, kv, h('div', { class: 'table-wrap' }, table)));
}

function detailsView(vm, d) {
  const p = d.protocol || {};
  const cp = S.cfg.protocol || {};
  const kv = h('dl', { class: 'kv' });
  const add = (k, v, mono = true) => {
    if (v == null || v === '') return;
    kv.append(h('dt', null, k), h('dd', { class: mono ? 'mono' : null }, String(v)));
  };
  add('Model', isRecordedRun(S.run) ? `${modelName()} (recorded output)`
    : isMockRun(S.run) ? `${modelName()} (${demoRecording() ? 'simulated' : 'mock backend'})` : modelName(), false);
  add('Readout', [`answer probability · ${p.thinking ? 'thinking on' : 'thinking off'}`, ordersNote(p)].filter(Boolean).join(' · '), false);
  add('Prompt variant', p.prompt_variant);
  add('Letter mass', d.mass != null ? fixed(d.mass, 5) : null);
  add('Normalized entropy', d.uncertainty && d.uncertainty.norm_entropy != null ? fixed(d.uncertainty.norm_entropy, 3) : null);
  if (vm.conf) {
    const c = vm.conf;
    add('Confidence', [fixed(c.value, 5), `${CONF_METHOD[c.method] || c.method} (confidence.method: ${c.method})`,
      c.k ? `K = ${c.k}` : null, c.pMax != null ? `p max = ${fixed(c.pMax, 5)}` : null].filter(Boolean).join(' · '), false);
  }
  if (vm.mode === 'open') {
    add('Candidate prompt', (S.run.candidates && S.run.candidates.prompt_version) || cp.candidate_prompt_version);
    const c = S.run.candidates;
    if (c) add('Candidates', `${c.generated ?? '—'} generated · ${c.dropped_duplicates ?? 0} merged · ${c.dropped_reserved ?? 0} reserved dropped${c.dropped_off_topic ? ` · ${c.dropped_off_topic} off-topic dropped` : ''}`, false);
  }
  add('Rationale', `${rationaleModeLabel((S.cfg.rationale || {}).mode)}${cp.rationale_prompt_version ? ` · ${cp.rationale_prompt_version}` : ''}`, false);
  add('Calibration', `${vm.method}${vm.calibrated ? '' : ' (raw = calibrated)'}`, false);
  add('Run', [d.run_id, d.timing_ms != null ? `${fmtInt(d.timing_ms)} ms` : null].filter(Boolean).join(' · '));

  const table = h('table', { class: 'num-table' },
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Key'), h('th', { scope: 'col' }, 'Option'),
      h('th', { scope: 'col', class: 'num' }, 'Calibrated p'), h('th', { scope: 'col', class: 'num' }, 'Raw p'))));
  const tb = h('tbody');
  for (const o of vm.opts) {
    tb.append(h('tr', null, h('td', { class: 'mono' }, o.key), h('td', { class: 'txt' }, o.text),
      h('td', { class: 'num' }, fixed(o.prob, 5)), h('td', { class: 'num' }, fixed(o.raw, 5))));
  }
  table.append(tb);
  return h('details', { class: 'details' },
    h('summary', null, icon('chevron'), 'Details'),
    h('div', { class: 'details-body' }, kv, h('div', { class: 'table-wrap' }, table)));
}

function editAsOptions() {
  const d = S.run && S.run.decide;
  if (!d || !Array.isArray(d.options)) return;
  const L = S.cfg.limits;
  const named = d.options.filter((o) => !o.something_else).map((o) => String(o.text ?? '')).slice(0, L.max_options);
  while (named.length < 2) named.push('');
  S.options = named;
  setMode('given');
  renderOptionRows();
  expandForm();
  const first = E.optionRows.querySelector('input');
  if (first) first.focus();
}

// ----- Rationale -----
function renderRationaleMetaIdle() {
  if (!S.run && E.ratMeta) E.ratMeta.textContent = '';
}

function rationaleMeta(r) {
  const mode = (r.data && r.data.mode) || (S.cfg.rationale && S.cfg.rationale.mode);
  const ml = rationaleModeLabel(mode);
  if (r.state === 'ok' && r.data && Number.isFinite(Number(r.data.words))) {
    const words = `${r.data.words} ${plural(Number(r.data.words), 'word', 'words')}`;
    return CLINICIAN_VIEW ? words : `${words} · ${ml}`;
  }
  return ml === 'off' || CLINICIAN_VIEW ? '' : ml;
}

function stateLine(iconName, text, danger = false) {
  return h('p', { class: 'state-line' }, icon(iconName, danger ? 'icon--danger' : ''), h('span', null, text));
}

/** The rationale block's description: "model-generated" only for text the model wrote; a simulated (demo) or mock
 *  rationale says it was not written by the model, matching its SIMULATED / MOCK pill. */
export function rationaleLabel(mock) {
  if (!mock) return RAT_LABEL;
  return CLINICIAN_VIEW ? RAT_LABEL_SIM : RAT_LABEL_MOCK;
}
const RAT_LABEL = 'Model-generated explanation of the probabilities above. It can be incomplete or wrong and is not a verified clinical justification.';
const RAT_LABEL_SIM = 'Simulated explanation (not written by the model). This demo shows real model output only for the sample questions, unedited.';
const RAT_LABEL_MOCK = 'Mock explanation (not written by a model).';

function renderRationale() {
  const run = S.run;
  const body = E.ratBody;
  body.replaceChildren();
  if (E.ratLabel) E.ratLabel.textContent = rationaleLabel(!!run && isMockRun(run));
  E.ratSection.hidden = !run || run.probs.state === 'error';
  E.evBtn = null;
  if (!run) { E.ratMeta.textContent = ''; return; }
  let r = run.rationale;
  if (run.probs.state === 'loading') r = { state: 'loading' };
  if (run.probs.state === 'stopped') r = { state: 'stopped' };
  body.setAttribute('aria-busy', r.state === 'loading' ? 'true' : 'false');
  E.ratMeta.textContent = rationaleMeta(r);
  // Each "Try again" samples with a new seed (attempt n); after MAX_RATIONALE_ATTEMPT retries it is no longer offered.
  const canRetry = run.ratAttempt < MAX_RATIONALE_ATTEMPT;
  const retry = () => (canRetry ? button('Try again', 'btn btn--outline btn--sm', () => startRationale(run, { retry: true })) : null);

  switch (r.state) {
    case 'loading':
      body.append(h('p', { class: 'sr-only' }, 'Writing rationale…'),
        h('div', { class: 'sk-lines', 'aria-hidden': 'true' }, h('span', { class: 'sk sk-line' }), h('span', { class: 'sk sk-line' }), h('span', { class: 'sk sk-line' })));
      return;
    case 'ok': {
      body.append(rationaleOk(r.data || {}));
      // the rationale's actions row: "Try again" (a new sample of this rationale) and, next to it, "Cite evidence"
      // (a second, cited rationale in its own block below; this one stays as it is)
      const actions = [retry(), evidenceButton(run)].filter(Boolean);
      if (actions.length) body.append(h('div', { class: 'state-actions state-actions--flush rat-actions' }, ...actions));
      return;
    }
    case 'withheld':
      body.append(stateLine('info', CLINICIAN_VIEW
        ? 'The rationale stated numeric probabilities throughout, so it is not shown. The probabilities above are unaffected.'
        : 'The rationale stated numeric probabilities throughout and was withheld (rationale.include_numbers: false). The probabilities above are unaffected.'),
        h('div', { class: 'state-actions' }, retry()));
      return;
    case 'off':
      body.append(stateLine('info', CLINICIAN_VIEW ? 'No rationale is shown for this result.'
        : 'Rationale is turned off in the configuration (rationale.mode: off).'));
      return;
    case 'unparsable':
      body.append(stateLine('alert-triangle', 'The model did not return a rationale in the expected format.', true),
        h('div', { class: 'state-actions' }, retry()));
      return;
    case 'token':
      body.append(stateLine('alert-triangle', (r.error && r.error.info.message) || FIXED[r.error && r.error.code] || FIXED.bad_token),
        h('div', { class: 'state-actions' }, button('Re-run', 'btn btn--outline btn--sm', submit)));
      return;
    case 'stopped':
      body.append(h('p', { class: 'stopped-line' }, 'Stopped.'));
      return;
    case 'idle':
      return;
    default: {
      const code = (r.data && r.data.code) || (r.error && r.error.code) || 'error';
      const codeText = RAT_CODE_TEXT[code] || (code === 'studio_unreachable' ? "Decision Studio's server unreachable" : 'error');
      body.append(stateLine('alert-triangle', `The rationale could not be generated (${codeText}). The probabilities above are unaffected.`, true),
        h('div', { class: 'state-actions' }, retry()));
    }
  }
}

function cpIndexMapper(text) {
  if (!/[\uD800-\uDFFF]/.test(text)) return (i) => i;
  const map = [0];
  let u = 0;
  for (const ch of text) { u += ch.length; map.push(u); }
  return (i) => map[clamp(i, 0, map.length - 1)];
}

function rationaleParagraphs(text, spans) {
  const toU16 = cpIndexMapper(text);
  const marks = (Array.isArray(spans) ? spans : [])
    .filter((s) => Array.isArray(s) && s.length === 2 && Number.isFinite(s[0]) && Number.isFinite(s[1]) && s[1] > s[0])
    .map(([a, b]) => [toU16(a), toU16(b)])
    .sort((a, b) => a[0] - b[0]);
  const paras = [];
  const re = /\n\s*\n/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) { paras.push([last, m.index]); last = m.index + m[0].length; }
  paras.push([last, text.length]);
  return paras.filter(([a, b]) => text.slice(a, b).trim()).map(([a, b]) => {
    const p = h('p');
    let pos = a;
    for (const [s, e] of marks) {
      const ss = Math.max(s, a);
      const ee = Math.min(e, b);
      if (ee <= ss || ss < pos) continue;
      if (ss > pos) p.append(text.slice(pos, ss));
      p.append(h('mark', { class: 'flagged' }, text.slice(ss, ee)));
      pos = ee;
    }
    if (pos < b) p.append(text.slice(pos, b));
    return p;
  });
}

function rationaleOk(d) {
  const text = String(d.text || '');
  const nums = d.numbers || {};
  const spans = nums.policy === 'flag' ? nums.spans : [];
  const wrap = h('div', { class: 'enter' });
  const box = h('div', { class: 'rationale-text' });
  const paras = rationaleParagraphs(text, spans);
  if (d.truncated && paras.length && !text.trimEnd().endsWith('…')) paras[paras.length - 1].append(h('span', { class: 'ellipsis' }, ' …'));
  if (isMockRun(S.run) && paras.length) paras[paras.length - 1].append(simPill('text'));
  box.append(...paras);
  wrap.append(box);

  const notes = h('div', { class: 'rat-notes' });
  const removed = Number(nums.removed) || 0;
  if (removed > 0) {
    notes.append(h('p', { class: 'note' }, removed === 1
      ? '1 sentence that stated a numeric probability was removed; the probabilities are shown above.'
      : `${removed} sentences that stated numeric probabilities were removed; the probabilities are shown above.`));
  }
  if (nums.policy === 'flag' && Array.isArray(nums.spans) && nums.spans.length) {
    notes.append(h('p', { class: 'note warn-text' }, 'Contains a numeric probability.'));
  }
  const offTopic = Number(d.off_topic_removed) || 0;
  if (offTopic > 0) {
    notes.append(h('p', { class: 'note' }, offTopic === 1
      ? '1 off-topic sentence was removed.'
      : `${offTopic} off-topic sentences were removed.`));
  }
  if (d.truncated) notes.append(h('p', { class: 'note' }, CLINICIAN_VIEW ? 'Shortened to fit the length limit.' : `Cut at the ${d.max_tokens || S.cfg.rationale.max_tokens || 200}-token limit.`));
  if (d.mode === 'same_prompt' && !CLINICIAN_VIEW) {
    notes.append(h('p', { class: 'note' }, 'Same-prompt mode: these probabilities come from a prompt that also asks for this rationale, so they can differ slightly from the evaluated protocol.'));
  }
  if (notes.childElementCount) wrap.append(notes);
  return wrap;
}

// ----- Rationale revised with cited evidence (/api/evidence) -----
function evidenceEnabled() {
  return !!(S.cfg.evidence && S.cfg.evidence.enabled === true);
}

/** The "Cite evidence" button of the current rationale, or null when evidence search is off. While its request runs
 *  it stays in place and focusable, marked aria-disabled (a click then does nothing). */
function evidenceButton(run) {
  if (!evidenceEnabled() || !run || !run.decide) return null;
  const btn = button('Cite evidence', 'btn btn--outline btn--sm', () => startEvidence(run), {
    'aria-controls': 'evidence',
    title: 'Search PubMed and have the model revise this rationale, citing the articles it finds',
  });
  E.evBtn = btn;
  syncEvidenceButton(run);
  return btn;
}

function syncEvidenceButton(run = S.run) {
  const btn = E.evBtn;
  if (!btn) return;
  const busy = !!run && run.evidence && run.evidence.state === 'loading';
  if (busy) btn.setAttribute('aria-disabled', 'true');
  else btn.removeAttribute('aria-disabled');
  btn.classList.toggle('is-busy', busy);
}

export function evidenceMessage(d, fallback) {
  const code = d && typeof d.code === 'string' ? d.code : null;
  // a PubMed failure: the server's own reason says which one (an error answer, a rate limit, an unreadable answer,
  // a failed connection); the fixed connection text is only the fallback
  if (code === 'evidence_network' && d && typeof d.reason === 'string' && /\s/.test(d.reason.trim())) return d.reason.trim();
  if (code && CLINICIAN_VIEW && EVIDENCE_TEXT_CLINICAL[code]) return EVIDENCE_TEXT_CLINICAL[code];
  if (code && EVIDENCE_TEXT[code]) return EVIDENCE_TEXT[code];
  if (d && typeof d.reason === 'string' && /\s/.test(d.reason.trim())) return d.reason.trim();
  return fallback;
}

function renderEvidence() {
  const run = S.run;
  const box = E.evSection;
  const body = E.evBody;
  if (!box || !body) return;
  renderFlawPointer();
  syncEvidenceButton(run);
  body.replaceChildren();
  const ev = run ? run.evidence : null;
  const show = !!ev && run.probs.state === 'ok' && ev.state !== 'idle';
  box.hidden = !show;
  if (!show) { E.evMeta.textContent = ''; return; }
  body.setAttribute('aria-busy', ev.state === 'loading' ? 'true' : 'false');
  const d = ev.data || {};
  const refs = ev.state === 'ok' ? evidenceRefs(d.references) : [];
  const simulated = d.simulated === true || refs.some((r) => r.simulated === true);
  E.evMeta.textContent = ev.state === 'ok'
    ? `${refs.length} ${plural(refs.length, 'reference', 'references')} · ${simulated ? 'simulated' : 'PubMed'}` : '';
  // the block's description ("Written by the model from PubMed abstracts ...") only where it is true
  if (E.evLabel) E.evLabel.hidden = !(ev.state === 'ok' || ev.state === 'loading');
  // no revision was written (search unavailable, nothing found, an error): the heading names the feature only
  if (E.evHeading) E.evHeading.textContent = ev.state === 'ok' || ev.state === 'loading' ? 'Rationale revised with cited evidence' : 'Cited evidence';
  // the block's own "Try again" only when the rationale's "Cite evidence" (which does the same) is not on the page
  const again = () => (E.evBtn && E.evBtn.isConnected ? null
    : h('div', { class: 'state-actions' }, button('Try again', 'btn btn--outline btn--sm', () => startEvidence(run))));
  const unaffected = 'The probabilities and rationale above are unaffected.';

  switch (ev.state) {
    case 'loading':
      body.append(h('p', { class: 'ev-status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', null, 'Searching PubMed…')),
        h('div', { class: 'sk-lines', 'aria-hidden': 'true' }, h('span', { class: 'sk sk-line' }), h('span', { class: 'sk sk-line' })));
      return;
    case 'ok':
      body.append(evidenceOk(d, refs, run));
      return;
    case 'empty':
      body.append(stateLine('info', `${evidenceMessage(d, 'No cited rationale could be written for this case.')} ${unaffected}`));
      { const q = searchedLine(d); if (q) body.append(q); }
      return;
    case 'disabled':
      body.append(stateLine('info', evidenceMessage(d, (CLINICIAN_VIEW ? EVIDENCE_TEXT_CLINICAL : EVIDENCE_TEXT).evidence_disabled)));
      return;
    case 'token':
      body.append(stateLine('alert-triangle', (ev.error && ev.error.info.message) || FIXED[ev.error && ev.error.code] || FIXED.bad_token),
        h('div', { class: 'state-actions' }, button('Re-run', 'btn btn--outline btn--sm', submit)));
      return;
    case 'stopped':
      body.append(h('p', { class: 'stopped-line' }, 'Stopped.'));
      { const a = again(); if (a) body.append(a); }
      return;
    default:
      body.append(stateLine('alert-triangle', `The cited rationale could not be generated. ${evidenceMessage(d, '')} ${unaffected}`.replace(/\s+/g, ' '), true));
      { const a = again(); if (a) body.append(a); }
  }
}

function searchedLine(d) {
  const qs = (Array.isArray(d.queries) ? d.queries : []).filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim());
  if (!qs.length) return null;
  // the mock studio never searches: its line says so; the server's filters (never written by the model) are named
  const filters = d.filters === true
    ? ' (human studies in English with abstracts; guidelines, systematic reviews, meta-analyses and randomised trials searched first)' : '';
  return h('p', { class: 'note ev-queries' }, d.simulated === true
    ? `Simulated search (no PubMed request) for: ${qs.join('; ')}` : `Searched PubMed${filters} for: ${qs.join('; ')}`);
}

/** "Partial results" in plain words, with the counts the server sent (searches / article requests that failed). */
export function partialNote(sr) {
  const n = (x) => (Number.isInteger(x) && x >= 0 ? x : null);
  const parts = [];
  const sf = n(sr.searches_failed), st = n(sr.searches);
  if (sf && st) parts.push(`${sf} of ${st} PubMed ${plural(st, 'search', 'searches')} failed`);
  const ff = n(sr.fetches_failed), ft = n(sr.fetches);
  if (ff && ft) parts.push(`${ff} of ${ft} article ${plural(ft, 'request', 'requests')} failed`);
  const what = parts.length ? `${parts.join(' and ')}` : 'some PubMed searches failed';
  return `Partial results: ${what}, so this revision uses only the articles from the requests that succeeded.`;
}

/** The original rationale a revision is compared with: the server's echo (original_text), else the text the page
 *  sent; null when neither is a non-empty string. */
function evidenceOriginal(ev) {
  const d = (ev && ev.data) || {};
  if (typeof d.original_text === 'string' && d.original_text.trim()) return d.original_text;
  return ev && typeof ev.sent === 'string' && ev.sent.trim() ? ev.sent : null;
}

/** Cited prose (a paragraph or a diff part) appended to ``parent``: text nodes for the prose, and each marker as
 *  "[2,3]" with one link per number to its reference. Third-party and model strings only ever become text nodes. */
function appendCited(parent, text, refs, idOf) {
  for (const seg of citationSegments(text, refs.map((r) => r.n))) {
    if (seg.text != null) { parent.append(seg.text); continue; }
    const cite = h('span', { class: 'cite' }, '[');
    seg.cite.forEach((n, i) => {
      if (i) cite.append(',');
      cite.append(h('a', { href: `#${idOf(n)}`, class: 'cite-link', 'aria-label': `reference ${n}`,
        onclick: (e) => { e.preventDefault(); focusReference(idOf(n)); } }, String(n)));
    });
    cite.append(']');
    parent.append(cite);
  }
}

/** The revised text, as paragraphs with citation links, or (``diff``) as a word-level comparison with the original:
 *  added words in <ins> (underlined), removed words in <del> (struck through), each also announced to screen readers
 *  ("added:" / "removed:"), so the change never rests on colour alone. */
function fillEvidenceText(box, d, refs, run, original, diff) {
  const idOf = (n) => `ev-${run.seq}-ref-${n}`;
  box.replaceChildren();
  const text = String(d.text || '');
  box.classList.toggle('ev-diff', !!diff);
  if (diff && original != null) {
    const parts = wordDiff(original, text);
    const p = h('p', { class: 'ev-diff-text' });
    for (const part of parts) {
      if (part.op === 'eq') { appendCited(p, part.text, refs, idOf); continue; }
      // announced as "added: ... end added" (no brackets: an added marker is itself "[1]")
      const el = h(part.op, { class: part.op === 'ins' ? 'ev-ins' : 'ev-del' },
        h('span', { class: 'sr-only' }, part.op === 'ins' ? 'added: ' : 'removed: '));
      if (part.op === 'ins') appendCited(el, part.text, refs, idOf);
      else el.append(part.text);
      el.append(h('span', { class: 'sr-only' }, part.op === 'ins' ? ' end added ' : ' end removed '));
      p.append(el);
    }
    if (isMockRun(run)) p.append(simPill('text and references'));
    box.append(p);
    if (!parts.some((x) => x.op !== 'eq')) box.append(h('p', { class: 'note' }, 'No changes from the original rationale.'));
    return;
  }
  const paras = text.split(/\n\s*\n/).filter((t) => t.trim()).map((t) => {
    const p = h('p');
    appendCited(p, t, refs, idOf);
    return p;
  });
  if (isMockRun(run) && paras.length) paras[paras.length - 1].append(simPill('text and references'));
  box.append(...paras);
}

function evidenceOk(d, refs, run) {
  const idOf = (n) => `ev-${run.seq}-ref-${n}`;
  const ev = run.evidence;
  const wrap = h('div', { class: 'enter' });
  const boxId = `ev-${run.seq}-text`;
  const box = h('div', { class: 'rationale-text ev-text', id: boxId });
  const original = evidenceOriginal(ev);
  fillEvidenceText(box, d, refs, run, original, !!ev.showDiff);
  wrap.append(box);
  if (original != null) {
    // "Show changes": the revision compared word by word with the rationale it revised (aria-pressed toggle; focus
    // stays on the button, only the text above it is redrawn)
    const legend = h('p', { class: 'note ev-diff-legend', hidden: !ev.showDiff },
      'Compared with the original rationale: added words are underlined, removed words are struck through.');
    const toggle = button(ev.showDiff ? 'Hide changes' : 'Show changes', 'btn btn--ghost btn--sm ev-diff-toggle', () => {
      ev.showDiff = !ev.showDiff;
      toggle.textContent = ev.showDiff ? 'Hide changes' : 'Show changes';
      toggle.setAttribute('aria-pressed', ev.showDiff ? 'true' : 'false');
      legend.hidden = !ev.showDiff;
      fillEvidenceText(box, d, refs, run, original, ev.showDiff);
    }, { 'aria-pressed': ev.showDiff ? 'true' : 'false', 'aria-controls': boxId });
    wrap.append(h('div', { class: 'state-actions state-actions--flush ev-diff-row' }, toggle), legend);
  }
  const flaw = flawView(d, run);
  if (flaw) wrap.append(flaw);

  const listId = `ev-${run.seq}-refs`;
  const ol = h('ol', { class: 'ev-refs', 'aria-labelledby': listId });
  for (const r of refs) {
    const href = pubmedHref(r.pmid);
    const badge = studyTypeBadge(r.study_type);
    const year = referenceYear(r);
    const tags = badge || year ? h('span', { class: 'ev-ref-tags' },
      badge ? h('span', { class: 'ev-badge', title: badge.title },
        h('span', { class: 'sr-only' }, 'Study type: '), badge.label) : null,
      year ? h('span', { class: 'ev-year' }, h('span', { class: 'sr-only' }, 'Published '), year) : null) : null;
    ol.append(h('li', { id: idOf(r.n), value: r.n, class: 'ev-ref', tabindex: '-1' },
      tags,
      h('span', { class: 'ev-ref-text' }, referenceLine(r, { year: !year })),
      href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: 'ev-pubmed',
        'aria-label': `PubMed record for reference ${r.n} (opens in a new tab)` }, 'PubMed') : null));
  }
  wrap.append(h('p', { class: 'overline ev-refs-h', id: listId }, 'References'), ol);
  const notes = h('div', { class: 'rat-notes' });
  const sr = d.searched || {};
  if (d.partial === true) notes.append(h('p', { class: 'note warn-text ev-partial' }, partialNote(sr)));
  const q = searchedLine(d);
  if (q) notes.append(q);
  if (Number.isInteger(sr.articles_found) && Number.isInteger(sr.articles_read) && sr.articles_found > 0) {
    const ranked = Array.isArray(d.ranking) && d.ranking.length > 0 && Number.isInteger(sr.candidates) && sr.candidates > 0;
    notes.append(h('p', { class: 'note' }, ranked
      // v2: every candidate was read and scored for relevance; the best ones went to the model
      ? `The model read the ${sr.articles_read} most relevant of the ${sr.candidates} ${plural(sr.candidates, 'article', 'articles')} it screened (${sr.articles_found} found); only those it cited are listed.`
      : `The model read ${sr.articles_read} of the ${sr.articles_found} ${plural(sr.articles_found, 'article', 'articles')} found; only those it cited are listed.`));
  }
  const unsupported = Number(d.citations_removed_unsupported) || 0;
  if (unsupported > 0) {
    notes.append(h('p', { class: 'note' }, unsupported === 1
      ? "1 citation was removed because its abstract did not support the sentence it was attached to."
      : `${unsupported} citations were removed because their abstracts did not support the sentences they were attached to.`));
  }
  const unchecked = Number(d.citations_removed_unchecked) || 0;
  if (unchecked > 0) {
    notes.append(h('p', { class: 'note' }, unchecked === 1
      ? `1 citation was removed because it could not be checked against its abstract${CLINICIAN_VIEW ? '' : ' (support-check limit reached)'}.`
      : `${unchecked} citations were removed because they could not be checked against their abstracts${CLINICIAN_VIEW ? '' : ' (support-check limit reached)'}.`));
  }
  const dropped = Number(d.sentences_removed_unsupported) || 0;
  if (dropped > 0) {
    notes.append(h('p', { class: 'note' }, dropped === 1
      ? '1 new sentence was removed because none of its citations could be confirmed in the abstracts.'
      : `${dropped} new sentences were removed because none of their citations could be confirmed in the abstracts.`));
  }
  const uncitedNew = Number(d.sentences_removed_uncited) || 0;
  if (uncitedNew > 0) {
    notes.append(h('p', { class: 'note' }, uncitedNew === 1
      ? '1 new sentence without a citation was removed (only sentences from the original rationale may stay uncited).'
      : `${uncitedNew} new sentences without a citation were removed (only sentences from the original rationale may stay uncited).`));
  }
  const nums = d.numbers || {};
  const removed = Number(nums.removed) || 0;
  if (removed > 0) {
    notes.append(h('p', { class: 'note' }, removed === 1
      ? '1 sentence that stated a numeric probability was removed; the probabilities are shown above.'
      : `${removed} sentences that stated numeric probabilities were removed; the probabilities are shown above.`));
  }
  if (nums.policy === 'flag' && Array.isArray(nums.spans) && nums.spans.length) {
    notes.append(h('p', { class: 'note warn-text' }, 'Contains a numeric probability.'));
  }
  const offTopic = Number(d.off_topic_removed) || 0;
  if (offTopic > 0) notes.append(h('p', { class: 'note' }, offTopic === 1 ? '1 off-topic sentence was removed.' : `${offTopic} off-topic sentences were removed.`));
  const uncited = Number(d.sources_removed) || 0;
  if (uncited > 0) {
    notes.append(h('p', { class: 'note' }, uncited === 1
      ? '1 sentence that named a source other than the retrieved articles was removed.'
      : `${uncited} sentences that named sources other than the retrieved articles were removed.`));
  }
  if (d.truncated) notes.append(h('p', { class: 'note' }, CLINICIAN_VIEW ? 'Shortened to fit the length limit.' : `Cut at the ${d.max_tokens || (S.cfg.evidence && S.cfg.evidence.max_tokens) || 320}-token limit.`));
  if (d.simulated === true || refs.some((r) => r.simulated === true)) {
    notes.append(h('p', { class: 'note warn-text' }, CLINICIAN_VIEW ? 'Simulated search: the references are placeholders, not real articles.'
      : 'Simulated search (mock backend): the references are placeholders, not real articles.'));
  }
  if (notes.childElementCount) wrap.append(notes);
  return wrap;
}

// The major-flaw check in plain clinical words: the model's own judgement, never a verified finding (clinician review)
const FLAW_TITLE = 'The model judged that the cited articles may contradict its original explanation.';
const FLAW_BODY = 'It re-estimated the probabilities using only the case and key findings from those articles. '
  + 'The probabilities at the top of the page are the original estimate; this table shows both. Neither has been '
  + 'checked by a clinician; review the articles before relying on either.';
const FLAW_CLEAR = 'The model found no major conflict between the cited articles and its original explanation.';
const FLAW_POINTER = 'A re-estimate using cited evidence is shown below, under the cited rationale.';
const PROTOTYPE_LINE = 'Research prototype: not for clinical decision-making.';

/** The major-flaw check of a cited revision (the model asked whether the cited evidence reveals a major flaw in the
 *  original reasoning) and, when it does, the re-estimate: the model scored the options again from the case, the key
 *  findings of the cited articles and the question only. Shown beside the original probabilities, which stay as they
 *  are (display only). Null when the check did not run. */
function flawView(d, run) {
  const fc = flawCheck(d);
  if (!fc) return null;
  const pNote = !CLINICIAN_VIEW && fc.p != null ? ` (major-flaw check: P(yes) = ${fixed(fc.p, 3)})` : '';
  if (!fc.flagged) {
    // a neutral icon: the model's own judgement, not an endorsement
    return h('p', { class: 'note ev-flaw-none' }, icon('info', 'icon--sm'),
      h('span', null, `${FLAW_CLEAR}${pNote}`));
  }
  const id = `ev-${run.seq}-flaw`;
  const box = h('section', { class: 'ev-flaw', 'aria-labelledby': `${id}-h` },
    h('p', { class: 'ev-flaw-title', id: `${id}-h` }, icon('alert-triangle', 'icon--sm'),
      h('span', null, FLAW_TITLE)));
  const adj = adjustedRows(run.decide, d);
  if (!adj) {
    box.append(h('p', { class: 'note' }, `The probabilities were not re-estimated; review the cited articles before relying on the estimate at the top of the page.${pNote}`));
    return box;
  }
  box.append(h('p', { class: 'note' }, `${FLAW_BODY}${pNote}`));
  // ordered by the re-estimate, as in the copied result (one order everywhere)
  const sorted = [...adj.rows].sort((a, b) => b.after - a.after);
  const mark = (on) => (on ? h('span', { class: 'top-tag' }, ' most likely') : null);
  const tb = h('tbody');
  for (const r of sorted) {
    const ch = changeWords(r.before, r.after);
    tb.append(h('tr', null,
      h('th', { scope: 'row', class: 'txt' }, `${r.key}. ${r.text}`),
      h('td', { class: `num${r.key === adj.topBefore ? ' is-top' : ''}` }, r.beforeDisplay, mark(r.key === adj.topBefore)),
      h('td', { class: `num${r.key === adj.topAfter ? ' is-top' : ''}` }, r.afterDisplay, mark(r.key === adj.topAfter)),
      h('td', { class: `num ev-change${ch.startsWith('up') ? ' is-up' : ch.startsWith('down') ? ' is-down' : ''}` }, ch)));
  }
  box.append(h('div', { class: 'table-wrap' }, h('table', { class: 'num-table ev-adjust' },
    h('caption', { class: 'sr-only' }, 'Original probabilities and probabilities re-estimated with the cited evidence'),
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Option'), h('th', { scope: 'col', class: 'num' }, 'Original'),
      h('th', { scope: 'col', class: 'num' }, 'With evidence'), h('th', { scope: 'col', class: 'num ev-change-h' }, 'Change (percentage points)'))),
    tb)));
  const name = (k) => (adj.rows.find((r) => r.key === k) || {}).text || k;
  box.append(h('p', { class: 'note ev-flaw-top' }, adj.topAfter === adj.topBefore
    ? `The most likely answer stays the same: ${name(adj.topBefore)}.`
    : `With the cited evidence, the most likely answer changes from ${name(adj.topBefore)} to ${name(adj.topAfter)}.`));
  return box;
}

/** A citation marker's target: the reference entry takes focus (keyboard and screen-reader users land on it) and is
 *  highlighted; the address bar keeps no #fragment (a new run would otherwise inherit a stale one). */
function focusReference(id) {
  const li = document.getElementById(id);
  if (!li) return;
  for (const el of document.querySelectorAll('.ev-ref.is-target')) el.classList.remove('is-target');
  li.classList.add('is-target');
  li.focus({ preventScroll: true });
  li.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
}

// ----- Further Testing Suggestions -----
function testsMeta(t) {
  if (CLINICIAN_VIEW) return '';                     // where the suggestions come from is an implementation detail
  const src = t.data && t.data.source;
  const meta = t.data && t.data.meta;
  if (src === 'mock') return 'VOI · mock';
  // a recorded run's engine identifiers were removed by the recorder: its version only
  if (isRecordedRun(S.run) && meta && meta.voi_version) return `VOI · ${meta.voi_version}`;
  if (meta && meta.engine) return `VOI · ${meta.engine}${meta.voi_version ? ` ${meta.voi_version}` : ''}`;
  if (src) return `VOI · ${src}`;
  const ep = S.cfg.voi && S.cfg.voi.entry_point;
  return ep ? `VOI · ${ep}` : '';
}

function renderTesting() {
  const run = S.run;
  const body = E.testsBody;
  body.replaceChildren();
  E.testsSection.hidden = !run || run.probs.state === 'error';
  if (!run) { E.testsMeta.textContent = ''; return; }
  let t = run.testing;
  if (run.probs.state === 'loading') t = { state: 'loading' };
  if (run.probs.state === 'stopped') t = { state: 'stopped' };
  body.setAttribute('aria-busy', t.state === 'loading' ? 'true' : 'false');
  E.testsMeta.textContent = testsMeta(t);
  const d = t.data || {};
  const voiCfg = S.cfg.voi || {};
  const retry = () => button('Try again', 'btn btn--outline btn--sm', () => startTesting(run, !!t.override || !!(d.gate && d.gate.overridden)));
  const unaffected = 'The probabilities and rationale above are unaffected.';

  if (t.state === 'unavailable' && d.reason === 'budget_exceeded') t = { ...t, state: 'error' };

  switch (t.state) {
    case 'loading': {
      body.append(h('p', { class: 'sr-only' }, 'Checking tests…'));
      // same header, tracks and insets as suggestionsView, so nothing moves when the rows arrive
      const sk = h('div', { class: 'sugg', 'aria-hidden': 'true' },
        h('div', { class: 'sugg-head' }, h('span', { class: 'sugg-head-gap' }), h('span', null, 'Suggestion'),
          h('span', { class: 'sugg-head-val' }, 'Value')));
      for (let i = 0; i < 3; i += 1) {
        sk.append(h('div', { class: 'sk-test' }, h('span', { class: 'sk sk-title' }), h('span', { class: 'sk sk-pill' }),
          h('span', { class: 'sk sk-t1' })));
      }
      body.append(sk);
      return;
    }
    case 'ok': {
      const items = Array.isArray(d.items) ? d.items : [];
      if (!items.length) { body.append(stateLine('check-circle', noTestText())); return; }
      body.append(suggestionsView(items, run));
      const notes = [...new Set(items.filter((it) => it && it.numbers_withheld === true).map(withheldNote))];
      for (const n of notes) body.append(h('p', { class: 'note' }, n));
      const dropped = Number(d.dropped) || 0;
      if (dropped > 0) {
        body.append(h('p', { class: 'note' }, `${dropped} ${plural(dropped, 'suggestion was', 'suggestions were')} omitted because ${plural(dropped, 'it was', 'they were')} incomplete or off-topic.`));
      }
      if (d.gate && d.gate.overridden) {
        body.append(h('p', { class: 'note' }, CLINICIAN_VIEW ? 'Shown on request, although the model is already fairly sure of its answer.'
          : 'Shown on request; the model’s leading answer is above the threshold.'));
      }
      return;
    }
    case 'gated': {
      const g = d.gate || {};
      body.append(stateLine('check-circle', `No further testing is suggested by the model: its leading answer has ${fmtPct(g.top_named_prob)} probability (threshold ${fmtPct(g.threshold ?? voiCfg.gate_top_prob)}).`));
      if (voiCfg.allow_override !== false) {
        body.append(h('div', { class: 'state-actions' }, button('Show suggestions anyway', 'btn btn--outline btn--sm', () => startTesting(run, true))));
      }
      return;
    }
    case 'empty':
      // an engine run is "empty" only when nothing was evaluated (no_candidates / not_triggered: candidate generation
      // failed or timed out, or every candidate was dropped), so it never gets the reassuring wording, whatever
      // meta.reassurance_validated says (the engine carries no reassurance for an unevaluated case)
      if (d.meta && d.meta.engine) {
        body.append(stateLine('info', `${CLINICIAN_VIEW ? 'No test could be evaluated for this case.' : 'The value-of-information system could not evaluate any test for this case.'} ${unaffected}`));
      } else {
        body.append(stateLine('check-circle', noTestText()));
      }
      return;
    case 'unavailable':
      body.append(h('div', { class: 'panel' },
        h('p', { class: 'panel-title' }, CLINICIAN_VIEW ? 'Testing suggestions not available' : 'Value-of-information system not available'),
        h('p', null, CLINICIAN_VIEW ? 'Testing suggestions are not available in this version.' : (VOI_REASON[d.reason] || 'The value-of-information system could not be used in this build.')),
        h('p', { class: 'panel-foot' }, unaffected)));
      return;
    case 'timeout':
      body.append(stateLine('clock', `${CLINICIAN_VIEW ? 'The testing suggestions did not arrive in time.' : `The value-of-information system did not answer within ${voiCfg.timeout_s ?? 45} s.`} ${unaffected}`, true),
        h('div', { class: 'state-actions' }, retry()));
      return;
    case 'token':
      body.append(stateLine('alert-triangle', (t.error && t.error.info.message) || FIXED[t.error && t.error.code] || FIXED.bad_token),
        h('div', { class: 'state-actions' }, button('Re-run', 'btn btn--outline btn--sm', submit)));
      return;
    case 'stopped':
      body.append(h('p', { class: 'stopped-line' }, 'Stopped.'));
      return;
    case 'idle':
      return;
    default: {
      let why = d.error_class || 'error';
      if (d.reason === 'budget_exceeded') why = `it exceeded its ${voiCfg.max_model_calls ?? 40} model-call budget`;
      body.append(stateLine('alert-triangle', `${CLINICIAN_VIEW ? 'The testing suggestions could not be computed.' : `The value-of-information system failed (${why}).`} ${unaffected}`, true),
        h('div', { class: 'state-actions' }, retry()));
    }
  }
}

function fmtUncertainty(u, unit) {
  if (u == null || !Number.isFinite(Number(u))) return '—';
  const v = Number(u);
  if (unit === 'unknown') return `${v.toFixed(2)} (units not stated)`;
  if (unit === 'bits' || unit === 'nats') return `${v.toFixed(2)} ${unit}`;
  return fmtPct(v);
}

function valueBands() {
  const vb = S.cfg.voi && S.cfg.voi.value_bands;
  return vb && vb.high && vb.medium ? vb : DEFAULT_CONFIG.voi.value_bands;
}

function valueTipText() {
  const { high, medium } = valueBands();
  if (CLINICIAN_VIEW) {
    return 'How much this test’s result could change the probabilities above. '
      + `High: at least a ${oneIn(high.p_top_changes)} chance its result changes the most likely answer, or it would narrow down the answers a lot. `
      + `Medium: at least a ${oneIn(medium.p_top_changes)} chance, or a moderate narrowing. Low: less than that.`;
  }
  return 'How much this test’s result could change the probabilities above. '
    + `High: at least a ${fmtPct(high.p_top_changes)} chance the leading answer changes, or at least ${fmtPct(high.uncertainty_reduction)} of the uncertainty removed. `
    + `Medium: at least a ${fmtPct(medium.p_top_changes)} chance the leading answer changes, or at least ${fmtPct(medium.uncertainty_reduction)} of the uncertainty removed. Low: less.`
    + ' Provisional thresholds; a rating stated by the value-of-information system is used as given.';
}

/** A chance as "1-in-N" when it is close to one (0.25 -> "1-in-4"), else as a percentage. */
export function oneIn(p) {
  const x = Number(p);
  if (!(x > 0 && x <= 1)) return fmtPct(x);
  const k = Math.round(1 / x);
  return Math.abs(1 / k - x) < 0.005 ? `1-in-${k}` : fmtPct(x);
}

/** Further Testing Suggestions as a two-column list: suggestion on the left, a Value pill (word + 3-dot level)
 *  on the right. The server lists rows High -> Low. Each row is a button (aria-expanded) that opens the possible
 *  results and how each would move the leading answer. No table, no grid lines. */
function suggestionsView(items, run) {
  const d = run.decide || {};
  const texts = new Map((Array.isArray(d.options) ? d.options : []).map((o) => [o.key, String(o.text ?? '')]));
  const head = h('div', { class: 'sugg-head' },
    h('span', { class: 'sugg-head-gap', 'aria-hidden': 'true' }),
    h('span', { 'aria-hidden': 'true' }, 'Suggestion'),
    h('span', { class: 'sugg-head-val' }, h('span', { 'aria-hidden': 'true' }, 'Value'), tip(valueTipText(), 'About the value rating')));
  const ol = h('ol', { class: 'sugg-list', 'aria-label': 'Testing suggestions, highest value first' });
  items.forEach((it, i) => ol.append(suggestionRow(it, i, run, texts)));
  return h('div', { class: 'sugg enter' }, head, ol);
}

function valuePill(band, id) {
  const bv = bandView(band);
  const dots = h('span', { class: 'vdots', 'aria-hidden': 'true' });
  for (let j = 0; j < 3; j += 1) dots.append(h('span', { class: `vdot${j < bv.dots ? ' is-on' : ''}` }));
  return h('span', { class: `vpill vpill--${bv.key}`, id },
    h('span', { class: 'sr-only' }, 'Value: '), dots, h('span', { class: 'vpill-text' }, bv.label));
}

function suggestionRow(it, i, run, texts) {
  const uid = `sg-${run.seq}-${i}`;
  const t = run.testing;
  const open = t.open instanceof Set && t.open.has(i);
  const name = h('span', { class: 'sugg-name', id: `${uid}-n` }, String(it.test ?? ''));
  const why = it.why ? h('span', { class: 'sugg-why', id: `${uid}-w` }, String(it.why)) : null;
  const btn = h('button', {
    type: 'button', class: 'sugg-btn', 'aria-expanded': String(open), 'aria-controls': `${uid}-p`,
    'aria-labelledby': `${uid}-n ${uid}-v`, 'aria-describedby': why ? `${uid}-w` : null,
  },
  h('span', { class: 'sugg-chev', 'aria-hidden': 'true' }, icon('chevron')),
  h('span', { class: 'sugg-text' }, name, why),
  valuePill(it.value && it.value.band, `${uid}-v`));
  const panel = suggestionPanel(it, texts, `${uid}-p`);
  panel.hidden = !open;
  const li = h('li', { class: `sugg-row${open ? ' is-open' : ''}` }, btn, panel);
  btn.addEventListener('click', () => {
    const now = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(now));
    panel.hidden = !now;
    li.classList.toggle('is-open', now);
    if (!(t.open instanceof Set)) t.open = new Set();
    if (now) t.open.add(i); else t.open.delete(i);
  });
  return li;
}

/** How one result would move the leading answer: "Leading answer holds · 62% → 81%" or
 *  "“Pulmonary embolism” would lead (46%) · current leader 62% → 21%". Null when the VOI system gave no
 *  if-result distribution. */
function shiftView(sh, texts) {
  if (!sh || !sh.leader_key) return null;
  const name = (k) => texts.get(k) || k;
  const move = h('span', { class: 'res-move' }, fmtPct(num(sh.leader_before)),
    h('span', { 'aria-hidden': 'true' }, ' → '), h('span', { class: 'sr-only' }, ' to '), fmtPct(num(sh.leader_after)));
  const main = sh.changes_leader
    ? h('span', { class: 'res-main is-change' }, `“${name(sh.top_after_key)}” would lead (${fmtPct(num(sh.top_after_prob))})`)
    : h('span', { class: 'res-main' }, 'Leading answer holds');
  const sub = h('span', { class: 'res-sub' }, h('span', { 'aria-hidden': 'true' }, ' · '), h('span', { class: 'sr-only' }, ', '),
    sh.changes_leader ? 'current leader ' : '', move);
  return h('span', { class: 'res-shift', title: `Leading answer now: ${name(sh.leader_key)}` }, main, sub);
}

const WITHHELD_NOTE = 'Numeric chances are withheld until the value-of-information forecasts are validated.';
const WITHHELD_REASSURANCE_NOTE = 'Numeric chances are shown only for the recommended tests until the value-of-information reassurance statements are validated.';
// clinician view: the same facts without naming the system
const WITHHELD_NOTE_CLINICAL = 'Chances for each possible result are not shown in this version.';
const WITHHELD_REASSURANCE_NOTE_CLINICAL = 'Numeric chances are shown only for the recommended tests while the others are still being validated.';

// which validation gate withheld a row's numbers (the engine binding's withheld_reason); the forecasts gate otherwise
function withheldNote(it) {
  const reassurance = it && it.withheld_reason === 'reassurance_not_validated';
  if (CLINICIAN_VIEW) return reassurance ? WITHHELD_REASSURANCE_NOTE_CLINICAL : WITHHELD_NOTE_CLINICAL;
  return reassurance ? WITHHELD_REASSURANCE_NOTE : WITHHELD_NOTE;
}

function noTestText() {
  return CLINICIAN_VIEW ? 'No test was found that is likely to change the probabilities above.'
    : 'The value-of-information system found no test likely to change the probabilities above.';
}

function valueNote(v, ei, withheld) {
  if (!v || !v.band) return CLINICIAN_VIEW ? 'Not rated: no comparable impact figures were available.' : 'Not rated: the value-of-information system reported no comparable impact figures.';
  const label = bandView(v.band).label;
  if (v.source === 'voi') return CLINICIAN_VIEW ? `Rated ${label}.` : `Rated ${label} by the value-of-information system.`;
  if (withheld && CLINICIAN_VIEW) {
    const basis = Array.isArray(v.basis) ? v.basis : [];
    const what = basis.filter((b) => b === 'p_top_changes' || b === 'uncertainty_reduction');
    if (v.band === 'low') return 'Rated Low: its result is unlikely to change the probabilities much.';
    if (v.band === 'high') {
      return basis.includes('p_top_changes') ? 'Rated High: its result has a good chance of changing which answer is most likely.'
        : 'Rated High: its result would narrow down the likely answers a lot.';
    }
    if (basis.includes('p_top_changes') && !basis.includes('uncertainty_reduction')) {
      return `Rated ${label}: its result could change which answer is most likely.`;
    }
    return what.length || basis.length ? `Rated ${label}: its result would narrow down the likely answers moderately.` : `Rated ${label}.`;
  }
  if (withheld) {
    const basis = Array.isArray(v.basis) ? v.basis : [];
    const what = [];
    if (basis.includes('p_top_changes')) what.push('the chance the leading answer changes');
    if (basis.includes('uncertainty_reduction')) what.push('the uncertainty removed');
    if (v.band === 'low') return 'Rated Low from the value-of-information metrics: under the Medium thresholds.';
    return what.length ? `Rated ${label} from the value-of-information metrics: ${what.join(' and ')} reached the ${label} threshold.`
      : `Rated ${label} from the value-of-information metrics.`;
  }
  const vb = valueBands();
  if (v.band === 'low' && CLINICIAN_VIEW) return 'Rated Low: its result is unlikely to change the probabilities much.';
  if (v.band === 'low') {
    return `Rated Low: under the Medium thresholds (a ${fmtPct(vb.medium.p_top_changes)} chance of changing the leading answer, or ${fmtPct(vb.medium.uncertainty_reduction)} of the uncertainty removed).`;
  }
  const rule = vb[v.band] || {};
  const why = [];
  const basis = Array.isArray(v.basis) ? v.basis : [];
  if (CLINICIAN_VIEW) {
    if (basis.includes('p_top_changes')) why.push(`a ${fmtPct(num(ei.p_top_changes))} chance of changing the most likely answer; ${label} starts at ${fmtPct(rule.p_top_changes)}`);
    if (basis.includes('uncertainty_reduction')) why.push(`it narrows the answers by ${fmtPct(num(ei.uncertainty_reduction))} on average; ${label} starts at ${fmtPct(rule.uncertainty_reduction)}`);
    return why.length ? `Rated ${label}: ${why.join(', and ')}.` : `Rated ${label}.`;
  }
  if (basis.includes('p_top_changes')) why.push(`the chance the leading answer changes (${fmtPct(num(ei.p_top_changes))}) is at least ${fmtPct(rule.p_top_changes)}`);
  if (basis.includes('uncertainty_reduction')) why.push(`the uncertainty removed (${fmtPct(num(ei.uncertainty_reduction))}) is at least ${fmtPct(rule.uncertainty_reduction)}`);
  return why.length ? `Rated ${label}: ${why.join(', and ')}.` : `Rated ${label}.`;
}

function suggestionPanel(it, texts, id) {
  const panel = h('div', { class: 'sugg-panel', id }); // the row's own "why" line unclamps while open
  const withheld = it.numbers_withheld === true;   // the VOI system's validation gate: labels and band only
  const pr = (Array.isArray(it.possible_results) ? it.possible_results : []).filter((r) => r && r.result != null);
  if (pr.length) {
    panel.append(h('p', { class: 'overline' }, 'Possible results'));
    const ul = h('ul', { class: 'res-list' });
    for (const r of pr) {
      const li = h('li', { class: 'res-item' }, h('span', { class: 'res-name' }, String(r.result)));
      if (!withheld) li.append(h('span', { class: 'res-prob' }, r.prob == null ? '—' : fmtPct(num(r.prob))));
      const sh = withheld ? null : shiftView(r.shift, texts);
      if (sh) li.append(sh);
      ul.append(li);
    }
    panel.append(ul);
    if (!withheld && it.results_sum_ok === false) panel.append(h('p', { class: 'res-note warn-text' }, 'result probabilities don’t sum to 1'));
    if (!withheld && pr.some((r) => r.shift)) {
      panel.append(h('p', { class: 'res-note' }, CLINICIAN_VIEW
        ? 'The values after each result show what the probabilities would become if that result came back; the probabilities above do not change.'
        : 'If-result values are hypothetical; the probabilities above are unchanged.'));
    }
  }
  const ei = it.expected_impact || {};
  if (withheld) {
    // the clinician view says it once, under the list (not in every expanded row)
    if (!CLINICIAN_VIEW) panel.append(h('p', { class: 'res-note' }, withheldNote(it)));
    panel.append(h('p', { class: 'res-note' }, valueNote(it.value, ei, true)));
    if (it.cost_note) panel.append(h('p', { class: 'cost' }, icon('clock', 'icon--sm'), h('span', null, String(it.cost_note))));
    return panel;
  }
  const pTop = ei.p_top_changes;
  panel.append(h('div', { class: 'impact' },
    h('span', { class: 'impact-item' }, 'Leading answer changes:', h('b', null, pTop == null ? '—' : fmtPct(pTop)),
      tip('Chance, before testing, that this test’s result would make a different answer the most likely.', 'About leading answer changes')),
    h('span', { class: 'impact-item' }, CLINICIAN_VIEW ? 'Narrows the answers by (on average):' : 'Uncertainty reduced:',
      h('b', { title: ei.uncertainty_raw != null ? `reported as ${ei.uncertainty_raw}` : null }, fmtUncertainty(ei.uncertainty_reduction, ei.uncertainty_unit)),
      tip(CLINICIAN_VIEW ? 'How much this test’s result is expected to narrow down the answers above, on average.'
        : 'Expected relative reduction in the entropy of the probabilities above.', 'About uncertainty reduced'))));
  panel.append(h('p', { class: 'res-note' }, valueNote(it.value, ei)));
  if (it.cost_note) panel.append(h('p', { class: 'cost' }, icon('clock', 'icon--sm'), h('span', null, String(it.cost_note))));
  return panel;
}

// ===========================================================================
// Copy, toasts, global keys
// ===========================================================================
/** The copied result (question, probabilities, rationale, cited revision with its references and any re-estimate,
 *  test names; never the case). In the clinician view it says where the numbers come from, never how they were
 *  produced. Exported for the tests (node: no DOM needed). */
export function resultText(run, label = modelLabel(run)) {
  const vm = probModel(run.decide, run.inputs.mode);
  const lines = [];
  lines.push(`Question: ${run.inputs.question}`);
  lines.push('');
  const mock = isMockRun(run);
  if (CLINICIAN_VIEW) {
    lines.push(`Probabilities (${label}):`);
    for (const o of vm.sorted) lines.push(`${o.key}. ${o.text}: ${o.display}`);
    if (vm.conf) lines.push(`Confidence: ${vm.conf.display} (how concentrated the probability is on one answer)`);
  } else {
    const orders = ordersNote(run.decide.protocol);
    lines.push(`Probabilities (${label}; answer-probability readout, thinking off${orders ? `, ${orders}` : ''}${mock ? '; MOCK DATA, not from a model' : ''}):`);
    for (const o of vm.sorted) lines.push(`${o.key}. ${o.text}: ${o.display} (p = ${fixed(o.prob, 4)})`);
    if (vm.conf) lines.push(`Confidence: ${vm.conf.display} (${CONF_METHOD[vm.conf.method] || vm.conf.method})`);
  }
  const note = lookupNote(run.decide);
  if (note) lines.push(`Note: ${note}`);
  const r = run.rationale;
  if (r && r.state === 'ok' && r.data && r.data.text) {
    lines.push('', !mock ? 'Rationale (model-generated explanation of the probabilities):'
      : CLINICIAN_VIEW ? 'Rationale (simulated explanation, not written by the model):'
        : 'Rationale (mock explanation, not written by a model):', String(r.data.text));
  }
  const ev = run.evidence;
  if (ev && ev.state === 'ok' && ev.data && ev.data.text) {
    lines.push('', 'Rationale revised with cited evidence (written by the model from the PubMed abstracts it found):', String(ev.data.text));
    if (ev.data.partial === true) lines.push('(Partial results: some PubMed searches failed.)');
    for (const ref of evidenceRefs(ev.data.references)) {
      const badge = studyTypeBadge(ref.study_type);
      lines.push(`[${ref.n}] ${badge ? `(${badge.label}) ` : ''}${referenceLine(ref)}${pubmedHref(ref.pmid) ? ` PMID ${ref.pmid}` : ''}`);
    }
    const fc = flawCheck(ev.data);
    const adj = fc && fc.flagged ? adjustedRows(run.decide, ev.data) : null;
    if (fc && !fc.flagged) lines.push('', FLAW_CLEAR);
    else if (fc && !adj) lines.push('', `${FLAW_TITLE} The probabilities were not re-estimated.`);
    else if (adj) {
      lines.push('', FLAW_TITLE, FLAW_BODY, 'Re-estimate with cited evidence (original estimate in brackets):');
      for (const x of [...adj.rows].sort((a, b) => b.after - a.after)) lines.push(`${x.key}. ${x.text}: ${x.afterDisplay} (original ${x.beforeDisplay})`);
    }
  }
  const t = run.testing;
  if (t && t.state === 'ok' && t.data && Array.isArray(t.data.items) && t.data.items.length) {
    lines.push('', 'Further testing suggestions (value):');
    t.data.items.forEach((it) => {
      const band = it.value && it.value.band;
      lines.push(`- ${it.test}: ${bandView(band).label} ${bandDots(band)}`);
    });
  }
  if (CLINICIAN_VIEW) lines.push('', PROTOTYPE_LINE);
  return lines.join('\n');
}

async function copyResult() {
  const run = S.run;
  if (!run || !run.decide || run.probs.state !== 'ok') return;
  const text = resultText(run, modelLabel(run));   // the label names the run's source (recorded / mock / live)
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; }
  } catch { ok = false; }
  if (!ok) {
    const ta = h('textarea', { class: 'sr-only', 'aria-hidden': 'true', tabindex: '-1' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  toast(ok ? 'Copied' : 'Copy failed: the browser blocked clipboard access', { iconName: ok ? 'check-circle' : 'alert-triangle' });
}

function toast(text, { action = null, onAction = null, duration = 2600, onExpire = null, iconName = null } = {}) {
  const host = E.toasts;
  if (S.toastTimer) { clearTimeout(S.toastTimer); S.toastTimer = null; }
  if (S.toastExpire) { const f = S.toastExpire; S.toastExpire = null; f(); }
  host.replaceChildren();
  const t = h('div', { class: 'toast enter', role: 'status' });
  if (iconName) t.append(icon(iconName));
  t.append(h('span', null, text));
  const dismiss = () => {
    t.classList.add('is-leaving');
    setTimeout(() => t.remove(), 220);
  };
  if (action && onAction) {
    t.append(button(action, 'toast-action', () => {
      S.toastExpire = null;
      if (S.toastTimer) { clearTimeout(S.toastTimer); S.toastTimer = null; }
      onAction();
      dismiss();
    }));
  }
  host.append(t);
  S.toastExpire = onExpire;
  S.toastTimer = setTimeout(() => {
    S.toastTimer = null;
    if (S.toastExpire) { const f = S.toastExpire; S.toastExpire = null; f(); }
    dismiss();
  }, duration);
}

function isTextEntry(t) {
  if (!t || !t.tagName) return false;
  if (t.isContentEditable) return true;
  if (t.tagName === 'TEXTAREA') return true;
  if (t.tagName === 'INPUT') return !/^(radio|checkbox|button|submit|reset|range|color|file)$/.test(t.type);
  return false;
}

function bindGlobal() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      if (E.sheet.open) return;
      e.preventDefault();
      submit(); // a new run aborts the one in flight (startRun), so this also works while follow-ups are pending
      return;
    }
    if (e.key === 'Escape') {
      if (E.sheet.open) return; // the dialog closes itself
      if (!E.pop.hidden) { e.preventDefault(); closePopover(true); return; }
      if (closeTips(true)) { e.preventDefault(); return; }
      if (!E.replaceConfirm.hidden) { e.preventDefault(); hideReplaceConfirm(); E.presetYesNo.focus(); return; }
      if (S.running) { e.preventDefault(); stopRun(); }
      return;
    }
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTextEntry(e.target)) return;
    if (e.key === '/') {
      e.preventDefault();
      if (E.form.hidden) expandForm();
      E.case.focus();
    } else if (e.key === '?') {
      e.preventDefault();
      openSheet();
    }
  });
}

// ===========================================================================
// Start (only in a browser; importing this module in node runs nothing)
// ===========================================================================
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
}
