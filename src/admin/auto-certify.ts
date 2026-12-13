import { BASE_CSS, FONT_LINK } from './theme.js';
import { SHELL_CSS, SHELL_JS, renderSidebar } from './shell.js';

// =============================================================================
// AUTO CERTIFY page, served at GET /auto-certify to a signed-in session.
//
// The console view of src/autocertify/service.ts: whether the job is running,
// what the last run found and certified, the settings it runs with, and every
// recent certify call with the portal's answer. Run now / Pause act on the
// running service. Preview reads what is ready without certifying anything.
//
// Above it, the two IM channels: the ORDER channel the connector dials to send
// IM its work, and the RESULT channel it listens on for IM to hand the same
// tubes back with their values. Both come from the analyzer status.
//
// What the page does NOT show is where the certify job connects — the portal
// URL and the HIS database. Neither is rendered, and the API behind the page
// does not send them to the browser (src/admin/server.ts).
// =============================================================================

export interface AutoCertifyPageOptions {
  username: string;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

const PAGE_CSS = `
body { display:flex; flex-direction:column; min-height:100vh; }

.topbar { position:sticky; top:0; z-index:10; background:#fff; border-bottom:1px solid var(--line); box-shadow:0 1px 3px rgba(54,50,50,.04); }
.topbar-inner { width:100%; padding:12px 28px; display:flex; align-items:center; gap:18px; }
.brand { display:flex; align-items:center; gap:14px; min-width:0; }
.brand .divider { width:1px; height:34px; background:var(--line); }
.brand h1 { font-size:17px; letter-spacing:-.2px; }
.brand .sub { font-size:12px; color:var(--mut); font-weight:600; letter-spacing:.3px; text-transform:uppercase; }
.spacer { flex:1; }
.topbar .tools { display:flex; align-items:center; gap:10px; }
.clock { font-size:13px; color:var(--mut); font-variant-numeric:tabular-nums; }
.who { display:flex; align-items:center; gap:8px; padding:5px 12px 5px 6px; background:var(--teal-soft); border-radius:999px; font-size:13px; font-weight:700; color:var(--teal-700); }
.who .avatar { width:26px; height:26px; border-radius:50%; display:grid; place-items:center; background:var(--teal); color:#fff; font-size:12px; font-weight:800; }

main { flex:1; width:100%; padding:26px 28px 40px; }

.stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:16px; margin:0 0 22px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:var(--radius); padding:16px 18px; box-shadow:var(--shadow); position:relative; overflow:hidden; }
.stat::before { content:""; position:absolute; left:0; top:0; bottom:0; width:4px; background:var(--teal); }
.stat.accent-plum::before { background:var(--plum); }
.stat.accent-warn::before { background:var(--warn); }
.stat.accent-bad::before  { background:var(--bad); }
.stat.accent-mut::before  { background:#cfcaca; }
.stat .k { font-size:11.5px; font-weight:800; letter-spacing:.6px; text-transform:uppercase; color:var(--mut); }
.stat .v { font-size:26px; font-weight:800; color:var(--ink); line-height:1.15; margin-top:6px; font-variant-numeric:tabular-nums; }
.stat .n { font-size:12.5px; color:var(--mut); margin-top:2px; }

.cols { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:18px; margin:0 0 22px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:var(--radius); box-shadow:var(--shadow); overflow:hidden; }
.card-head { display:flex; align-items:center; gap:10px; padding:14px 18px; border-bottom:1px solid var(--line); }
.card-head h2 { font-size:15px; }
.card-head .note { font-size:12.5px; color:var(--mut); }
.card-body { padding:12px 18px 16px; }
.kv { display:flex; justify-content:space-between; gap:14px; padding:7px 0; font-size:13.5px; border-top:1px dashed var(--line); }
.kv:first-child { border-top:0; }
.kv .k { color:var(--mut); flex-shrink:0; }
.kv .v { color:var(--ink); font-weight:600; text-align:right; word-break:break-all; }
.mono { font-family:"Cascadia Mono",Consolas,"SF Mono",Menlo,monospace; font-size:12.5px; }
.chip { display:inline-block; padding:1px 7px; margin:1px 0 1px 4px; border-radius:5px; background:var(--plum-soft); color:var(--plum-600); font:700 11.5px/1.5 "Cascadia Mono",Consolas,monospace; }

.section-head { display:flex; align-items:baseline; gap:10px; margin:0 0 12px; }
.section-head h2 { font-size:16px; }
.section-head .note { font-size:12.5px; color:var(--mut); }
.card-head .dir { font-weight:800; font-size:10.5px; letter-spacing:.5px; padding:2px 7px; border-radius:5px; text-transform:uppercase; }
.card-head .dir.out { background:var(--teal-soft); color:var(--teal-700); }
.card-head .dir.in { background:var(--plum-soft); color:var(--plum-600); }
.card-head .pill { margin-left:auto; }
.chan-note { padding:10px 18px 14px; font-size:12.5px; color:var(--mut); border-top:1px solid var(--line); background:#fbfbfc; }
.chan-err { color:var(--bad); font-weight:600; text-align:right; word-break:break-word; }

.actions { display:flex; flex-wrap:wrap; gap:10px; padding:14px 18px; border-top:1px solid var(--line); background:#fbfbfc; }
.btn-warn { color:var(--warn); }

.filters { display:flex; gap:6px; background:#f2f0f1; padding:4px; border-radius:10px; margin-left:auto; }
.filters button { border:0; background:transparent; color:var(--mut); cursor:pointer; font:700 12.5px/1 var(--font); padding:7px 12px; border-radius:7px; }
.filters button.active { background:#fff; color:var(--teal-700); box-shadow:0 1px 2px rgba(54,50,50,.12); }

.table-wrap { overflow:auto; max-height:560px; }
table.t { width:100%; border-collapse:collapse; font-size:13px; }
table.t th { position:sticky; top:0; background:#fbfbfc; text-align:left; font-size:11.5px; font-weight:800; letter-spacing:.5px; text-transform:uppercase; color:var(--mut); padding:9px 12px; border-bottom:1px solid var(--line); white-space:nowrap; }
table.t td { padding:9px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
table.t tr:last-child td { border-bottom:0; }
table.t td.resp { max-width:360px; color:var(--mut); font-size:12px; word-break:break-word; }
.kind { font-weight:800; font-size:10.5px; letter-spacing:.5px; padding:2px 7px; border-radius:5px; text-transform:uppercase; }
.kind.result { background:var(--teal-soft); color:var(--teal-700); }
.kind.parameter { background:var(--plum-soft); color:var(--plum-600); }
.empty { padding:28px 16px; text-align:center; color:var(--mut); font-size:13px; }

/* ---- recent messages under each IM channel card ---- */
.msgs-head { display:flex; align-items:center; gap:10px; padding:10px 18px; border-top:1px solid var(--line); background:#fbfbfc; }
.msgs-head h3 { font-size:13px; }
.msgs-head .note { font-size:12px; color:var(--mut); }
.msgs-head a { margin-left:auto; font-size:12.5px; font-weight:800; color:var(--teal-700); text-decoration:none; white-space:nowrap; }
.msgs-head a:hover { text-decoration:underline; }
.msgs { list-style:none; margin:0; padding:0; max-height:420px; overflow:auto; border-top:1px solid var(--line); }
.msgs li { border-bottom:1px solid var(--line); }
.msgs li:last-child { border-bottom:0; }
.msgs details > summary { list-style:none; cursor:pointer; display:grid; grid-template-columns:auto auto auto minmax(0,1fr); gap:4px 10px; align-items:baseline; padding:8px 18px; font-size:12.5px; }
.msgs details > summary::-webkit-details-marker { display:none; }
.msgs details[open] > summary { background:#f7f6f7; }
.msgs .t { color:var(--mut); font-variant-numeric:tabular-nums; white-space:nowrap; }
.msgs .ty { font:700 11.5px/1.4 "Cascadia Mono",Consolas,monospace; color:var(--plum-600); white-space:nowrap; }
.msgs .bc { font:700 12px/1.4 "Cascadia Mono",Consolas,monospace; color:var(--ink); cursor:pointer; white-space:nowrap; }
.msgs .bc:hover { color:var(--teal-700); text-decoration:underline; }
.msgs .d { color:var(--ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.msgs .d.bad { color:var(--bad); font-weight:700; }
.msgs pre { margin:0; padding:8px 18px 12px; font:11.5px/1.5 "Cascadia Mono",Consolas,monospace; white-space:pre-wrap; word-break:break-all; background:#f7f6f7; }
.io { font-weight:800; font-size:10px; letter-spacing:.4px; padding:1px 6px; border-radius:5px; }
.io.IN { background:var(--teal-soft); color:var(--teal-700); }
.io.OUT { background:var(--plum-soft); color:var(--plum-600); }

/* ---- track a tube ---- */
.trail-form { display:flex; flex-wrap:wrap; gap:8px; margin:0 0 12px; }
.trail-form input { flex:1 1 260px; padding:9px 12px; border:1px solid var(--line); border-radius:8px; font:700 14px/1.2 "Cascadia Mono",Consolas,monospace; }
.chip.ok { background:var(--ok-soft); color:var(--ok); }
.chip.warn { background:var(--warn-soft); color:var(--warn); }
.verdict { margin:0 0 12px; }
.kv .v .chip:first-child { margin-left:0; }

footer.pagefoot { padding:16px 24px 28px; text-align:center; font-size:12.5px; color:var(--mut); }

@media (max-width:900px) { .cols { grid-template-columns:1fr; } }
@media (max-width:720px) {
  .topbar-inner { flex-wrap:wrap; gap:12px; padding:12px 16px; }
  .clock { display:none; }
  main { padding:20px 16px 32px; }
}
`;

export function renderAutoCertify(o: AutoCertifyPageOptions): string {
  const initial = esc((o.username[0] ?? 'A').toUpperCase());

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>Auto Certify &middot; Lab Connector</title>
${FONT_LINK}
<style>${BASE_CSS}${SHELL_CSS}${PAGE_CSS}</style>
</head>
<body>
${renderSidebar('auto-certify', { autoCertify: true })}
<div class="brandbar"></div>

<header class="topbar">
  <div class="topbar-inner">
    <div class="brand">
      <img class="logo" src="/assets/zydus-logo.svg" alt="Zydus Hospitals" />
      <span class="divider"></span>
      <div>
        <div class="sub">HMIS Interface</div>
        <h1>Auto Certify</h1>
      </div>
    </div>
    <div class="spacer"></div>
    <div class="tools">
      <span class="clock" id="clock"></span>
      <span class="who"><span class="avatar">${initial}</span>${esc(o.username)}</span>
    </div>
  </div>
</header>

<main>
  <div id="alert"></div>

  <!-- Shown only when config.json has a two-channel machine (IM). -->
  <div id="imArea" style="display:none">
  <div class="section-head"><h2>IM channels</h2><span class="note">orders out to IM &middot; results back in</span></div>
  <section class="cols" id="channels"></section>

  <section class="card" style="margin:0 0 22px">
    <div class="card-head"><h2>Track a tube</h2><span class="note">every order, acknowledgement, status and result for one barcode &middot; last 7 days</span></div>
    <div class="card-body">
      <form class="trail-form" id="trailForm" autocomplete="off">
        <input id="trailInput" placeholder="Barcode, e.g. LB2612130011" spellcheck="false" />
        <button class="btn btn-primary btn-sm" type="submit">Track</button>
      </form>
      <div id="trailOut"><div class="mut" style="font-size:12.5px">Type a barcode, or click one in the message lists above.</div></div>
    </div>
  </section>
  </div>

  <!-- Hidden when the certify job is switched off and the page is only open
       for the IM channels: an operator must not be invited to turn on a job
       that certifies patient results unreviewed. -->
  <div id="certifyArea">
  <div class="section-head"><h2>Auto Certify</h2><span class="note">results certified in HIS once the analyzer has finished them</span></div>
  <section class="stats" id="stats"></section>

  <section class="cols">
    <div class="card">
      <div class="card-head"><h2>Last run</h2><span class="note" id="lastRunNote"></span></div>
      <div class="card-body" id="lastRun"></div>
      <div class="actions">
        <button class="btn btn-primary btn-sm" type="button" id="btnRun" title="Certify everything that is ready now">Run now</button>
        <button class="btn btn-ghost btn-sm btn-warn" type="button" id="btnPause"></button>
        <button class="btn btn-ghost btn-sm" type="button" id="btnPreview" title="List what is ready, without certifying anything">Preview</button>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Settings</h2><span class="note">config.json &rarr; autoCertify</span></div>
      <div class="card-body" id="settings"></div>
    </div>
  </section>

  <section class="card" id="previewCard" style="display:none;margin:0 0 22px">
    <div class="card-head">
      <h2>Ready to certify</h2><span class="note" id="previewNote"></span>
      <span class="spacer"></span>
      <button class="btn btn-ghost btn-sm" type="button" id="btnPreviewClose">Close</button>
    </div>
    <div class="table-wrap" id="preview"></div>
  </section>

  <section class="card">
    <div class="card-head">
      <h2>Certify log</h2><span class="note" id="historyNote"></span>
      <div class="filters" id="filters">
        <button type="button" data-f="all" class="active">All</button>
        <button type="button" data-f="ok">Certified</button>
        <button type="button" data-f="failed">Failed</button>
      </div>
    </div>
    <div class="table-wrap" id="history"></div>
  </section>
  </div>
</main>

<footer class="pagefoot">Zydus Hospitals &middot; HMIS Lab Connector &middot; Auto Certify</footer>

<script>
// msgs: per IM machine, its latest messages on each link (/messages).
// openMsg: which of those rows the operator has expanded, kept across the 5s
// refresh, which rebuilds the cards.
const state = { filter: 'all', data: null, msgs: {}, openMsg: {}, imId: null };

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function time(iso) { return iso ? new Date(iso).toLocaleTimeString() : '\\u2014'; }
function stamp(iso) { return iso ? new Date(iso).toLocaleString() : '\\u2014'; }
// The date is added when it is not today: the lists reach back 7 days.
function when(iso) {
  if (!iso) return '\\u2014';
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString()
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString();
}

// Any 401 means the session lapsed while the page sat open — bounce to sign-in.
async function j(url, opts) {
  const r = await fetch(url, opts);
  if (r.status === 401) { location.href = '/login'; throw new Error('signed out'); }
  const body = await r.json();
  if (!r.ok && !body.error) body.error = 'HTTP ' + r.status;
  return body;
}

function kv(k, v) { return '<div class="kv"><span class="k">' + k + '</span><span class="v">' + v + '</span></div>'; }
function chips(list) { return (list || []).length ? list.map(x => '<span class="chip">' + esc(x) + '</span>').join('') : '<span class="mut">none</span>'; }

function renderStats(s) {
  let st, stN, stA;
  if (!s.enabled) { st = 'Disabled'; stN = 'autoCertify.enabled is false'; stA = 'accent-mut'; }
  else if (s.running) { st = 'Running'; stN = 'Certifying now'; stA = ''; }
  else if (s.paused) { st = 'Paused'; stN = 'Resume to certify again'; stA = 'accent-warn'; }
  else { st = 'Active'; stN = 'Every ' + s.intervalSeconds + ' s'; stA = ''; }
  const lr = s.lastRun;
  const tiles = [
    { k: 'Status', v: st, n: stN, a: stA },
    { k: 'Next run', v: s.nextRunAt ? time(s.nextRunAt) : '\\u2014', n: s.nextRunAt ? 'Scheduled' : (s.enabled ? (s.paused ? 'Paused' : 'After this run') : 'Not scheduled'), a: 'accent-plum' },
    { k: 'Ready last run', v: lr ? lr.found : '\\u2014', n: lr ? 'at ' + time(lr.startedAt) : 'No run yet', a: '' },
    { k: 'Certified', v: s.totals.certified, n: 'since ' + stamp(s.totals.since), a: '' },
    { k: 'Failed calls', v: s.totals.failed, n: s.totals.failed ? 'Retried on the next run' : 'None', a: s.totals.failed ? 'accent-bad' : '' },
  ];
  document.getElementById('stats').innerHTML = tiles.map(t =>
    '<div class="stat ' + t.a + '"><div class="k">' + t.k + '</div><div class="v">' + esc(t.v) + '</div><div class="n">' + esc(t.n) + '</div></div>').join('');
}

function renderLastRun(s) {
  const lr = s.lastRun;
  document.getElementById('lastRunNote').textContent = lr ? (lr.manual ? 'started from the console' : 'scheduled') : '';
  document.getElementById('lastRun').innerHTML = lr
    ? kv('Started', esc(stamp(lr.startedAt))) +
      kv('Finished', lr.finishedAt ? esc(time(lr.finishedAt)) + ' <span class="mut">(' + ((new Date(lr.finishedAt) - new Date(lr.startedAt)) / 1000).toFixed(1) + ' s)</span>' : '<span class="pill ok">running</span>') +
      kv('Results ready', esc(lr.found)) +
      kv('Certified', '<span style="color:var(--ok)">' + esc(lr.certified) + '</span>') +
      kv('Failed', lr.failed ? '<span style="color:var(--bad)">' + esc(lr.failed) + '</span>' : '0') +
      kv('Waiting on the analyzer', '<span title="Parameters still in a parameter result status. Checked again on the next run.">' + esc(lr.waiting) + '</span>') +
      (lr.skipped ? kv('Already confirmed, not called again', '<span title="The portal confirmed these within the skip window, but the database still lists them as ready.">' + esc(lr.skipped) + '</span>') : '') +
      (lr.error ? kv('Error', '<span style="color:var(--bad)">' + esc(lr.error) + '</span>') : '')
    : '<div class="empty">' + (s.enabled ? 'The first run starts a few seconds after the connector starts.' : 'Auto Certify is disabled.') + '</div>';

  const run = document.getElementById('btnRun');
  const pause = document.getElementById('btnPause');
  const prev = document.getElementById('btnPreview');
  run.disabled = !s.enabled || s.running;
  prev.disabled = !s.enabled;
  pause.disabled = !s.enabled;
  pause.textContent = s.paused ? 'Resume' : 'Pause';
  pause.title = s.paused ? 'Start the scheduled runs again' : 'Stop the scheduled runs until you resume (a restart resumes too)';
}

function renderSettings(s) {
  const c = s.config;
  // Where the job connects — the portal URL and the HIS database — is not
  // shown here and is not sent to the browser; it lives in config.json.
  document.getElementById('settings').innerHTML =
    kv('Interval', esc(s.intervalSeconds) + ' s') +
    kv('Site id', esc(c.siteId || 'not set')) +
    kv('Equipment ids', chips(c.equipmentIds)) +
    kv('Result status', chips(c.resultStatus)) +
    kv('Parameter result status', chips(c.parameterResultStatus)) +
    kv('Accepted within', 'today + ' + esc(c.lookbackDays) + ' previous day' + (c.lookbackDays === 1 ? '' : 's')) +
    kv('Department must have HOD', c.requireHod ? 'yes' : 'no') +
    kv('Results certified at once', esc(c.concurrency ?? 1)) +
    kv('Confirmed rows not re-called for', c.skipRecertifyHours ? esc(c.skipRecertifyHours) + ' h' : 'off (called every run)') +
    kv('Log file', '<span class="mono">' + esc(c.logFile || 'off') + '</span>');
}

// ---- IM channels ------------------------------------------------------------
// Two links to the same middleware. ORDERS: the connector dials IM and sends it
// every order HMIS raises. RESULTS: the connector listens and IM dials in with
// the same tubes and their values.
function linkPill(ch) {
  if (!ch) return '<span class="pill mut">not configured</span>';
  if (ch.link === 'connected') return '<span class="pill ok">connected</span>';
  if (ch.link === 'listening') return '<span class="pill warn">listening &middot; IM not connected</span>';
  return '<span class="pill bad">offline</span>';
}
function ago(iso) {
  if (!iso) return '\\u2014';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  const rel = s < 60 ? s + ' s ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago';
  return esc(time(iso)) + ' <span class="mut">(' + rel + ')</span>';
}
function orderCard(m) {
  const o = m && m.orders;
  let body, note;
  if (!o) {
    body = '<div class="empty">No order channel is configured.</div>';
    note = 'Add the <code>im</code> block to config.json (<code>"profile": "im"</code>) and restart the connector.';
  } else {
    body =
      kv('Sends to', '<span class="mono">' + esc(o.endpoint) + '</span>') +
      kv('Machine', '<span class="mono">' + esc(m.id) + '</span> <span class="chip">' + esc(m.equipmentCode) + '</span>') +
      kv('Message', '<span class="mono">' + esc(o.messageType) + '</span> <span class="mut">HL7 over MLLP</span>') +
      kv('Sending', o.sending ? (o.pausedUntil ? '<span class="pill warn">paused until ' + esc(time(o.pausedUntil)) + '</span>' : 'on') : '<span class="pill warn">off &mdash; orders are collected, not sent</span>') +
      kv('Orders accepted by IM', '<span style="color:var(--ok)">' + esc(o.sent) + '</span>') +
      kv('Waiting to be sent', o.waiting ? '<span style="color:var(--warn)">' + esc(o.waiting) + '</span>' : '0') +
      kv('Refused by IM', o.refused ? '<span style="color:var(--bad)">' + esc(o.refused) + '</span>' : '0') +
      kv('No answer / link lost', o.failed ? '<span style="color:var(--bad)">' + esc(o.failed) + '</span>' : '0') +
      kv('Last order sent', o.lastSentAt ? ago(o.lastSentAt) + ' <span class="mono">' + esc(o.lastSentBarcode) + '</span>' : '<span class="mut">none since start</span>') +
      (o.linkError ? kv('Link error', '<span class="chan-err">' + esc(o.linkError) + '</span>') : '') +
      (o.lastError ? kv('Last problem', '<span class="chan-err">' + esc(o.lastError) + '</span> <span class="mut">' + esc(time(o.lastErrorAt)) + '</span>') : '') +
      (m.results ? '' : hmisRows(m)); // no result card to carry it
    note = 'The connector dials IM. An order counts as sent only when IM answers <code>MSA|AA</code>.';
  }
  return '<div class="card"><div class="card-head"><span class="dir out">out</span><h2>Order channel</h2><span class="note">orders sent to IM</span>' + linkPill(o) + '</div>' +
    '<div class="card-body">' + body + '</div><div class="chan-note">' + note + '</div>' + (o ? msgList(m, 'orders') : '') + '</div>';
}
// Where IM's results are filed: HINAI, GenX, or both side by side. The API
// sends lane names only ("hinai" / "genx"); they are spelled here.
function laneName(l) { return l === 'genx' ? 'GenX' : l === 'hinai' ? 'HINAI' : l === 'tatva' ? 'Tatva' : String(l || ''); }
function hmisRows(m) {
  const h = m && m.hmis;
  if (!h) return '';
  const lanes = h.lanes || [];
  let out = kv('HMIS', esc(lanes.map(l => laneName(l.lane)).join(' + ') + (h.mode === 'both' ? ' (both)' : '')));
  for (const l of lanes) {
    out += kv('Values filed to ' + esc(laneName(l.lane)),
      '<span style="color:var(--ok)">' + esc(l.filed) + '</span>' +
      (l.waiting ? ' <span class="mut">&middot; ' + esc(l.waiting) + ' waiting</span>' : '') +
      (l.skipped ? ' <span class="mut">&middot; ' + esc(l.skipped) + ' skipped by operator</span>' : ''));
    if (!l.ok) out += kv(esc(laneName(l.lane)) + ' order poll', '<span class="chan-err">' + esc(l.lastError) + '</span>');
  }
  if (h.mode === 'both') {
    out += kv('Held &mdash; patient differs between HMIS',h.held ? '<span style="color:var(--warn)">' + esc(h.held) + '</span>' : '0');
  }
  const c = h.certify;
  if (c && c.enabled) {
    out += kv('GenX lines auto-certified', '<span style="color:var(--ok)">' + esc(c.certified) + '</span>' + (c.lastCertifiedAt ? ' <span class="mut">last ' + ago(c.lastCertifiedAt) + '</span>' : ''));
    out += kv('GenX certify failed', c.failed ? '<span style="color:var(--bad)">' + esc(c.failed) + '</span>' : '0');
    if (c.lastError) out += kv('Last certify problem', '<span class="chan-err">' + esc(c.lastError) + '</span> <span class="mut">' + esc(time(c.lastErrorAt)) + '</span>');
  }
  return out;
}
function resultCard(m) {
  const r = m && m.results;
  let body, note;
  if (!r) {
    body = '<div class="empty">No result channel is configured.</div>';
    note = m ? 'Add <code>resultTransport</code> to the <code>' + esc(m.id) + '</code> block in config.json and restart the connector.'
             : 'It comes with the <code>im</code> block: the connector listens and IM dials in with the results.';
  } else {
    body =
      kv('Listens on', '<span class="mono">' + esc(r.endpoint) + '</span>') +
      kv('Machine', '<span class="mono">' + esc(m.id) + '</span> <span class="chip">' + esc(m.equipmentCode) + '</span>') +
      kv('Message', '<span class="mono">ORU^R01</span> <span class="mut">HL7 over MLLP</span>') +
      kv('Result messages received', esc(r.messages)) +
      kv('Values inside them', esc(r.values)) +
      kv('Last result received', r.lastReceivedAt ? ago(r.lastReceivedAt) + ' <span class="mono">' + esc(r.lastReceivedBarcode) + '</span>' : '<span class="mut">none since start</span>') +
      (r.linkError ? kv('Link error', '<span class="chan-err">' + esc(r.linkError) + '</span>') : '') +
      hmisRows(m);
    note = 'IM dials the connector. Each result is joined to the order that went out and filed in HMIS.';
  }
  return '<div class="card"><div class="card-head"><span class="dir in">in</span><h2>Result channel</h2><span class="note">orders received back with results</span>' + linkPill(r) + '</div>' +
    '<div class="card-body">' + body + '</div><div class="chan-note">' + note + '</div>' + (r ? msgList(m, 'results') : '') + '</div>';
}
// The latest messages on one link, newest first: one line each (time,
// direction, message type, tube, what it said), the raw HL7 on a click. A
// barcode click tracks that tube below. "View all" opens the machine page on
// this link's frames of the last 7 days.
function msgList(m, channel) {
  if (!m) return '';
  const data = state.msgs[m.id];
  const rows = data ? (data[channel] || []) : null;
  const label = channel === 'orders' ? 'Recent order messages' : 'Recent result messages';
  const href = '/machine/' + encodeURIComponent(m.id) + '?tab=wire&channel=' + channel;
  const head = '<div class="msgs-head"><h3>' + label + '</h3><span class="note">' +
    (rows ? 'latest ' + rows.length : 'loading\\u2026') + '</span><a href="' + href + '">View all &mdash; last 7 days &#8599;</a></div>';
  if (!rows) return head;
  if (!rows.length) return head + '<div class="empty">No messages on this link in the last 7 days.</div>';
  return head + '<ul class="msgs">' + rows.map(r => {
    const key = channel + '|' + r.at + '|' + r.direction + '|' + r.controlId;
    const bad = r.ack && r.ack !== 'AA' && r.ack !== 'CA';
    return '<li><details data-key="' + esc(key) + '"' + (state.openMsg[key] ? ' open' : '') + '><summary>' +
      '<span class="t" title="' + esc(stamp(r.at)) + '">' + esc(when(r.at)) + '</span>' +
      '<span class="io ' + esc(r.direction) + '">' + esc(r.direction) + '</span>' +
      '<span class="ty">' + esc(r.type) + '</span>' +
      '<span class="d' + (bad ? ' bad' : '') + '" title="' + esc(r.detail) + '">' +
      (r.barcode ? '<span class="bc" data-track="' + esc(r.barcode) + '" title="Track this tube">' + esc(r.barcode) + '</span> ' : '') +
      esc(r.detail) + '</span></summary><pre>' + esc(r.text) + '</pre></details></li>';
  }).join('') + '</ul>';
}
function renderChannels(list) {
  // One pair of cards per two-channel machine; a pair of empty ones when the
  // block is not in config.json yet, so the page says what is missing.
  const machines = (list || []).length ? list : [null];
  const el = document.getElementById('channels');
  // The 5s refresh rebuilds the cards: keep each message list's scroll place.
  const lists = () => (el.querySelectorAll ? Array.from(el.querySelectorAll('.msgs')) : []);
  const scrolls = lists().map(x => x.scrollTop);
  el.innerHTML = machines.map(m => orderCard(m) + resultCard(m)).join('');
  lists().forEach((x, i) => { if (scrolls[i]) x.scrollTop = scrolls[i]; });
}
document.addEventListener('toggle', function (e) {
  const d = e.target;
  if (d && d.tagName === 'DETAILS' && d.dataset && d.dataset.key && d.closest('#channels')) state.openMsg[d.dataset.key] = d.open;
}, true);
document.addEventListener('click', function (e) {
  const b = e.target && e.target.closest ? e.target.closest('[data-track]') : null;
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  track(b.dataset.track);
  document.getElementById('trailForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
}, true);

// ---- track a tube -----------------------------------------------------------
// Everything for one barcode: each order sent and IM's answer to it, every
// status the analyzer reported, every result, and what of it reached HMIS.
// The verdict line says in plain words where the tube stopped.
const KIND = { 'order': 'Order sent', 'order-ack': 'IM answered', 'status': 'Analyzer status', 'result': 'Results', 'result-ack': 'Connector acknowledged', 'other': '' };
async function track(barcode) {
  barcode = String(barcode || '').trim();
  const out = document.getElementById('trailOut');
  if (!barcode) return;
  if (!state.imId) { out.innerHTML = '<div class="msg error">No IM machine is running.</div>'; return; }
  document.getElementById('trailInput').value = barcode;
  out.innerHTML = '<div class="empty">Reading the wire log\\u2026</div>';
  const r = await j('/api/analyzers/' + encodeURIComponent(state.imId) + '/trail/' + encodeURIComponent(barcode)).catch(err => ({ error: String(err.message || err) }));
  if (r.error) { out.innerHTML = '<div class="msg error">' + esc(r.error) + '</div>'; return; }
  const accepted = r.lastAck === 'AA' || r.lastAck === 'CA';
  const cls = (r.orderSends && accepted && r.resulted.length && !r.missing.length) ? 'ok'
    : (!r.events.length || (r.lastAck && !accepted)) ? 'error' : 'info';
  const okChips = (list) => (list || []).length ? list.map(c => '<span class="chip ok">' + esc(c) + '</span>').join('') : '<span class="mut">none</span>';
  const warnChips = (list) => (list || []).length ? list.map(c => '<span class="chip warn">' + esc(c) + '</span>').join('') : '<span class="mut">none</span>';
  let hmis;
  if (!r.order) hmis = kv('HMIS order', '<span class="mut">not in the order store</span>');
  else hmis = kv('HMIS order rows', r.order.rows.map(x => '<span class="chip ' + (x.downloaded ? 'ok' : 'warn') + '" title="' + (x.downloaded ? 'sent to IM' : 'not sent to IM') + '">' + esc(x.identifier) + '</span>').join(''));
  let filed;
  if (!r.result) filed = kv('Filed to HMIS', '<span class="mut">no results held for this tube</span>');
  else filed = kv('Filed to HMIS', esc(r.result.filed + ' of ' + r.result.total) + (r.result.waiting ? ' <span class="mut">&middot; waiting: ' + esc((r.result.waitingCodes || []).join(', ')) + '</span>' : ''));
  let html = '<div class="msg ' + cls + ' verdict"><strong>' + esc(r.barcode) + ':</strong> ' + esc(r.verdict) + '</div>' +
    '<div class="cols" style="margin:0 0 12px"><div>' +
      kv('Order messages sent', esc(r.orderSends)) +
      kv('Last answer from IM', r.lastAck ? '<span class="mono">MSA ' + esc(r.lastAck) + '</span>' : '<span class="mut">none</span>') +
      kv('Last analyzer status', r.lastStatus ? esc(r.lastStatus) : '<span class="mut">none reported</span>') +
      kv('Tests ordered', chips(r.ordered)) +
    '</div><div>' +
      kv('Results received', okChips(r.resulted)) +
      kv('Ordered, no result yet', warnChips(r.missing)) +
      hmis + filed +
    '</div></div>';
  html += r.events.length
    ? '<div class="table-wrap"><table class="t"><thead><tr><th>Time</th><th>Link</th><th>Dir</th><th>Message</th><th>Step</th><th>What</th></tr></thead><tbody>' +
      r.events.map(x => '<tr>' +
        '<td class="mono" title="' + esc(stamp(x.at)) + '">' + esc(when(x.at)) + '</td>' +
        '<td>' + (x.channel === 'orders' ? 'order' : 'result') + '</td>' +
        '<td><span class="io ' + esc(x.direction) + '">' + esc(x.direction) + '</span></td>' +
        '<td class="mono">' + esc(x.type) + '</td>' +
        '<td>' + esc(KIND[x.kind] || '') + '</td>' +
        '<td><details><summary>' + esc(x.detail) + '</summary><pre class="mono" style="white-space:pre-wrap;word-break:break-all;margin:6px 0 0">' + esc(x.text) + '</pre></details></td>' +
        '</tr>').join('') + '</tbody></table></div>'
    : '';
  out.innerHTML = html;
}
document.getElementById('trailForm').onsubmit = function (e) {
  e.preventDefault();
  track(document.getElementById('trailInput').value);
};

function renderHistory(list) {
  const shown = list.filter(a => state.filter === 'all' || (state.filter === 'ok' ? a.ok : !a.ok));
  document.getElementById('historyNote').textContent = list.length ? shown.length + ' of ' + list.length + ' recent call' + (list.length === 1 ? '' : 's') : '';
  document.getElementById('history').innerHTML = shown.length
    ? '<table class="t"><thead><tr><th>Time</th><th>Type</th><th>Sample</th><th>Lab result</th><th>Parameter</th><th>Lab order</th><th>Outcome</th><th>HTTP</th><th>Response</th></tr></thead><tbody>' +
      shown.map(a => '<tr>' +
        '<td class="mono" title="' + esc(stamp(a.at)) + '">' + esc(time(a.at)) + (a.manual ? ' <span class="mut">&middot; manual</span>' : '') + '</td>' +
        '<td><span class="kind ' + a.kind + '">' + a.kind + '</span></td>' +
        '<td class="mono">' + esc(a.sampleId) + '</td>' +
        '<td class="mono">' + esc(a.labResultId) + '</td>' +
        '<td class="mono">' + esc(a.labResultParameterId || '\\u2014') + '</td>' +
        '<td class="mono">' + esc(a.labOrderId) + '</td>' +
        '<td>' + (a.ok ? '<span class="pill ok">certified</span>' : '<span class="pill bad">failed</span>') + '</td>' +
        '<td class="mono">' + esc(a.httpStatus == null ? '\\u2014' : a.httpStatus) + '</td>' +
        '<td class="resp" title="' + esc(a.response) + '">' + esc(a.response.length > 140 ? a.response.slice(0, 140) + '\\u2026' : a.response) + '</td>' +
        '</tr>').join('') + '</tbody></table>'
    : '<div class="empty">' + (list.length ? 'Nothing matches this filter.' : 'No certify calls yet in this session. Every call is also written to the log file.') + '</div>';
}

async function refresh() {
  try {
    const data = await j('/api/auto-certify');
    state.data = data;
    const hasIm = (data.channels || []).length > 0;
    // The page serves two things. Each half shows only when it is configured:
    // the IM cards when there is an IM machine, the certify job when it is on
    // — or when there is no IM either, so the page is never empty.
    const showCertify = data.status.enabled || !hasIm;
    document.getElementById('imArea').style.display = hasIm ? '' : 'none';
    document.getElementById('certifyArea').style.display = showCertify ? '' : 'none';
    if (hasIm) {
      state.imId = data.channels[0].id;
      await Promise.all(data.channels.map(async c => {
        try {
          const m = await j('/api/analyzers/' + encodeURIComponent(c.id) + '/messages?limit=20');
          if (!m.error) state.msgs[c.id] = m;
        } catch (e) { /* the cards still render; the list says loading */ }
      }));
      renderChannels(data.channels);
    }
    renderStats(data.status);
    renderLastRun(data.status);
    renderSettings(data.status);
    renderHistory(data.history || []);
    const alert = document.getElementById('alert');
    if (!showCertify) {
      alert.innerHTML = '';
    } else if (!data.status.enabled) {
      alert.innerHTML = '<div class="msg info"><strong>Auto Certify is disabled.</strong> Fill in the <code>autoCertify</code> block in config.json, set <code>"enabled": true</code> and restart the connector.</div>';
    } else if (data.status.lastRun && data.status.lastRun.error) {
      alert.innerHTML = '<div class="msg error"><strong>The last run failed:</strong> ' + esc(data.status.lastRun.error) + '</div>';
    } else {
      alert.innerHTML = '';
    }
  } catch (err) {
    document.getElementById('alert').innerHTML = '<div class="msg error">Lost contact with the connector service. Retrying\\u2026</div>';
  }
  document.getElementById('clock').textContent = new Date().toLocaleString();
}

document.getElementById('btnRun').onclick = async (e) => {
  if (!confirm('Certify every result that is ready now?\\n\\nEach one is certified in HIS through the autocertify endpoint.')) return;
  const b = e.currentTarget;
  b.disabled = true; b.textContent = 'Running\\u2026';
  const r = await j('/api/auto-certify/run', { method: 'POST' }).catch(err => ({ error: String(err.message || err) }));
  b.textContent = 'Run now';
  if (r.error) alert('Run failed: ' + r.error);
  else alert(r.found + ' ready \\u00b7 ' + r.certified + ' certified \\u00b7 ' + r.failed + ' failed' + (r.waiting ? ' \\u00b7 ' + r.waiting + ' waiting on the analyzer' : '') + (r.error ? '\\n\\n' + r.error : ''));
  refresh();
};

document.getElementById('btnPause').onclick = async () => {
  const paused = !(state.data && state.data.status.paused);
  const r = await j('/api/auto-certify/pause', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused }) });
  if (r.error) alert(r.error);
  refresh();
};

document.getElementById('btnPreview').onclick = async (e) => {
  const b = e.currentTarget;
  const card = document.getElementById('previewCard');
  const el = document.getElementById('preview');
  card.style.display = '';
  b.disabled = true;
  el.innerHTML = '<div class="empty">Reading the HIS database\\u2026</div>';
  document.getElementById('previewNote').textContent = '';
  const r = await j('/api/auto-certify/preview', { method: 'POST' }).catch(err => ({ error: String(err.message || err) }));
  b.disabled = false;
  if (r.error) { el.innerHTML = '<div class="empty" style="color:var(--bad)">' + esc(r.error) + '</div>'; return; }
  const c = r.candidates || [];
  document.getElementById('previewNote').textContent = c.length + ' result' + (c.length === 1 ? '' : 's') + ' \\u00b7 read ' + new Date().toLocaleTimeString() + ' \\u00b7 nothing certified';
  el.innerHTML = c.length
    ? '<table class="t"><thead><tr><th>Accepted</th><th>Sample</th><th>Lab result</th><th>Lab order</th><th>Equipment</th><th>Service</th><th title="LM.autocertifylab: shown for reference, not used to decide">Auto-cert flag</th><th>Status</th><th>Value</th><th>Next run would</th></tr></thead><tbody>' +
      c.map(x => '<tr>' +
        '<td class="mono">' + esc(stamp(x.acceptedDate)) + '</td>' +
        '<td class="mono">' + esc(x.sampleId) + '</td>' +
        '<td class="mono">' + esc(x.labResultId) + '</td>' +
        '<td class="mono">' + esc(x.labOrderId) + '</td>' +
        '<td class="mono">' + esc(x.equipmentId) + '</td>' +
        '<td class="mono">' + esc(x.labServiceId) + '</td>' +
        '<td class="mono">' + esc(x.autoCertifyLab == null ? '\\u2014' : x.autoCertifyLab) + '</td>' +
        '<td class="mono">' + esc(x.resultStatus) + '</td>' +
        '<td class="mono">' + esc(x.interfacedValue || '\\u2014') + '</td>' +
        '<td>' + (x.hasParameter
          ? (x.blockingParameterIds.length
              ? '<span class="pill warn" title="Still in a parameter result status: ' + esc(x.blockingParameterIds.join(', ')) + '">wait \\u2014 ' + x.blockingParameterIds.length + ' not finished</span>'
              : '<span class="kind parameter">' + x.parameterIds.length + ' parameter' + (x.parameterIds.length === 1 ? '' : 's') + '</span> <span class="mono mut">' + esc(x.parameterIds.join(', ')) + '</span>')
          : '<span class="kind result">result</span>') + '</td>' +
        '</tr>').join('') + '</tbody></table>'
    : '<div class="empty">Nothing is ready to certify right now.</div>';
};

document.getElementById('btnPreviewClose').onclick = () => { document.getElementById('previewCard').style.display = 'none'; };

document.querySelectorAll('#filters button').forEach(b => {
  b.onclick = () => {
    state.filter = b.dataset.f;
    document.querySelectorAll('#filters button').forEach(x => x.classList.toggle('active', x === b));
    if (state.data) renderHistory(state.data.history || []);
  };
});

refresh();
setInterval(refresh, 5000);
</script>
<script>${SHELL_JS}</script>
</body>
</html>`;
}
