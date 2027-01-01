#!/usr/bin/env node
// Standalone PB SHABD sync script — runs directly by GitHub Actions (no HTTP endpoint needed).
// Usage: node sync-pbshabd.js [--pages N] [--skip-images]
require('dotenv').config();
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

const sharp = require('sharp');
const { generateSlug } = require('./models/News');
const { getAccessToken, findPostBySlug, createPost, uploadMediaBuffer } = require('./lib/wordpress');

const SITE_URL = (process.env.SITE_URL || 'https://voiceofkranti.com').replace(/\/$/, '');


// ── CLI args ────────────────────────────────────────────────────────────────
const args      = process.argv.slice(2);
const maxPages  = parseInt(args[args.indexOf('--pages') + 1]) || 3;
const skipImages = args.includes('--skip-images');

// ── Config ──────────────────────────────────────────────────────────────────
const PBSHABD_BASE       = 'https://shabd.prasarbharati.org';
const IMPORT_TYPES       = new Set(['RUSH', 'PRI', 'URG']);
const VALID_IMAGE_EXTS   = new Set(['.JPG', '.JPEG', '.PNG', '.WEBP', '.GIF']);

const CRIME_CATEGORY_ID = '19';
// Every Indian state + union territory — full national coverage, not just the Hindi belt.
// Names/casing are PB SHABD's own `state` filter values; best-effort guess for the states
// added after the original Hindi-belt-only list (sync-pbshabd-crime.js does NOT need this
// list, it's deliberately MP/Bhopal-only) — if a pass returns 0 stories every run, PB SHABD
// may use a slightly different exact string for that state and it's worth rechecking.
const TARGET_STATES = [
    'UTTAR PRADESH', 'MADHYA PRADESH', 'RAJASTHAN', 'CHHATTISGARH',
    'HARYANA', 'PUNJAB', 'TELANGANA', 'ANDHRA PRADESH',
    'KARNATAKA', 'KERALA', 'BIHAR', 'WEST BENGAL',
    'GUJARAT', 'MAHARASHTRA', 'JHARKHAND', 'UTTARAKHAND',
    'HIMACHAL PRADESH', 'DELHI',
    // Remaining states/UTs — added for full all-India coverage
    'ASSAM', 'ODISHA', 'TAMIL NADU', 'GOA', 'ARUNACHAL PRADESH',
    'MANIPUR', 'MEGHALAYA', 'MIZORAM', 'NAGALAND', 'SIKKIM', 'TRIPURA',
    'JAMMU AND KASHMIR', 'LADAKH', 'CHANDIGARH', 'PUDUCHERRY',
    'ANDAMAN AND NICOBAR ISLANDS', 'LAKSHADWEEP',
    'DADRA AND NAGAR HAVELI AND DAMAN AND DIU',
];

// Priority-ordered: crime is checked first so a story naming a place/topic alongside
// a crime keyword still lands in अपराध. 'rajya' is never a default guess — it's only
// the residual bucket once foreign/national/bhopal/crime/sports/business/entertainment/
// politics/history have all been ruled out (see categorize()'s default return).
const CATEGORY_MAP = {
    'अपराध': 'crime', 'हत्या': 'crime', 'गिरफ्तार': 'crime', 'दुर्घटना': 'crime',
    'बलात्कार': 'crime', 'लूट': 'crime', 'डकैती': 'crime', 'तस्करी': 'crime',
    'फरार': 'crime', 'जेल': 'crime', 'पुलिस': 'crime', 'एफआईआर': 'crime',
    'आरोपी': 'crime', 'अभियुक्त': 'crime', 'शव': 'crime',
    'crime': 'crime', 'murder': 'crime', 'arrested': 'crime', 'accident': 'crime',
    'rape': 'crime', 'robbery': 'crime', 'theft': 'crime', 'police': 'crime', 'fir': 'crime',
    'खेल': 'khel', 'क्रिकेट': 'khel', 'cricket': 'khel', 'football': 'khel', 'ipl': 'khel',
    'hockey': 'khel', 'tennis': 'khel', 'wrestling': 'khel', 'badminton': 'khel', 'sports': 'khel',
    'मनोरंजन': 'manoranjan', 'बॉलीवुड': 'manoranjan', 'फिल्म': 'manoranjan',
    'bollywood': 'manoranjan', 'cinema': 'manoranjan', 'film': 'manoranjan',
    'व्यापार': 'vyapar', 'बाजार': 'vyapar', 'शेयर': 'vyapar', 'अर्थव्यवस्था': 'vyapar',
    'business': 'vyapar', 'economy': 'vyapar', 'market': 'vyapar', 'budget': 'vyapar',
    'राजनीति': 'rajniti', 'चुनाव': 'rajniti', 'संसद': 'rajniti', 'भाजपा': 'rajniti', 'कांग्रेस': 'rajniti',
    'politics': 'rajniti', 'election': 'rajniti', 'parliament': 'rajniti', 'bjp': 'rajniti', 'modi': 'rajniti',
    'विदेश': 'videsh', 'अमेरिका': 'videsh', 'चीन': 'videsh', 'पाकिस्तान': 'videsh',
    'world': 'videsh', 'international': 'videsh', 'china': 'videsh', 'pakistan': 'videsh',
    // Bhopal — city-specific, checked after crime/videsh so a Bhopal crime story stays
    // 'crime' and foreign-datelined stories stay 'videsh'
    'भोपाल': 'bhopal', 'bhopal': 'bhopal',
    // National importance — narrow institutional signals only. Generic "india/desh"
    // mentions are deliberately NOT mapped here so ordinary state news falls to 'rajya'.
    'प्रधानमंत्री': 'desh', 'पीएम मोदी': 'desh', 'केंद्र सरकार': 'desh', 'केंद्रीय मंत्रिमंडल': 'desh',
    'केंद्रीय कैबिनेट': 'desh', 'राष्ट्रपति': 'desh', 'सुप्रीम कोर्ट': 'desh', 'सर्वोच्च न्यायालय': 'desh',
    'केंद्रीय बजट': 'desh', 'आम बजट': 'desh', 'नीति आयोग': 'desh', 'गृह मंत्रालय': 'desh',
    'रक्षा मंत्रालय': 'desh', 'विदेश मंत्रालय': 'desh', 'वित्त मंत्रालय': 'desh',
    'prime minister': 'desh', 'pm modi': 'desh', 'union cabinet': 'desh', 'central government': 'desh',
    'supreme court': 'desh', 'union budget': 'desh', 'niti aayog': 'desh',
};

function categorize(title, stateHint, desc, sourceHint) {
    const checks = [title.toLowerCase(), stateHint.toLowerCase(), (desc || '').toLowerCase()];
    for (const text of checks) {
        for (const [key, val] of Object.entries(CATEGORY_MAP)) {
            if (text.includes(key)) return val;
        }
    }
    // No keyword matched — PB SHABD's own "crime" topic feed mixes in plenty of routine
    // administrative/political stories (CM greetings, relief distribution, etc.), so that
    // hint isn't trustworthy on its own; only the Bhopal search-pass hint is reliable here.
    return sourceHint === 'bhopal' ? sourceHint : 'rajya';
}

// Maps PB SHABD's own `story.state` field (most reliable) and title/description
// keywords to our internal 'rajya' sub-category values. Keep this list in sync with
// STATE_MAP in server.js and STATE_LIST in public/admin.html / public/category.html.
const STATE_MAP = {
    'madhya pradesh': 'mp', 'मध्य प्रदेश': 'mp', 'मध्यप्रदेश': 'mp',
    'indore': 'mp', 'इंदौर': 'mp', 'gwalior': 'mp', 'ग्वालियर': 'mp',
    'jabalpur': 'mp', 'जबलपुर': 'mp', 'ujjain': 'mp', 'उज्जैन': 'mp',
    'uttar pradesh': 'up', 'उत्तर प्रदेश': 'up',
    'bihar': 'bihar', 'बिहार': 'bihar',
    'rajasthan': 'rajasthan', 'राजस्थान': 'rajasthan',
    'maharashtra': 'maharashtra', 'महाराष्ट्र': 'maharashtra',
    'punjab': 'punjab', 'पंजाब': 'punjab',
    'haryana': 'haryana', 'हरियाणा': 'haryana',
    'gujarat': 'gujarat', 'गुजरात': 'gujarat',
    'chhattisgarh': 'chhattisgarh', 'छत्तीसगढ़': 'chhattisgarh',
    'jharkhand': 'jharkhand', 'झारखंड': 'jharkhand',
    'uttarakhand': 'uttarakhand', 'उत्तराखंड': 'uttarakhand',
    'himachal': 'himachal', 'हिमाचल': 'himachal',
    'kerala': 'kerala', 'केरल': 'kerala',
    'telangana': 'telangana',
    'andhra pradesh': 'andhra_pradesh',
    'karnataka': 'karnataka',
    'west bengal': 'west_bengal',
    'delhi': 'delhi', 'दिल्ली': 'delhi', 'new delhi': 'delhi', 'नई दिल्ली': 'delhi',
    'assam': 'assam', 'असम': 'assam',
    'odisha': 'odisha', 'ओडिशा': 'odisha', 'उड़ीसा': 'odisha',
    'tamil nadu': 'tamil_nadu', 'तमिलनाडु': 'tamil_nadu', 'तमिल नाडु': 'tamil_nadu',
    'goa': 'goa', 'गोवा': 'goa',
    'arunachal pradesh': 'arunachal_pradesh', 'अरुणाचल प्रदेश': 'arunachal_pradesh',
    'manipur': 'manipur', 'मणिपुर': 'manipur',
    'meghalaya': 'meghalaya', 'मेघालय': 'meghalaya',
    'mizoram': 'mizoram', 'मिजोरम': 'mizoram',
    'nagaland': 'nagaland', 'नागालैंड': 'nagaland',
    'sikkim': 'sikkim', 'सिक्किम': 'sikkim',
    'tripura': 'tripura', 'त्रिपुरा': 'tripura',
    'jammu and kashmir': 'jammu_kashmir', 'जम्मू और कश्मीर': 'jammu_kashmir', 'जम्मू-कश्मीर': 'jammu_kashmir',
    'ladakh': 'ladakh', 'लद्दाख': 'ladakh',
    'chandigarh': 'chandigarh', 'चंडीगढ़': 'chandigarh',
    'puducherry': 'puducherry', 'पुडुचेरी': 'puducherry', 'पांडिचेरी': 'puducherry',
    'andaman': 'andaman_nicobar', 'अंडमान': 'andaman_nicobar',
    'lakshadweep': 'lakshadweep', 'लक्षद्वीप': 'lakshadweep',
    'dadra': 'dadra_nagar_haveli', 'दादरा': 'dadra_nagar_haveli', 'दमन और दीव': 'dadra_nagar_haveli',
};

function detectState(title, stateHint, desc) {
    // stateHint checked first — PB SHABD's own state field (used for the state-specific
    // fetch passes) is more reliable than keyword-guessing from free text.
    const checks = [(stateHint || '').toLowerCase(), (title || '').toLowerCase(), (desc || '').toLowerCase()];
    for (const text of checks) {
        for (const [key, val] of Object.entries(STATE_MAP)) {
            if (text.includes(key)) return val;
        }
    }
    return 'other';
}

// ── Cookie helpers ───────────────────────────────────────────────────────────
function extractCookies(headers) {
    const out = {};
    for (const c of (headers.getSetCookie?.() || [])) {
        const [nv] = c.split(';');
        const eq = nv.indexOf('=');
        if (eq > 0) out[nv.slice(0, eq).trim()] = nv.slice(eq + 1).trim();
    }
    return out;
}
function cookieHeader(obj) {
    return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('; ');
}

// ── PB SHABD helpers ─────────────────────────────────────────────────────────
async function login() {
    const r = await fetch(`${PBSHABD_BASE}/login`, { signal: AbortSignal.timeout(15000) });
    const html = await r.text();
    const m = html.match(/name="_token"\s+value="([^"]+)"/);
    if (!m) throw new Error('CSRF token not found');
    let cookies = extractCookies(r.headers);

    const auth = await fetch(`${PBSHABD_BASE}/authenticate`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Cookie': cookieHeader(cookies),
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
        body: new URLSearchParams({ _token: m[1], email: process.env.PBSHABD_EMAIL, password: process.env.PBSHABD_PASSWORD }).toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
    });
    cookies = { ...cookies, ...extractCookies(auth.headers) };
    const firstLoc = auth.headers.get('location') || '';
    if (firstLoc.includes('/login') || (auth.status !== 302 && auth.status !== 200))
        throw new Error('Login failed — check PBSHABD_EMAIL / PBSHABD_PASSWORD');

    // Follow all redirects (e.g. /reset → /stories) to establish the session
    let loc = firstLoc;
    while (loc) {
        const redir = await fetch(loc, {
            headers: { 'Cookie': cookieHeader(cookies) },
            redirect: 'manual',
            signal: AbortSignal.timeout(15000),
        });
        cookies = { ...cookies, ...extractCookies(redir.headers) };
        loc = redir.status === 302 ? redir.headers.get('location') : null;
    }
    return cookies;
}

async function fetchPage(cookies, page, state = '', category = '', search = '') {
    const params = new URLSearchParams({ page: String(page), length: '50', filter: 'ALL', language: 'हिन्दी', state, search, category });
    const r = await fetch(`${PBSHABD_BASE}/api/data?${params}`, {
        headers: {
            'Cookie': cookieHeader(cookies),
            'Accept': 'application/json',
            'Authorization': 'Bearer',
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': `${PBSHABD_BASE}/stories`,
        },
        signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`API ${r.status}`);
    return r.json();
}

async function getImageUrl(cookies, mediaId, ext, type = 'IMAGE') {
    const params = new URLSearchParams({ id: mediaId, st: 'pb-s3', ext, type });
    const r = await fetch(`${PBSHABD_BASE}/getS3Urls?${params}`, {
        headers: { 'Cookie': cookieHeader(cookies), 'X-Requested-With': 'XMLHttpRequest' },
        signal: AbortSignal.timeout(10000),
    });
    return r.ok ? (await r.text()).trim() : null;
}


function escapeHtml(value) { return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;'); }

function stripHtml(html) {
    return (html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n')
        .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\n{3,}/g, '\n\n').trim();
}

// PB SHABD returns timestamps without timezone — V8 parses them as UTC, but they're actually IST
function parsePbDate(str) {
    if (!str) return null;
    const d = new Date(str);
    if (isNaN(d.getTime())) return null;
    // No timezone marker → was parsed as local/UTC but actual time is IST → subtract 5h30m
    if (!/[Zz]|[+-]\d{2}:?\d{2}/.test(String(str))) {
        return new Date(d.getTime() - 19800000);
    }
    return d;
}

// Removes PB SHABD metadata header lines and duplicate title from story_intro_line.
// Synopsis text is kept (not dropped) — reinserted as a "## " subheadline (site's
// markdown subheading convention, see admin.html's "## उपशीर्षक" placeholder).
function cleanPbContent(text, title) {
    const norm = s => (s || '').trim().replace(/\s+/g, ' ');
    let t = text.trim();
    let synopsis = '';
    // Everything from the "story folder" footer onward is TV/radio production metadata
    // (byte/soundbite references, clip captions for the newsroom's own editing use) —
    // never meant for public reading. Truncate it before the per-line label filter below.
    const folderIdx = t.search(/इस\s*स्टोरी\s*फोल्डर\s*में/);
    if (folderIdx !== -1) t = t.slice(0, folderIdx).trim();
    t = t.split('\n')
        .filter(line => {
            const trimmed = line.trim();
            const m = trimmed.match(/^Synopsis\s*:\s*(.*)$/i);
            if (m) { synopsis = m[1].trim(); return false; }
            if (/^(Relevance|Slug|Title|Category|Deadline|Priority|Marking)\s*:/i.test(trimmed)) return false;
            // Defensive: drop stray byte/caption/PTC lines even without the folder header above
            if (/^(बाइट|byte|caption|ptc|anchor)\s*:/i.test(trimmed)) return false;
            return true;
        })
        .join('\n').replace(/^\n+/, '').trim();
    // Strip leading title repeat
    const titlePrefix = norm(title).substring(0, 30);
    if (titlePrefix && norm(t).startsWith(titlePrefix)) {
        const end = t.indexOf('\n');
        t = end >= 0 ? t.slice(end) : t;
    }
    t = t.replace(/^\n+/, '').trim();

    // PB often repeats the headline verbatim as the story's final line (their "caption").
    // Per editorial decision: keep it, but bold it so it renders as a highlighted line
    // instead of an unremarkable duplicate paragraph.
    if (t && titlePrefix) {
        const lines = t.split('\n');
        let lastIdx = lines.length - 1;
        while (lastIdx >= 0 && !lines[lastIdx].trim()) lastIdx--;
        if (lastIdx >= 0) {
            const lastLine = lines[lastIdx].trim();
            if (norm(lastLine).startsWith(titlePrefix) && !lastLine.startsWith('**')) {
                lines[lastIdx] = `**${lastLine}**`;
                t = lines.join('\n');
            }
        }
    }

    return synopsis ? (t ? `## ${synopsis}\n\n${t}` : `## ${synopsis}`) : t;
}

// ── Email report ────────────────────────────────────────────────────────────
async function sendReport({ imported, skipped, stories, error }) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return;

    const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
    const ok  = !error;
    const subject = `PB SHABD Sync | ${now}`;

    const rows = stories.map((s, i) => `
    <tr>
      <td style="padding:6px 12px;color:#6b7280">${i + 1}</td>
      <td style="padding:6px 12px">${s.title}</td>
      <td style="padding:6px 12px"><a href="${s.url || (SITE_URL + '/' + s.slug + '/')}" style="color:#1d4ed8">${SITE_URL}/news/${s.slug}</a></td>
    </tr>`).join('');

    const html = `
<div style="font-family:sans-serif;max-width:860px;color:#111">
  <h2 style="color:#1d4ed8;margin-bottom:4px">PB SHABD Sync</h2>
  <p style="color:#6b7280;margin-top:0">${now}</p>
  <p><strong>Status:</strong> ${ok ? '✅ Success' : '❌ Failed — ' + error.message}</p>
  <p><strong>Imported:</strong> ${imported} stories &nbsp;|&nbsp; <strong>Already existed:</strong> ${skipped}</p>
  ${stories.length ? `
  <h3 style="border-bottom:1px solid #e5e7eb;padding-bottom:6px">Imported Stories</h3>
  <table border="1" cellspacing="0" style="border-collapse:collapse;font-size:13px;width:100%;border-color:#e5e7eb">
    <thead><tr style="background:#f8fafc">
      <th style="padding:6px 12px;text-align:left">#</th>
      <th style="padding:6px 12px;text-align:left">Title</th>
      <th style="padding:6px 12px;text-align:left">URL</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>` : '<p>No new stories imported.</p>'}
</div>`;

    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'PB SHABD Sync <onboarding@resend.dev>', to: ['mahmedk13@gmail.com'], subject, html }),
        signal: AbortSignal.timeout(10000),
    });
    if (res.ok) console.log('📧 Report sent to mahmedk13@gmail.com');
    else console.warn('⚠️ Email failed:', await res.text());
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    if (!process.env.PBSHABD_EMAIL || !process.env.PBSHABD_PASSWORD)
        throw new Error('PBSHABD_EMAIL / PBSHABD_PASSWORD not set');
    console.log('🔑 Connecting to WordPress…');
    const wpToken = await getAccessToken();
    console.log('✅ WordPress authentication successful');

    console.log('🔐 Logging into PB SHABD…');
    const cookies = await login();
    console.log('✅ Logged in');

    let totalImported = 0, totalSkipped = 0, totalImageFailures = 0;
    const seenStoryIds = new Set();
    const importedStories = []; // { title, slug, url }

    // Build fetch plan: crime passes first, then per-state, then general
    const fetchPlan = [
        // Crime (all states)
        { page: 1, state: '', pbCatId: CRIME_CATEGORY_ID, search: '', label: 'Crime pg1' },
        { page: 2, state: '', pbCatId: CRIME_CATEGORY_ID, search: '', label: 'Crime pg2' },
        // MP crime specifically — the all-states crime pass above can miss MP stories that
        // PB didn't tag under its crime category but did tag with state=MADHYA PRADESH.
        { page: 1, state: 'MADHYA PRADESH', pbCatId: CRIME_CATEGORY_ID, search: '', label: 'MP Crime' },
        // MP and UP get 2 pages each — priority states
        { page: 1, state: 'MADHYA PRADESH', pbCatId: '', search: '', label: 'MP pg1' },
        { page: 2, state: 'MADHYA PRADESH', pbCatId: '', search: '', label: 'MP pg2' },
        { page: 1, state: 'UTTAR PRADESH',  pbCatId: '', search: '', label: 'UP pg1' },
        { page: 2, state: 'UTTAR PRADESH',  pbCatId: '', search: '', label: 'UP pg2' },
        // Bhopal search
        { page: 1, state: '', pbCatId: '', search: 'भोपाल', label: 'Bhopal pg1' },
        { page: 2, state: '', pbCatId: '', search: 'भोपाल', label: 'Bhopal pg2' },
        // Remaining target states: 1 page each
        ...TARGET_STATES
            .filter(s => s !== 'MADHYA PRADESH' && s !== 'UTTAR PRADESH')
            .map(state => ({ page: 1, state, pbCatId: '', search: '', label: state })),
        // General Hindi sweeps
        ...Array.from({ length: maxPages }, (_, i) => ({ page: i + 1, state: '', pbCatId: '', search: '', label: `General pg${i + 1}` })),
    ];

    for (const { page, state, pbCatId, search, label } of fetchPlan) {
        console.log(`📄 Fetching [${label}]…`);
        // A single flaky PB SHABD/ImageKit/DB request must never kill the whole run (it used
        // to — one timed-out page fetch anywhere in the ~28-pass plan threw uncaught and
        // aborted every remaining pass, which is what "sync keeps timing out" actually was).
        let json;
        try {
            json = await fetchPage(cookies, page, state, pbCatId, search);
        } catch (e) {
            console.warn(`  ⚠️ Skipping [${label}] — fetch failed: ${e.message}`);
            continue;
        }
        const stories = json.data || [];
        if (!stories.length) { console.log(`  No stories for [${label}]`); continue; }
        // This pass's own category signal — used only when no keyword in the story matches
        // anything more specific (see categorize()'s sourceHint fallback).
        const sourceHint = pbCatId === CRIME_CATEGORY_ID ? 'crime' : (search === 'भोपाल' ? 'bhopal' : null);

        let importable = 0, dups = 0;
        for (const story of stories) {
          try {
            if (seenStoryIds.has(story.story_id)) continue;
            const hasImage = (story.media || []).some(m =>
                m.type === 'IMAGE' && VALID_IMAGE_EXTS.has((m.extention || '').toUpperCase()));
            // Import RUSH/PRI/URG always; import ORD only if it has an image (camera icon)
            if (!IMPORT_TYPES.has(story.news_type) && !hasImage) continue;
            seenStoryIds.add(story.story_id);
            importable++;

            const rssLink = `${PBSHABD_BASE}/download?story_id=${story.story_id}`;
            const baseSlug = generateSlug(story.title);
            const existing = await findPostBySlug(wpToken, baseSlug);
            if (existing && existing.ID) { dups++; console.log(`  ↪ Already on WordPress: ${baseSlug}`); continue; }

            // Skip articles older than 24 hours — old stories should have been picked up in earlier syncs
            const storyDate = parsePbDate(story.created_at_src) || parsePbDate(story.created_at);
            if (storyDate && Date.now() - storyDate.getTime() > 24 * 60 * 60 * 1000) {
                console.log(`  ⏭ Old (${storyDate.toISOString().slice(0,10)}): ${story.title.substring(0, 50)}`);
                dups++; continue;
            }

            const raw = stripHtml(story.story_intro_line);
            // Run description through the same cleaner too — it can carry the same
            // "Synopsis :" label, and this fallback was leaking that literal word into content.
            const rawDesc = stripHtml(story.description || '');
            const content = cleanPbContent(raw, story.title) || cleanPbContent(rawDesc, story.title) || '';
            if (!content) continue;

            // Skip thin stories — same 800-char (incl. spaces) minimum as the public feed.
            const plainLen = content.replace(/\s+/g, ' ').trim().length;
            if (plainLen < 800) {
                console.log(`  ⏭ Too short (${plainLen} chars): ${story.title.substring(0, 50)}`);
                dups++; continue;
            }

            let uploadedMedia = [];
            if (!skipImages) {
                const imgMediaList = (story.media || []).filter(m =>
                    m.type === 'IMAGE' && VALID_IMAGE_EXTS.has((m.extention || '').toUpperCase())).slice(0, 1);
                for (const imgMedia of imgMediaList) {
                    const s3Url = await getImageUrl(cookies, imgMedia.media_id, imgMedia.extention).catch(() => null);
                    if (!s3Url) { totalImageFailures++; continue; }
                    try {
                        const source = await fetch(s3Url, { signal: AbortSignal.timeout(20000) });
                        if (!source.ok) throw new Error(`PB image download HTTP ${source.status}`);
                        const type = source.headers.get('content-type') || 'image/jpeg';
                        if (!type.startsWith('image/')) throw new Error('PB media URL did not return an image');
                        const input = Buffer.from(await source.arrayBuffer());
                        const compressed = await sharp(input).rotate()
                            .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
                            .jpeg({ quality: 85, mozjpeg: true }).toBuffer().catch(() => input);
                        const media = await uploadMediaBuffer(wpToken, compressed,
                            `pbshabd-${story.story_id}-${imgMedia.media_id}.jpg`, 'image/jpeg');
                        uploadedMedia.push(media);
                    } catch (imageError) {
                        totalImageFailures++;
                        console.warn(`  ⚠️ Image failed for ${story.title.substring(0, 45)}: ${imageError.message}`);
                    }
                }
            }

            // No real photo found — skip rather than fall back to the generic placeholder,
            // now that PB SHABD volume is healthy enough to raise the quality bar.
            if (!uploadedMedia.length) {
                console.log(`  ⏭ No photo: ${story.title.substring(0, 50)}`);
                dups++; continue;
            }

            const category = categorize(story.title, story.state || '', content, sourceHint);
            const slug = baseSlug;
            const categoryIds = {
                crime: 1365, khel: 1368, manoranjan: 1369, vyapar: 1367,
                rajniti: 1364, videsh: 1363, bhopal: 1360, desh: 1362, rajya: 1359,
            };
            const categoryId = categoryIds[category] || 1359;
            // Keep the first uploaded photo as the WordPress featured image only.
            // Remaining photos stay in the article body, between readable paragraphs.
            const paragraphs = content
                .replace(/\r/g, '')
                .split(/\n+|<br\s*\/?\s*>/i)
                .map((part) => part.trim())
                .filter(Boolean);
            const htmlParts = paragraphs.map((part) => {
                if (part.startsWith('## ')) return '<h2>' + escapeHtml(part.slice(3)) + '</h2>';
                const safe = escapeHtml(part).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
                return '<p>' + safe + '</p>';
            });
            const bodyImages = uploadedMedia.slice(1).map((media) =>
                '<figure class="vk-inline-image"><img src="' + media.URL + '" alt="' + escapeHtml(story.title) + '"></figure>'
            );
            // Distribute additional photos after the opening paragraph, rather than stacking them at the top.
            if (bodyImages.length) htmlParts.splice(1, 0, ...bodyImages);
            const htmlContent = htmlParts.join('\n');
            const post = await createPost(wpToken, {
                title: story.title,
                content: htmlContent,
                excerpt: story.description ? stripHtml(story.description).slice(0, 300) : '',
                slug,
                status: 'publish',
                categories: [categoryId],
                date: parsePbDate(story.created_at_src) || parsePbDate(story.created_at) || new Date(),
                featured_image: uploadedMedia[0].ID,
                featured_image_url: uploadedMedia[0].URL,
            });

            totalImported++;
            importedStories.push({ title: story.title, slug: post.slug || slug, url: post.URL || post.url || '' });
            console.log(`  ✔ [${story.news_type}] Published: ${story.title.substring(0, 60)} (WP #${post.ID}, images ${uploadedMedia.length})`);
          } catch (e) {
            console.warn(`  ⚠️ Skipping story (${(story.title || '').substring(0, 50)}): ${e.message}`);
          }
        }
        totalSkipped += dups;
        if (importable > 0 && dups === importable) console.log(`  All importable stories already in DB for [${label}]`);
    }

    console.log(`\n✅ Done: ${totalImported} published to WordPress, ${totalSkipped} already existed, ${totalImageFailures} image failures.`);
    await sendReport({ imported: totalImported, skipped: totalSkipped, stories: importedStories, error: null });
}

main().catch(async err => {
    console.error('❌', err.message);
    await sendReport({ imported: 0, skipped: 0, stories: [], error: err }).catch(() => {});
    process.exit(1);
});
