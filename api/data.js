// Fetch the 4 MDA Round Two KoboToolbox forms and reshape them for the dashboard.
// Phone numbers are never copied out of Kobo.

const BASE = process.env.KOBO_SERVER || 'https://kf.kobotoolbox.org';

const FORMS = {
  cdd: { uid: 'aw37HbTg8AAMtGyRLeQYBF', name: 'CDD assessment' },
  sct: { uid: 'af7gLktN9JwFUC5rTqPUvH', name: 'WHO SCT' },
  rapid: { uid: 'ahNTXAGnvTEFyHpjjqLw4R', name: 'Rapid assessment' },
  monitor: { uid: 'aZUazJon86R6H4JLLrXVqk', name: 'District monitoring' },
};

async function get(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Token ${token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Kobo answered ${res.status} for ${url.replace(/\?.*/, '')}`);
  return res.json();
}

async function fetchForm(uid, token) {
  const asset = await get(`${BASE}/api/v2/assets/${uid}/?format=json`, token);
  const rows = [];
  let url = `${BASE}/api/v2/assets/${uid}/data/?format=json&limit=1000`;
  while (url) {
    const page = await get(url, token);
    rows.push(...page.results);
    url = page.next;
  }
  return { asset, rows };
}

function labeller(asset) {
  const lists = {};
  for (const c of asset.content.choices || []) {
    (lists[c.list_name] ||= {})[c.name] = (c.label && c.label[0]) || c.name;
  }
  const byQ = {};
  for (const q of asset.content.survey || []) {
    if (q.select_from_list_name) byQ[q.name] = lists[q.select_from_list_name] || {};
  }
  const lab = (q, code) => (code == null || code === '' ? null : (byQ[q] && byQ[q][code]) || code);
  const labs = (q, codes) => String(codes || '').split(/\s+/).filter(Boolean).map((c) => lab(q, c));
  return { lab, labs };
}

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const gps = (v) => {
  const p = String(v || '').trim().split(/\s+/).map(Number);
  return p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [p[0], p[1]] : [null, null];
};
const day = (r) => (r._submission_time || '').slice(0, 10) || null;

// ---------------- supervisor name merging ----------------
// Supervisors type their names differently from form to form ("HERBERT YANKEY", "Herbert yankey",
// "herert yankey"). Names are merged when, within the same district, they:
//   1. match after ignoring capitals, spacing, punctuation, word order and single-letter initials;
//   2. are the same letters with or without a space ("EstherAnaman");
//   3. differ only by small typos in each word ("Georgina Akirefi" / "Georgina Akyirefi");
//   4. are a first name alone that matches exactly one full name ("Jemima" -> "Jemima Stoph").
// The most common spelling is shown. Edit the lists below to force or block a merge.
const SAME_PERSON = [
  // ['Name as typed', 'Correct name'] — confirmed by the regional team
  ['Christian Pray', 'Christian Prah'],
  ['Christiana Prah', 'Christian Prah'],
  ['Emmanuella Macklin', 'Emmanuella Maclean'],
  ['Josephine Yeboah', 'Josephine Owusu-Yeboah'],
  ['Clement Tettey and Clement Amankwah', 'Clement Tettey'],
];
const NOT_SAME_PERSON = [
  // ['Name A', 'Name B'] — names that look alike but are different people
];
const SPELLING = { 'getrude noami sarpomaah': 'Gertrude Noami Sarpomaah' };

function cleanName(n) {
  n = String(n || '').replace(/["“”\n\t]+/g, ' ').replace(/(\w)\.(?=\w)/g, '$1 ').replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim();
  return n.split(' ').map((w) => (w === w.toUpperCase() && w.length <= 3 ? w : w.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join('-'))).join(' ');
}
const nameTokens = (n) => n.toLowerCase().replace(/-/g, ' ').replace(/[^a-z ]/g, ' ').split(/\s+/).filter((t) => t.length > 1 && !['dr', 'mr', 'mrs', 'ms'].includes(t));
const nameKey = (n) => nameTokens(n).sort().join(' ');
function similarity(a, b) { // 1 - normalised edit distance
  if (a === b) return 1;
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => { const row = new Array(n + 1).fill(0); row[0] = i; return row; });
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - d[m][n] / Math.max(m, n);
}

function mergeSupervisorNames(rows) {
  const blocked = new Set(NOT_SAME_PERSON.map(([a, b]) => [nameKey(a), nameKey(b)].sort().join('|')));
  const forced = new Map(SAME_PERSON.map(([a, b]) => [nameKey(cleanName(a)), nameKey(cleanName(b))]));
  const forcedName = new Map(SAME_PERSON.map(([, b]) => [nameKey(cleanName(b)), b]));
  const groups = new Map(); // key -> { rows, district }
  for (const r of rows) {
    if (!r.interviewer) continue;
    let k = nameKey(cleanName(r.interviewer));
    if (forced.has(k)) k = forced.get(k);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, { rows: [] });
    groups.get(k).rows.push(r);
  }
  for (const g of groups.values()) {
    const c = new Map(); g.rows.forEach((r) => c.set(r.district, (c.get(r.district) || 0) + 1));
    g.district = [...c].sort((a, b) => b[1] - a[1])[0][0];
  }
  const keys = [...groups.keys()].sort((a, b) => groups.get(b).rows.length - groups.get(a).rows.length);
  const parent = new Map(keys.map((k) => [k, k]));
  const find = (k) => { while (parent.get(k) !== k) k = parent.get(k); return k; };
  const isBlocked = (a, b) => blocked.has([a, b].sort().join('|'));
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) {
    const a = keys[i], b = keys[j];
    if (groups.get(a).district !== groups.get(b).district || isBlocked(a, b)) continue;
    const ta = a.split(' '), tb = b.split(' ');
    const perms = (t) => (t.length > 3 ? [t.join('')] : t.length === 3 ? [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((p) => p.map((i) => t[i]).join('')) : t.length === 2 ? [t[0] + t[1], t[1] + t[0]] : [t[0]]);
    const sameLetters = perms(ta).some((x) => perms(tb).includes(x));
    const typo = ta.length === tb.length && ta.length > 1 && similarity(a, b) >= 0.86 && ta.every((t, x) => similarity(t, tb[x]) >= 0.75);
    if (sameLetters || typo) parent.set(find(b), find(a));
  }
  for (const a of keys) { // first name alone -> the one full name in that district
    if (a.includes(' ')) continue;
    const d = groups.get(a).district;
    const roots = new Set(keys.filter((b) => b !== a && b.includes(' ') && groups.get(b).district === d && b.split(' ').includes(a) && !isBlocked(a, b)).map(find));
    if (roots.size === 1) parent.set(find(a), [...roots][0]);
  }
  const clusters = new Map();
  for (const k of keys) { const r = find(k); if (!clusters.has(r)) clusters.set(r, []); clusters.get(r).push(k); }
  for (const members of clusters.values()) {
    const all = members.flatMap((k) => groups.get(k).rows);
    const counts = new Map();
    all.forEach((r) => { const c = cleanName(r.interviewer); if (c.includes(' ')) counts.set(c, (counts.get(c) || 0) + 1); });
    let best = [...counts].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0] || cleanName(all[0].interviewer);
    best = best.replace(/\s+[A-Z]$/, ''); // drop a trailing initial ("Christian Sarfo A")
    best = SPELLING[best.toLowerCase()] || best;
    const confirmed = members.find((k) => forcedName.has(k));
    if (confirmed) best = forcedName.get(confirmed);
    all.forEach((r) => { if (r.interviewer !== best) r.interviewer_as_typed = r.interviewer; r.interviewer = best; });
  }
}

async function buildData(token) {
  const out = { submissions: [], multi: [], cdd: [], rapid_hh: [], sct_sites: [], monitor: [] };
  let curDate = null;
  const addMulti = (form, topic, district, options) => {
    for (const o of options) out.multi.push({ form, topic, district, option: o, date: curDate });
  };

  const fetched = await Promise.all(Object.entries(FORMS).map(async ([key, f]) => [key, f, await fetchForm(f.uid, token)]));

  for (const [key, f, { asset, rows }] of fetched) {
    const { lab, labs } = labeller(asset);
    for (const r of rows) {
      const district = lab('Select_Name_of_District', r.Select_Name_of_District);
      const g = { cdd: r._7_Get_GPS_Location, sct: r.GPS_Location, rapid: r.GPS, monitor: null }[key];
      const [lat, lon] = gps(g);
      const sub = r._5_Name_of_Sub_District || r.Name_of_Sub_district || r.Name_of_Sub_District || null;
      const com = r._6_Name_of_Community || r.Name_of_Community || null;
      curDate = day(r);
      const who = (r._1_Name_of_Interviewer || r.Name_of_interviewer || r.Name_of_Interviewer || r.Name_of_supervisor || '').trim() || null;
      const acc = num(String(g || '').trim().split(/\s+/)[3]);
      const t0 = Date.parse(r.start), t1 = Date.parse(r.end), ts = Date.parse((r._submission_time || '') + 'Z');
      out.submissions.push({
        id: r._id, form: f.name, district, sub_district: sub, community: com, interviewer: who, date: day(r), lat, lon,
        gps_accuracy_m: acc == null ? null : Math.round(acc * 10) / 10,
        started_at: Number.isFinite(t0) ? new Date(t0).toISOString() : null,
        finished_at: Number.isFinite(t1) ? new Date(t1).toISOString() : null,
        submitted_at: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
        duration_min: Number.isFinite(t0) && Number.isFinite(t1) ? Math.round((t1 - t0) / 6000) / 10 : null,
        upload_delay_h: Number.isFinite(t1) && Number.isFinite(ts) ? Math.round((ts - t1) / 360000) / 10 : null,
        items: key === 'rapid' ? (r.group_oy3xc50 || []).length : key === 'sct' ? (r.Interviewing_of_individuals || []).length : null,
      });

      if (key === 'cdd') {
        out.cdd.push({
          id: r._id, district, community: com, date: day(r),
          trained: lab('Was_Training_done_before_distr', r.Was_Training_done_before_distr),
          social_mobilization: lab('_11_Was_social_mobi_ine_was_distributed', r._11_Was_social_mobi_ine_was_distributed),
          expected_pay: r._10_How_much_will_yo_n_after_distribution || null,
        });
        addMulti(f.name, 'Who trained the CDDs', district, labs('_9_If_Yes_who_did_the_training', r._9_If_Yes_who_did_the_training));
        addMulti(f.name, 'Social mobilization channels (community)', district, labs('hat_social_mobilization_activi', r.hat_social_mobilization_activi));
      } else if (key === 'rapid') {
        const p = 'group_oy3xc50/';
        (r.group_oy3xc50 || []).forEach((h, i) => {
          out.rapid_hh.push({
            id: `${r._id}-${i + 1}`, submission_id: r._id, district, sub_district: sub, community: com, date: day(r),
            visited: lab('House_visited_by_volunteer', h[p + 'House_visited_by_volunteer']),
            persons: num(h[p + 'Number_of_Persons_living_the_household']),
            treated: num(h[p + 'Number_of_persons_who_were_treated']),
            adults_seen: num(h[p + 'Number_of_adults_seen']),
            adults_aware: num(h[p + 'Number_of_adults_awa_l_of_monitoring_team']),
          });
          addMulti(f.name, 'Reasons not treated', district, labs('Reasons_given_for_persons_who_', h[p + 'Reasons_given_for_persons_who_']).filter((x) => !x.startsWith('N/A')));
          addMulti(f.name, 'Reasons for refusal', district, labs('Reasons_for_Refusal', h[p + 'Reasons_for_Refusal']).filter((x) => x !== 'N/A'));
          addMulti(f.name, 'Sources of information', district, labs('Sources_of_Information', h[p + 'Sources_of_Information']));
        });
      } else if (key === 'sct') {
        const p = 'Interviewing_of_individuals/';
        const people = r.Interviewing_of_individuals || [];
        const offered = people.filter((x) => String(x[p + 'q1'] || '').toLowerCase() === 'yes').length;
        let swallowed = people.filter((x) => String(x[p + 'Q1_001'] || '').toLowerCase() === 'yes').length;
        if (!people.length) swallowed = Math.round(num(r.swallow) || 0);
        const decision = swallowed <= 10 ? 'Inadequate' : swallowed <= 15 ? 'Cannot conclude' : 'Good';
        out.sct_sites.push({
          id: r._id, district, sub_district: sub, community: com, date: day(r), interviewer: who,
          disease: lab('Disease_being_assessed', r.Disease_being_assessed),
          interviewed: people.length, offered, swallowed, decision, lat, lon,
        });
        for (const x of people) {
          addMulti(f.name, 'Why not offered', district, labs('If_not_why', x[p + 'If_not_why']));
          addMulti(f.name, 'Why not swallowed', district, labs('If_not_why_001', x[p + 'If_not_why_001']));
        }
      } else if (key === 'monitor') {
        const subs = r.Sub_district_1 || [];
        const cm = subs.reduce((a, s) => a + (num(s['Sub_district_1/Mal']) || 0), 0);
        const cf = subs.reduce((a, s) => a + (num(s['Sub_district_1/Fe']) || 0), 0);
        out.monitor.push({
          id: r._id, district, date: day(r), visit_date: r.Date || null,
          logistics_adequate: lab('Have_adequate_logist_tities_from_BIN_Card', r.Have_adequate_logist_tities_from_BIN_Card),
          ivm_in_stock: (num(r.old) || 0) + (num(r.Received) || 0),
          moxidectin_in_stock: (num(r._11_Old_Stock_of_Moxidectin_Tablets) || 0) + (num(r._12_Q_ty_of_Moxidectin_Received) || 0),
          health_workers_trained: num(r.Total_Number_of_health_workers_) || (num(r.Male) || 0) + (num(r.Female) || 0),
          cdds_trained_male: cm, cdds_trained_female: cf, cdds_trained: cm + cf,
          communities: subs.reduce((a, s) => a + (num(s['Sub_district_1/No_of_Communities']) || 0), 0),
          social_mobilization: lab('Have_social_mobilization_been_', r.Have_social_mobilization_been_),
          data_plan: lab('Is_there_a_plan_for_data_management_', r.Is_there_a_plan_for_data_management_),
          dhims_entry: lab('Does_plan_include_en_DA_data_into_DHIMS_2', r.Does_plan_include_en_DA_data_into_DHIMS_2),
          hard_to_reach: lab('Do_you_have_any_diff_within_this_district', r.Do_you_have_any_diff_within_this_district),
        });
        addMulti(f.name, 'District challenges', district, labs('What_challenge_s_do_ope_to_overcome_them', r.What_challenge_s_do_ope_to_overcome_them));
        addMulti(f.name, 'Recommendations for NTDP', district, labs('Do_you_have_Recommendation_for_the_NTDP', r.Do_you_have_Recommendation_for_the_NTDP));
        addMulti(f.name, 'Social mobilization channels (district)', district, labs('What_social_mobilization_activ', r.What_social_mobilization_activ));
      }
    }
  }
  mergeSupervisorNames(out.submissions);
  const byId = new Map(out.submissions.map((r) => [String(r.id), r.interviewer]));
  out.sct_sites.forEach((r) => { if (byId.has(String(r.id))) r.interviewer = byId.get(String(r.id)); });
  out.generated_at = new Date().toISOString();
  return out;
}


// GET /api/data — live submissions from KoboToolbox.
// The Kobo token stays on the server (Vercel environment variable KOBO_TOKEN);
// the browser only ever sees the reshaped data below.
// Vercel's edge cache keeps a copy for 5 minutes so Kobo isn't hit on every visit.
export default async function handler(req, res) {
  const token = process.env.KOBO_TOKEN;
  if (!token) {
    res.status(500).json({ error: 'KOBO_TOKEN is not set on the server.' });
    return;
  }
  try {
    const data = await buildData(token);
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
    res.status(200).json(data);
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String(e.message || e) });
  }
}
