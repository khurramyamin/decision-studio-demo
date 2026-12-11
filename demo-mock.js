/* Decision Studio demo mode: a simulated backend that runs inside the page. Used only by the static demo build,
 * which loads this module before app.js and switches app.js's DEMO_BUILD flag on; the studio's own page never
 * loads it.
 *
 * It answers the page's seven API calls (config, health, candidates, decide, rationale, testing, evidence) with the
 * studio's mock backend logic, ported line for line, so the demo shows the same deterministic simulated numbers as
 * the local mock:
 * * probabilities: gamma(0.6) draws, normalized, from a Mersenne Twister seeded with
 *   sha256("mode|case|question|options") (Python-compatible, so the local mock gives the same values);
 * * open differential: "Mock candidate 1..n" plus "Something else";
 * * rationale: a fixed three-sentence template naming the leading answer and the runner-up;
 * * testing: "Example test 1..3 (simulated)", a small Bayesian toy whose result probabilities, if-result distributions, chance of
 *   changing the leading answer and relative uncertainty reduction all follow from the displayed probabilities,
 *   rated High / Medium / Low with the configured value bands.
 * * evidence ("Cite evidence": the model revises the shown rationale with cited PubMed evidence): never simulated
 *   and never searched from here. A recorded sample run replays its recorded revision only for the rationale it
 *   revised: the request's rationale_attempt must be the recorded one (a recording keeps one revision per attempt:
 *   ``evidence`` is either one response, for its ``rationale_attempt`` or attempt 0, or {attempt: response}) and,
 *   when the recording echoes original_text, the request's rationale_text must be that text (whitespace aside).
 *   Anything else answers state "disabled" at once (evidence search needs the full version, which searches PubMed on
 *   the server; this page never goes online). /api/config reports evidence.enabled only when the recording carries
 *   at least one revision, so a demo without one shows no "Cite evidence" button. A recorded revision replays with
 *   its major-flaw check and re-estimate (``flaw`` / ``adjusted``) as recorded; the "disabled" answer carries an
 *   unchecked flaw ({checked: false, p_major_flaw: null, flagged: false}) and no re-estimate.
 * * survey figures: the simulation never consults US national health survey data, so a simulated /api/decide says
 *   ``lookup: {used: false, note: null}``; a recorded one replays its own ``lookup`` (the page shows its note).
 * Nothing here is a model. Nothing leaves the page: no storage, results live in memory only, and no network request
 * except, in a build that ships one, reading this folder's own demo-recorded.json.
 *
 * Recorded outputs (optional; the studio's sample recorder writes demo-recorded.json, the static build ships it and
 * names it in <meta name="demo-recorded">): the studio server's real responses for the page's sample questions. A
 * request whose inputs match a recorded one exactly (case, question, mode and options for /api/decide; case,
 * question and n for /api/candidates; after the server's whitespace strip) gets the recorded response; the run's
 * rationale (by attempt), testing suggestions and cited rationale (when recorded) are then the recorded ones too. A replayed /api/decide carries
 * backend 'recorded' (the page labels it "Recorded output of <model>"); anything else is simulated as above, and
 * /api/config gains ``demo_recording`` (the page labels the rest "Simulated"). No recording, or one that does not
 * parse: everything exactly as without it.
 */

// ===========================================================================
// The page configuration (what the studio's mock backend reports at /api/config)
// ===========================================================================
export const DEMO_CONFIG = {
  backend: 'mock',
  model: { name: 'Proprietary Decision Model', version: 'v1', label: 'Proprietary Decision Model v1' },
  protocol: {
    readout: 'answer_probability', thinking: false,
    candidate_prompt_version: 'studio-cand-2026-12-09.1', rationale_prompt_version: 'studio-rat-2026-12-09.1',
  },
  rationale: { mode: 'separate', max_tokens: 200, include_numbers: false, numbers_policy: 'strip_sentence' },
  evidence: { enabled: true, max_tokens: 320, max_queries: 4, max_articles: 8, simulated: true },
  voi: {
    enabled: true, available: true, entry_point: 'mock', reason: null, error_class: null, trigger: 'always',
    gate_top_prob: 0.8, allow_override: true, max_suggestions: 3, timeout_s: 45.0, max_model_calls: 40,
    value_bands: {
      high: { p_top_changes: 0.25, uncertainty_reduction: 0.3 },
      medium: { p_top_changes: 0.1, uncertainty_reduction: 0.1 },
    },
    engine_config: null,
  },
  display: {
    model_name: 'Proprietary Decision Model', model_version: 'v1', open_rule: 'cutoff', default_cutoff: 0.02,
    default_top_k: 5, mass_warn: 0.9, timezone_label: 'EST', utc_offset_minutes: -300,
  },
  calibration: { method: 'identity' },
  confidence: { method: 'chance_top' },
  limits: {
    min_case_chars: 20, max_case_chars: 20000, max_question_chars: 1000, max_option_chars: 200, max_options: 26,
    min_candidates: 3, max_candidates: 25, default_candidates: 8,
  },
  mock: {
    scenario: 'normal',
    sample: {
      label: 'Fictional sample',
      case: 'Fictional demo patient, written for this prototype: a 58-year-old with two days of productive cough, fever to 38.9 C and right-sided pleuritic chest pain. Heart rate 108, respiratory rate 24, SpO2 91% on room air. Crackles at the right base. White cell count 15.2 x10^9/L. No chest imaging yet.',
      question: 'What is the most likely diagnosis?',
      options: ['Community-acquired pneumonia', 'Pulmonary embolism', 'Acute bronchitis', 'Heart failure'],
    },
  },
  version: 'studio-2026-12-09.1',
};

// Simulated latency per stage (ms), as the local mock: the page shows its loading states.
const LATENCY_MS = { candidates: 600, decide: 600, rationale: 1200, voi: 900, evidence: 900 };
// "Cite evidence" outside a recorded sample run: the demo never searches PubMed (= app.js EVIDENCE_TEXT for the code)
const EVIDENCE_OFFLINE = Object.freeze({
  code: 'evidence_offline_demo',
  reason: 'Evidence search is not available in this demo: it needs to search PubMed online, and this page never goes online.',
});
// The simulation never consults survey figures, and the offline evidence answer checks no flaw (the server's shapes).
const NO_LOOKUP = Object.freeze({ used: false, note: null });
const NO_FLAW = Object.freeze({ checked: false, p_major_flaw: null, flagged: false });
// "Example test 1..5 (simulated)": (likelihood separation, which alternative it separates from the leader: 0 = runner-up, ...)
const MOCK_TESTS = [[0.38, 0], [0.22, 0], [0.14, 1], [0.08, 0], [0.03, 2]];
const SOMETHING_ELSE = 'Something else';
const RESERVED = new Set(['something else', 'other', 'others', 'none of the above']);
const CAPS = { test: 120, why: 400, result: 60, cost_note: 120 };
const SUM_TOL = 0.02;
const EPS = 1e-12;
const BAND_ORDER = { high: 0, medium: 1, low: 2 };
const MAX_RATIONALE_ATTEMPT = 5;

// Fixed error messages (the server's templates; numbers only, never clinical text).
const MESSAGES = {
  bad_json: 'The request body is not valid JSON.',
  bad_token: "This result can't be verified. Re-run the estimate.",
  run_mismatch: 'The inputs changed since this result. Re-run the estimate.',
  invalid_input: 'Some fields need attention.',
  too_few_candidates: 'The model proposed fewer than two distinct answers. Rephrase the question or use Given options.',
  internal: 'Something went wrong.',
};

// ===========================================================================
// SHA-256 (synchronous; only used to seed the simulation)
// ===========================================================================
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

export function sha256Hex(text) {
  const msg = new TextEncoder().encode(String(text));
  const bitLen = msg.length * 8;
  const padded = new Uint8Array(((msg.length + 9 + 63) >> 6) << 6);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  dv.setUint32(padded.length - 4, bitLen >>> 0);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let t = 0; t < 16; t += 1) W[t] = dv.getUint32(off + 4 * t);
    for (let t = 16; t < 64; t += 1) {
      const s0 = rotr(W[t - 15], 7) ^ rotr(W[t - 15], 18) ^ (W[t - 15] >>> 3);
      const s1 = rotr(W[t - 2], 17) ^ rotr(W[t - 2], 19) ^ (W[t - 2] >>> 10);
      W[t] = (W[t - 16] + s0 + W[t - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = H;
    for (let t = 0; t < 64; t += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K256[t] + W[t]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += hh;
  }
  return [...H].map((x) => x.toString(16).padStart(8, '0')).join('');
}

// ===========================================================================
// Python-compatible random numbers (MT19937, random(), gammavariate)
// ===========================================================================
const MT_N = 624;
const MT_M = 397;

export class PyRandom {
  /** Seeded like Python's random.Random(int) with a non-negative integer given as a hex string. */
  constructor(hexSeed) {
    const hex = String(hexSeed).replace(/^0+/, '') || '0';
    const words = [];
    for (let end = hex.length; end > 0; end -= 8) words.push(parseInt(hex.slice(Math.max(0, end - 8), end), 16) >>> 0);
    this.mt = new Uint32Array(MT_N);
    this.mti = MT_N + 1;
    this.initByArray(words.length ? words : [0]);
  }

  initGenrand(s) {
    const mt = this.mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < MT_N; i += 1) {
      const x = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = (Math.imul(1812433253, x) + i) >>> 0;
    }
    this.mti = MT_N;
  }

  initByArray(key) {
    const mt = this.mt;
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    for (let k = Math.max(MT_N, key.length); k > 0; k -= 1) {
      const x = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(x, 1664525)) + key[j] + j) >>> 0;
      i += 1; j += 1;
      if (i >= MT_N) { mt[0] = mt[MT_N - 1]; i = 1; }
      if (j >= key.length) j = 0;
    }
    for (let k = MT_N - 1; k > 0; k -= 1) {
      const x = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(x, 1566083941)) - i) >>> 0;
      i += 1;
      if (i >= MT_N) { mt[0] = mt[MT_N - 1]; i = 1; }
    }
    mt[0] = 0x80000000;
  }

  uint32() {
    const mt = this.mt;
    if (this.mti >= MT_N) {
      let kk = 0;
      let y;
      for (; kk < MT_N - MT_M; kk += 1) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + MT_M] ^ (y >>> 1) ^ ((y & 1) ? 0x9908b0df : 0);
      }
      for (; kk < MT_N - 1; kk += 1) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + (MT_M - MT_N)] ^ (y >>> 1) ^ ((y & 1) ? 0x9908b0df : 0);
      }
      y = (mt[MT_N - 1] & 0x80000000) | (mt[0] & 0x7fffffff);
      mt[MT_N - 1] = mt[MT_M - 1] ^ (y >>> 1) ^ ((y & 1) ? 0x9908b0df : 0);
      this.mti = 0;
    }
    let y = mt[this.mti];
    this.mti += 1;
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** A float in [0, 1) with 53 random bits, exactly as Python's random(). */
  random() {
    const a = this.uint32() >>> 5;
    const b = this.uint32() >>> 6;
    return (a * 67108864.0 + b) * (1.0 / 9007199254740992.0);
  }

  /** Python's gammavariate for 0 < alpha < 1 (algorithm GS), the only case the simulation uses. */
  gammavariate(alpha, beta) {
    if (!(alpha > 0 && alpha < 1) || !(beta > 0)) throw new RangeError('gammavariate: 0 < alpha < 1 only');
    for (;;) {
      const u = this.random();
      const b = (Math.E + alpha) / Math.E;
      const p = b * u;
      const x = p <= 1.0 ? p ** (1.0 / alpha) : -Math.log((b - p) / alpha);
      const u1 = this.random();
      if (p > 1.0) {
        if (u1 <= x ** (alpha - 1.0)) return x * beta;
      } else if (u1 <= Math.exp(-x)) {
        return x * beta;
      }
    }
  }
}

/** Correctly rounded sum (Python's math.fsum: Shewchuk's exact partials). */
export function fsum(values) {
  const partials = [];
  for (let x of values) {
    let i = 0;
    for (let y of partials) {
      if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
      const hi = x + y;
      const lo = y - (hi - x);
      if (lo) partials[i++] = lo;
      x = hi;
    }
    partials.length = i;
    if (x !== 0) partials.push(x);
  }
  let n = partials.length;
  if (!n) return 0;
  let hi = partials[--n];
  let lo = 0;
  while (n > 0) {
    const x = hi;
    const y = partials[--n];
    hi = x + y;
    const yr = hi - x;
    lo = y - yr;
    if (lo) break;
  }
  if (n > 0 && ((lo < 0 && partials[n - 1] < 0) || (lo > 0 && partials[n - 1] > 0))) {
    const y = lo * 2;
    const x = hi + y;
    if (y === x - hi) hi = x;
  }
  return hi;
}

// Python's json.dumps(list_of_str, ensure_ascii=False): '["a", "b"]'
function pyJsonList(items) {
  return `[${items.map((t) => JSON.stringify(String(t))).join(', ')}]`;
}

function rngFor(mode, caseText, question, options) {
  const key = `${mode}|${caseText}|${question}|${pyJsonList(options)}`;
  return new PyRandom(sha256Hex(key).slice(0, 16));
}

function share(rng, n, total) {
  if (n <= 0) return [];
  const g = [];
  for (let i = 0; i < n; i += 1) g.push(rng.gammavariate(0.6, 1.0) + 1e-9);
  let s = 0;
  for (const x of g) s += x;
  return g.map((x) => (total * x) / s);
}

// ===========================================================================
// Display rules (the server's, also mirrored by app.js)
// ===========================================================================
function halfUp12(v) { return Math.round(Number(v.toPrecision(12))); }

export function fmtPct(p) {
  const x = Number(p);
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

export function fmtConf(c) {
  const x = Number(c);
  if (x >= 1) return '100%';
  if (x <= 0) return '0%';
  const t = halfUp12(x * 1000);
  if (t >= 1000) return '>99.9%';
  if (t <= 0) return '<0.1%';
  return `${Math.floor(t / 10)}.${t % 10}%`;
}

function normalizeText(s) {
  const t = String(s || '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]|_/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.replace(/^(?:a|an|the)\s+/, '');
}

function isReserved(s) {
  const bare = String(s).replace(/\([^()]*\)|\[[^[\]]*\]/g, ' ');
  return RESERVED.has(normalizeText(s)) || RESERVED.has(normalizeText(bare));
}

function cpLen(s) { return [...String(s)].length; }
function letters(n) { return Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i)); }
function pyStrip(s) { return String(s).replace(/^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/g, ''); }
function round6(x) { return Number(Number(x).toFixed(6)); }
function clamp01(x) { return Math.min(1, Math.max(0, x)); }

/** Options sorted by probability, descending; ties keep input order. */
function ranked(rows) {
  return rows.map((o, i) => [o, i]).sort((a, b) => b[0].prob - a[0].prob || a[1] - b[1]).map(([o]) => o);
}

function normEntropy(ps) {
  const n = ps.length;
  if (n < 2) return 0;
  const h = -ps.reduce((acc, p) => acc + (p > 0 ? p * Math.log(p) : 0), 0);
  return Math.max(0, Math.min(1, h / Math.log(n)));
}

function uncertainty(rows) {
  const order = ranked(rows);
  const named = order.filter((o) => !o.something_else);
  const top = order[0];
  const topNamed = named[0];
  const runner = named.length > 1 ? named[1] : null;
  const se = rows.find((o) => o.something_else) || null;
  return {
    top_key: top.key, top_named_key: topNamed.key, top_named_prob: topNamed.prob,
    runner_up_key: runner ? runner.key : null, margin: runner ? topNamed.prob - runner.prob : null,
    norm_entropy: normEntropy(rows.map((o) => o.prob)),
    something_else_leads: !!(se && se.prob > topNamed.prob),
  };
}

function confidenceInfo(rows) {
  const ps = rows.map((o) => o.prob);
  const k = ps.length;
  const pMax = Math.max(...ps);
  const value = Math.max(0, Math.min(1, (k * pMax - 1) / (k - 1)));
  return { value, display: fmtConf(value), method: 'chance_top', k, p_max: pMax };
}

function isBinary(texts) {
  if (texts.length !== 2) return false;
  const k = new Set(texts.map(normalizeText));
  return k.size === 2 && k.has('yes') && k.has('no');
}

// ===========================================================================
// Rationale text: the mock template, then the server's clean-up and number check (strip_sentence)
// ===========================================================================
const BOUNDARY = /[.!?]["'”’)\]]*(\s+)(?=[A-Z("“'‘])|\n[ \t]*\n\s*/g;
const ABBREV = /(?:^|[\s([])(?:e\.g|i\.e|vs|dr|approx|mr|mrs|ms|cf)\.$/i;
const PCT = /(?<![\w.])(\d{1,3}(?:\.\d+)?)\s?(?:%|percent\b|per cent\b)/i;

function sentenceSpans(text) {
  const spans = [];
  let start = 0;
  const push = (a, b) => {
    const seg = text.slice(a, b);
    if (!seg.trim()) return;
    const lead = seg.length - seg.trimStart().length;
    spans.push([a + lead, a + seg.trimEnd().length]);
  };
  BOUNDARY.lastIndex = 0;
  let m;
  while ((m = BOUNDARY.exec(text))) {
    let end;
    if (m[1] !== undefined) {
      end = m.index + m[0].length - m[1].length;
      if (ABBREV.test(text.slice(start, end).replace(/["'”’)\]]+$/, '').slice(-12))) continue;
    } else {
      end = m.index;
    }
    push(start, end);
    start = m.index + m[0].length;
  }
  push(start, text.length);
  return spans;
}

function rationaleText(order) {
  const lead = order[0].text;
  const runner = order.length > 1 ? order[1].text : 'the alternatives';
  const raw = [`The findings described in the case point most toward ${lead}, which is why it ranks first.`,
    `${runner} remains a plausible alternative because the description does not rule it out.`,
    'Further history, examination findings or test results would help separate these possibilities.'].join(' ');
  const text = raw.replace(/\s+/g, ' ').trim();
  // A sentence stating a percentage (an option text may carry one) is removed, as by the server's number check.
  const spans = sentenceSpans(text);
  const keep = spans.filter(([a, b]) => !PCT.test(text.slice(a, b)));
  return { text: keep.map(([a, b]) => text.slice(a, b)).join(' '), removed: spans.length - keep.length };
}

// ===========================================================================
// Testing suggestions: the mock VOI toy, then the server's normalization and value bands
// ===========================================================================
function entropy(ps) { return -ps.reduce((acc, p) => acc + (p > 0 ? p * Math.log(p) : 0), 0); }

function topIndex(ps) {
  let best = 0;
  for (let i = 1; i < ps.length; i += 1) if (ps[i] > ps[best]) best = i;
  return best;
}

function mockSuggestions(probs, options, topK) {
  const keys = Object.keys(probs);
  const p = keys.map((k) => Number(probs[k]));
  const texts = new Map(options.map((o) => [o.key, o.text]));
  const leadI = topIndex(p);
  const others = keys.map((_, i) => i).filter((i) => i !== leadI).sort((a, b) => p[b] - p[a] || a - b);
  const h0 = entropy(p);
  const out = [];
  MOCK_TESTS.slice(0, Math.max(0, Math.min(MOCK_TESTS.length, topK))).forEach(([d, alt], idx) => {
    const n = idx + 1;
    const target = others[alt % others.length];
    const lik = keys.map((_, i) => (i === target ? 0.5 + d : i === leadI ? 0.5 - d : 0.5));
    const results = [];
    let pChange = 0;
    let hAfter = 0;
    for (const [label, l] of [['Positive', lik], ['Negative', lik.map((x) => 1.0 - x)]]) {
      const pr = fsum(p.map((pi, i) => pi * l[i]));
      const post = pr > 0 ? p.map((pi, i) => (pi * l[i]) / pr) : [...p];
      if (topIndex(post) !== leadI) pChange += pr;
      hAfter += pr * entropy(post);
      const wouldReport = {};
      keys.forEach((k, i) => { wouldReport[k] = round6(post[i]); });
      results.push({ result: label, prob: round6(pr), would_report: wouldReport });
    }
    const leadT = texts.get(keys[leadI]) ?? keys[leadI];
    const altT = texts.get(keys[target]) ?? keys[target];
    out.push({
      rank: n,
      test: `Example test ${n} (simulated)`,
      why: `An illustrative result that would help tell ${leadT} from ${altT} (simulated, not from the model).`,
      possible_results: results,
      p_top_changes: round6(pChange),
      uncertainty_reduction: h0 > 0 ? round6(Math.max(0, (h0 - hAfter) / h0)) : 0,
      cost_note: 'Example: bedside test, result in minutes',
    });
  });
  return out;
}

const TAG = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function unescapeHtml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, ent) => {
    if (ent[0] === '#') {
      const cp = ent[1].toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, ent.toLowerCase()) ? ENTITIES[ent.toLowerCase()] : all;
  });
}

function capText(v, cap) {
  if (v == null) return null;
  const s = unescapeHtml(String(v).replace(TAG, '')).replace(TAG, '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const cps = [...s];
  return cps.length <= cap ? s : `${cps.slice(0, cap - 1).join('').trimEnd()}…`;
}

function leaderKey(probs) {
  const keys = Object.keys(probs);
  return keys.length ? keys[topIndex(keys.map((k) => Number(probs[k])))] : null;
}

function shiftOf(dist, probs, leader) {
  const keys = Object.keys(probs).filter((k) => Object.prototype.hasOwnProperty.call(dist, k));
  if (!leader || !keys.includes(leader)) return null;
  const d = {};
  for (const k of keys) d[k] = clamp01(Number(dist[k]));
  const topKey = keys[topIndex(keys.map((k) => d[k]))];
  return {
    leader_key: leader, leader_before: Number(probs[leader]), leader_after: d[leader],
    top_after_key: topKey, top_after_prob: d[topKey], changes_leader: topKey !== leader,
  };
}

function valueBand(impact, bands) {
  const p = impact.p_top_changes;
  const u = impact.uncertainty_unit === 'fraction' ? impact.uncertainty_reduction : null;
  if (p == null && u == null) return [null, []];
  for (const band of ['high', 'medium']) {
    const rule = bands[band];
    const basis = [];
    if (p != null && p + EPS >= Number(rule.p_top_changes)) basis.push('p_top_changes');
    if (u != null && u + EPS >= Number(rule.uncertainty_reduction)) basis.push('uncertainty_reduction');
    if (basis.length) return [band, basis];
  }
  return ['low', []];
}

function normalizeSuggestions(raw, probs, maxSuggestions, bands) {
  const leader = leaderKey(probs);
  const items = [];
  for (const m of raw) {
    const test = capText(m.test, CAPS.test);
    if (!test) continue;
    const results = (m.possible_results || []).map((r) => {
      const t = capText(r.result, CAPS.result);
      return t ? { result: t, prob: r.prob == null ? null : clamp01(Number(r.prob)), shift: r.would_report ? shiftOf(r.would_report, probs, leader) : null } : null;
    }).filter(Boolean);
    let sumOk = true;
    if (results.some((r) => r.prob == null)) sumOk = false;
    else if (results.length) sumOk = Math.abs(fsum(results.map((r) => r.prob)) - 1.0) <= SUM_TOL;
    const impact = {
      p_top_changes: m.p_top_changes == null ? null : clamp01(m.p_top_changes),
      uncertainty_reduction: m.uncertainty_reduction == null ? null : clamp01(m.uncertainty_reduction),
      uncertainty_unit: m.uncertainty_reduction == null ? null : 'fraction',
      uncertainty_raw: null,
    };
    const [band, basis] = valueBand(impact, bands);
    items.push({
      rank: m.rank,
      test,
      why: capText(m.why, CAPS.why),
      possible_results: results,
      results_sum_ok: sumOk,
      expected_impact: impact,
      value: { band, source: band ? 'thresholds' : null, basis },
      numbers_withheld: false,
      withheld_reason: null,
      cost_note: capText(m.cost_note, CAPS.cost_note),
    });
  }
  items.sort((a, b) => a.rank - b.rank);
  const out = items.slice(0, maxSuggestions).map((it, i) => ({ ...it, rank: i + 1 }));
  out.sort((a, b) => (BAND_ORDER[a.value.band] ?? 3) - (BAND_ORDER[b.value.band] ?? 3) || a.rank - b.rank);
  return out;
}

// ===========================================================================
// Recorded outputs (demo-recorded.json)
// ===========================================================================
export const RECORDING_FORMAT = 'decision-studio-recording';
const RECORDED_URL = /^demo-recorded\.json(?:\?v=\d{1,20})?$/;

function candidatesKey(c, q, n) { return JSON.stringify([c, q, n]); }
function decideKey(c, q, mode, opts) { return JSON.stringify([c, q, mode, opts]); }
function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
function clone(x) { return JSON.parse(JSON.stringify(x)); }

/** A run's recorded evidence (``r.evidence``) -> {attempt: response}: one response (it has a state) is for its
 *  rationale_attempt, else attempt 0; an object of responses keyed "0".."5" as it is. Anything else: {}. */
export function evidenceByAttempt(ev) {
  if (!isObj(ev)) return {};
  if (typeof ev.state === 'string') {
    const a = ev.rationale_attempt == null ? 0 : ev.rationale_attempt;
    return Number.isInteger(a) && a >= 0 && a <= MAX_RATIONALE_ATTEMPT ? { [String(a)]: ev } : {};
  }
  const out = {};
  for (const [k, v] of Object.entries(ev)) {
    if (/^[0-5]$/.test(k) && isObj(v) && typeof v.state === 'string') out[k] = v;
  }
  return out;
}

function sameText(a, b) { return String(a).replace(/\s+/g, ' ').trim() === String(b).replace(/\s+/g, ' ').trim(); }

/** A parsed demo-recorded.json -> {meta, candidates: Map, decides: Map, labels} (the replay index), or null when it
 *  is not a usable recording (then everything is simulated, exactly as without one). A run whose parts do not fit
 *  together (an open run whose candidates are not its options, a decide response with another option count) is
 *  left out. */
export function indexRecording(data) {
  if (!isObj(data) || data.format !== RECORDING_FORMAT || data.format_version !== 1) return null;
  const meta = data.meta;
  if (!isObj(meta) || typeof meta.model_label !== 'string' || !meta.model_label.trim() || !isObj(data.samples)) return null;
  const candidates = new Map();
  const decides = new Map();
  const labels = [];
  let evidence = 0;                // replayable runs that carry a recorded cited rationale
  for (const s of Object.values(data.samples)) {
    if (!isObj(s) || !Array.isArray(s.runs)) continue;
    let used = false;
    for (const r of s.runs) {
      const q = isObj(r) ? r.request : null;
      if (!isObj(q) || typeof q.case !== 'string' || typeof q.question !== 'string' || !Array.isArray(q.options)
        || q.options.some((o) => typeof o !== 'string') || (q.mode !== 'given' && q.mode !== 'open')) continue;
      if (!isObj(r.decide) || !Array.isArray(r.decide.options) || !isObj(r.rationale) || !Object.keys(r.rationale).length
        || !isObj(r.testing)) continue;
      const c = pyStrip(q.case);
      const qq = pyStrip(q.question);
      const opts = q.options.map(pyStrip);
      if (r.decide.options.length !== opts.length + (q.mode === 'open' ? 1 : 0)) continue;
      if (q.mode === 'open') {
        const cands = isObj(r.candidates) && Array.isArray(r.candidates.candidates) ? r.candidates.candidates : null;
        if (!cands || !Number.isInteger(r.n) || JSON.stringify(cands.map((x) => pyStrip(String(x)))) !== JSON.stringify(opts)) continue;
        candidates.set(candidatesKey(c, qq, r.n), r.candidates);
      }
      decides.set(decideKey(c, qq, q.mode, opts), r);
      if (Object.keys(evidenceByAttempt(r.evidence)).length) evidence += 1;
      used = true;
    }
    if (used && typeof s.label === 'string') labels.push(s.label);
  }
  if (!decides.size) return null;
  return { meta, candidates, decides, labels, evidence };
}

/** The recorded rationale for a "Try again" attempt: that attempt's, else the nearest recorded one below it, else
 *  the first recorded. */
function recordedAttempt(byAttempt, attempt) {
  if (isObj(byAttempt[String(attempt)])) return byAttempt[String(attempt)];
  const have = Object.keys(byAttempt).map(Number).filter((a) => Number.isInteger(a) && isObj(byAttempt[String(a)])).sort((a, b) => a - b);
  const below = have.filter((a) => a <= attempt);
  return byAttempt[String(below.length ? below[below.length - 1] : have[0])];
}

/** Browser only: the recording named by <meta name="demo-recorded" content="demo-recorded.json?v=..."> (this
 *  folder, same origin), parsed; null without the meta tag or on any failure. */
export async function loadRecording(doc = globalThis.document, fetchFn = globalThis.fetch) {
  try {
    const m = doc && typeof doc.querySelector === 'function' ? doc.querySelector('meta[name="demo-recorded"]') : null;
    const url = m ? m.getAttribute('content') : null;
    if (!url || !RECORDED_URL.test(url) || typeof fetchFn !== 'function') return null;
    const res = await fetchFn(url, { cache: 'no-cache', credentials: 'same-origin', redirect: 'error' });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ===========================================================================
// The simulated server
// ===========================================================================
class DemoError extends Error {
  constructor(code, status, fields = null) {
    super(code);
    this.code = code;
    this.status = status;
    this.fields = fields;
  }
}

function abortError() {
  try { return new DOMException('The operation was aborted.', 'AbortError'); } catch {
    const e = new Error('The operation was aborted.');
    e.name = 'AbortError';
    return e;
  }
}

function randomHex(n) {
  const bytes = new Uint8Array(n);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < n; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function now() { return (globalThis.performance && performance.now()) || Date.now(); }

/** createDemoServer({latencyScale, recording}) -> {request(path, body, signal) -> Promise<{status, data}>}.
 *  ``recording``: a parsed demo-recorded.json, or a promise of one (null / absent: simulated outputs only). */
export function createDemoServer({ latencyScale = 1, recording = null } = {}) {
  const runs = new Map();          // run token -> {rid, sig, probs, recorded}; in memory only, never stored
  const cfg = DEMO_CONFIG;
  const L = cfg.limits;
  let rec = null;                  // the replay index (indexRecording), once the recording has loaded
  const recReady = Promise.resolve(recording).then((d) => {
    try { rec = indexRecording(d); } catch { rec = null; }
  }, () => { rec = null; });

  function sleep(stage, signal) {
    const ms = LATENCY_MS[stage] * latencyScale;
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(abortError()); return; }
      if (!(ms > 0)) { resolve(); return; }
      const onAbort = () => { clearTimeout(timer); reject(abortError()); };
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function obj(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DemoError('invalid_input', 422, [{ field: 'body', problem: 'invalid' }]);
    return body;
  }

  function checkCaseQuestion(body, fields) {
    const missing = ['case', 'question'].filter((k) => typeof body[k] !== 'string');
    if (missing.length) throw new DemoError('invalid_input', 422, missing.map((field) => ({ field, problem: 'required' })));
    const c = pyStrip(body.case);
    const q = pyStrip(body.question);
    if (!c) fields.push({ field: 'case', problem: 'required' });
    else if (cpLen(c) < L.min_case_chars) fields.push({ field: 'case', problem: 'too_short' });
    else if (cpLen(c) > L.max_case_chars) fields.push({ field: 'case', problem: 'too_long' });
    if (!q) fields.push({ field: 'question', problem: 'required' });
    else if (cpLen(q) > L.max_question_chars) fields.push({ field: 'question', problem: 'too_long' });
    return [c, q];
  }

  function checkInputs(body) {
    obj(body);
    if (body.mode !== 'given' && body.mode !== 'open') throw new DemoError('invalid_input', 422, [{ field: 'mode', problem: 'invalid' }]);
    if (!Array.isArray(body.options) || body.options.some((o) => typeof o !== 'string')) {
      throw new DemoError('invalid_input', 422, [{ field: 'options', problem: 'invalid' }]);
    }
    const fields = [];
    const [c, q] = checkCaseQuestion(body, fields);
    const mode = body.mode;
    const opts = body.options.map(pyStrip);
    const maxN = mode === 'given' ? Math.min(L.max_options, 26) : Math.min(L.max_candidates, L.max_options - 1);
    if (opts.length > maxN) fields.push({ field: 'options', problem: 'too_many' });
    else if (opts.length < 2) fields.push({ field: 'options', problem: 'too_few' });
    else {
      const seen = new Map();
      opts.forEach((o, i) => {
        const f = `options[${i}]`;
        if (!o) { fields.push({ field: f, problem: 'required' }); return; }
        if (cpLen(o) > L.max_option_chars) { fields.push({ field: f, problem: 'too_long' }); return; }
        if (mode === 'open' && isReserved(o)) { fields.push({ field: f, problem: 'reserved' }); return; }
        const key = normalizeText(o) || o;
        if (seen.has(key)) { fields.push({ field: f, problem: `duplicate_of:${seen.get(key)}` }); return; }
        seen.set(key, letters(i + 1)[i]);
      });
    }
    if (fields.length) throw new DemoError('invalid_input', 422, fields);
    return { c, q, mode, opts };
  }

  function shownTexts(mode, opts) { return mode === 'open' ? [...opts, SOMETHING_ELSE] : [...opts]; }
  function signature(inp) { return JSON.stringify([inp.c, inp.q, inp.mode, inp.opts]); }

  function rowsOf(keys, texts, probs, mode) {
    return keys.map((k, i) => ({
      key: k, text: texts[i], prob: probs[k], raw_prob: probs[k], display: fmtPct(probs[k]),
      something_else: mode === 'open' && i === keys.length - 1,
    }));
  }

  function verify(body) {
    const inp = checkInputs(body);
    const run = typeof body.run_token === 'string' ? runs.get(body.run_token) : null;
    if (!run) throw new DemoError('bad_token', 400);
    if (run.sig !== signature(inp)) throw new DemoError('run_mismatch', 409);
    return { inp, run };
  }

  function configResponse() {
    const out = clone(cfg);
    // "Cite evidence" is offered only when the recording carries at least one recorded cited rationale: the demo
    // never searches PubMed, so without one every click could only answer "disabled"
    out.evidence.enabled = !!(rec && rec.evidence > 0);
    if (rec) {
      const m = rec.meta;
      out.demo_recording = {
        model_label: m.model_label, readout: typeof m.readout === 'string' ? m.readout : null,
        recorded_at: typeof m.recorded_at === 'string' ? m.recorded_at : null, samples: [...rec.labels],
      };
    }
    return out;
  }

  async function candidates(body, signal) {
    const t0 = now();
    obj(body);
    const fields = [];
    const [c, q] = checkCaseQuestion(body, fields);
    const n = body.n == null ? L.default_candidates : body.n;
    if (!Number.isInteger(n)) fields.push({ field: 'n', problem: 'invalid' });
    else if (n < L.min_candidates || n > L.max_candidates) fields.push({ field: 'n', problem: n < L.min_candidates ? 'too_few' : 'too_many' });
    if (fields.length) throw new DemoError('invalid_input', 422, fields);
    await sleep('candidates', signal);
    const hit = rec && rec.candidates.get(candidatesKey(c, q, n));
    if (hit) return clone(hit);
    return {
      candidates: Array.from({ length: n }, (_, i) => `Mock candidate ${i + 1}`), generated: n,
      dropped_duplicates: 0, dropped_reserved: 0, dropped_off_topic: 0,
      prompt_version: cfg.protocol.candidate_prompt_version, timing_ms: Math.round(now() - t0),
    };
  }

  async function decide(body, signal) {
    const t0 = now();
    const inp = checkInputs(body);
    await sleep('decide', signal);
    const hit = rec && rec.decides.get(decideKey(inp.c, inp.q, inp.mode, inp.opts));
    if (hit) {
      const d = clone(hit.decide);
      const probs = {};
      for (const o of d.options) probs[o.key] = Number(o.prob);
      const rid = `r_${randomHex(4)}`;
      const token = `demo.${rid}.${randomHex(8)}`;
      runs.set(token, { rid, sig: signature(inp), probs, recorded: hit });
      return { ...d, run_id: rid, run_token: token, backend: 'recorded' };
    }
    const texts = shownTexts(inp.mode, inp.opts);
    const keys = letters(texts.length);
    const rng = rngFor(inp.mode, inp.c, inp.q, texts);
    let ps = share(rng, texts.length, 1.0);
    const s = fsum(ps);
    ps = ps.map((p) => p / s);
    const mass = 0.95 + 0.049 * rng.random();
    const probs = {};
    keys.forEach((k, i) => { probs[k] = ps[i]; });
    const rows = rowsOf(keys, texts, probs, inp.mode);
    const unc = uncertainty(rows);
    const rid = `r_${randomHex(4)}`;
    const token = `demo.${rid}.${randomHex(8)}`;
    runs.set(token, { rid, sig: signature(inp), probs });
    return {
      run_id: rid, run_token: token, mode: inp.mode, backend: 'mock', options: rows,
      top_key: unc.top_key, top_named_key: unc.top_named_key,
      binary: inp.mode === 'given' && isBinary(texts), mass,
      uncertainty: {
        top_named_prob: unc.top_named_prob, runner_up_key: unc.runner_up_key, margin: unc.margin,
        norm_entropy: unc.norm_entropy, something_else_leads: unc.something_else_leads,
      },
      confidence: confidenceInfo(rows),
      calibration: { method: 'identity', applied: false },
      protocol: { readout: 'answer_probability', thinking: false, prompt_variant: 'eval' },
      lookup: { ...NO_LOOKUP },
      timing_ms: Math.round(now() - t0),
    };
  }

  async function rationale(body, signal) {
    const t0 = now();
    const { inp, run } = verify(body);
    const attempt = body.attempt == null ? 0 : body.attempt;
    if (!Number.isInteger(attempt) || attempt < 0 || attempt > MAX_RATIONALE_ATTEMPT) {
      throw new DemoError('invalid_input', 422, [{ field: 'attempt', problem: attempt < 0 ? 'too_small' : 'too_large' }]);
    }
    await sleep('rationale', signal);
    if (run.recorded) return { ...clone(recordedAttempt(run.recorded.rationale, attempt)), run_id: run.rid };
    const texts = shownTexts(inp.mode, inp.opts);
    const rows = rowsOf(letters(texts.length), texts, run.probs, inp.mode);
    const { text, removed } = rationaleText(ranked(rows));
    const r = cfg.rationale;
    const base = {
      run_id: run.rid, mode: r.mode, max_tokens: r.max_tokens, prompt_version: cfg.protocol.rationale_prompt_version,
      code: null, text: null, words: 0, truncated: false, off_topic_removed: 0,
      numbers: { include_numbers: r.include_numbers, policy: r.numbers_policy, flagged: removed, removed, spans: [] },
    };
    if (!text) return { ...base, state: 'withheld', timing_ms: Math.round(now() - t0) };
    return { ...base, state: 'ok', text, words: text.split(/\s+/).filter(Boolean).length, timing_ms: Math.round(now() - t0) };
  }

  async function evidence(body, signal) {
    const t0 = now();
    const { run } = verify(body);
    // the rationale to revise: its text (the one the page shows) and its "Try again" attempt
    const attempt = body.rationale_attempt == null ? 0 : body.rationale_attempt;
    const fields = [];
    if (!Number.isInteger(attempt) || attempt < 0 || attempt > MAX_RATIONALE_ATTEMPT) {
      fields.push({ field: 'rationale_attempt', problem: Number.isInteger(attempt) && attempt < 0 ? 'too_small' : Number.isInteger(attempt) ? 'too_large' : 'invalid' });
    }
    if (body.rationale_text != null && typeof body.rationale_text !== 'string') fields.push({ field: 'rationale_text', problem: 'invalid' });
    if (fields.length) throw new DemoError('invalid_input', 422, fields);
    // a recorded revision replays only for the attempt (and rationale text) it revised
    const hit = run.recorded ? evidenceByAttempt(run.recorded.evidence)[String(attempt)] : null;
    if (hit && (typeof hit.original_text !== 'string' || typeof body.rationale_text !== 'string'
      || sameText(hit.original_text, body.rationale_text))) {
      await sleep('evidence', signal);
      return { ...clone(hit), run_id: run.rid };
    }
    // the offline answer comes at once: no simulated "Searching PubMed…" for a search that never happens
    return {
      run_id: run.rid, state: 'disabled', text: null, references: [], queries: [],
      searched: { articles_found: 0, articles_read: 0 }, code: EVIDENCE_OFFLINE.code, reason: EVIDENCE_OFFLINE.reason,
      flaw: { ...NO_FLAW }, adjusted: null, timing_ms: Math.round(now() - t0),
    };
  }

  async function testing(body, signal) {
    const t0 = now();
    const { inp, run } = verify(body);
    const texts = shownTexts(inp.mode, inp.opts);
    const keys = letters(texts.length);
    const rows = rowsOf(keys, texts, run.probs, inp.mode);
    const unc = uncertainty(rows);
    await sleep('voi', signal);
    if (run.recorded) return { ...clone(run.recorded.testing), run_id: run.rid };
    const v = cfg.voi;
    const raw = mockSuggestions(run.probs, rows.map((o) => ({ key: o.key, text: o.text, something_else: o.something_else })), v.max_suggestions);
    const items = normalizeSuggestions(raw, run.probs, v.max_suggestions, v.value_bands);
    return {
      run_id: run.rid,
      gate: { trigger: v.trigger, top_named_prob: unc.top_named_prob, threshold: null, overridden: false },
      items, dropped: 0, source: 'mock', reason: null, error_class: null, model_calls: 0,
      state: items.length ? 'ok' : 'empty', meta: null, timing_ms: Math.round(now() - t0),
    };
  }

  const ROUTES = {
    'api/config': ['GET', async () => configResponse()],
    'api/health': ['GET', async () => ({ status: 'mock', latency_ms: 0 })],
    'api/candidates': ['POST', candidates],
    'api/decide': ['POST', decide],
    'api/rationale': ['POST', rationale],
    'api/testing': ['POST', testing],
    'api/evidence': ['POST', evidence],
  };

  async function request(path, body, signal) {
    await recReady;
    const route = String(path).split(/[?#]/)[0].replace(/^(?:\.?\/)+/, '');
    const rid = `q_${randomHex(4)}`;
    const fail = (e) => {
      const error = { code: e.code, message: MESSAGES[e.code] || MESSAGES.internal, request_id: rid };
      if (e.fields) error.fields = e.fields;
      return { status: e.status, data: { error } };
    };
    const entry = ROUTES[route];
    if (!entry) return fail(new DemoError('internal', 500));
    const method = body === undefined ? 'GET' : 'POST';
    if (entry[0] !== method) return fail(new DemoError('internal', 500));
    try {
      return { status: 200, data: await entry[1](body, signal) };
    } catch (e) {
      if (e instanceof DemoError) return fail(e);
      if (e && e.name === 'AbortError') throw e;
      return fail(new DemoError('internal', 500));
    }
  }

  return { request };
}

// In a browser page, install the simulated backend for app.js (demo build only), with the recorded outputs when the
// build ships them. Importing this module elsewhere (node, tests) installs nothing.
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  globalThis.DecisionStudioDemo = createDemoServer({ recording: loadRecording() });
}
