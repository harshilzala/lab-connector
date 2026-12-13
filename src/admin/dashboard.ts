import { BASE_CSS, FONT_LINK } from './theme.js';
import { SHELL_CSS, SHELL_JS, renderSidebar } from './shell.js';

// Operations dashboard, styled to the Zydus Hospitals brand (teal #00a5a5 /
// plum #aa55a0 on white, Nunito Sans). Self-contained apart from the webfont.
// Served at GET / to an authenticated session only.

export interface DashboardOptions {
  username: string;
  /** Raises a nudge banner while the commissioning password is still in place. */
  usingDefaultPassword: boolean;
  /** autoCertify.enabled — hides every link to the Auto Certify page. */
  autoCertify: boolean;
  /** Set for the full machine page (/machine/<id>): only this analyzer's card,
   *  and its wire log, results and orders of the last 7 days, paged. Unset is
   *  the dashboard, whose tabs show the latest 20 items. */
  machine?: string;
}

/** Items the dashboard's tabs show before "Open full view". */
export const DASHBOARD_TAB_ITEMS = 20;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

const PAGE_CSS = `
body { display:flex; flex-direction:column; min-height:100vh; }

/* ---- top bar ---- */
.topbar {
  position:sticky; top:0; z-index:10; background:#fff; border-bottom:1px solid var(--line);
  box-shadow:0 1px 3px rgba(54,50,50,.04);
}
.topbar-inner {
  width:100%; padding:12px 28px;
  display:flex; align-items:center; gap:18px;
}
.brand { display:flex; align-items:center; gap:14px; min-width:0; }
.brand .divider { width:1px; height:34px; background:var(--line); }
.brand h1 { font-size:17px; letter-spacing:-.2px; }
.brand .sub { font-size:12px; color:var(--mut); font-weight:600; letter-spacing:.3px; text-transform:uppercase; }
.spacer { flex:1; }
.topbar .tools { display:flex; align-items:center; gap:10px; }
.clock { font-size:13px; color:var(--mut); font-variant-numeric:tabular-nums; }
.who {
  display:flex; align-items:center; gap:8px; padding:5px 12px 5px 6px;
  background:var(--teal-soft); border-radius:999px; font-size:13px; font-weight:700; color:var(--teal-700);
}
.who .avatar {
  width:26px; height:26px; border-radius:50%; display:grid; place-items:center;
  background:var(--teal); color:#fff; font-size:12px; font-weight:800;
}

main { flex:1; width:100%; padding:26px 28px 40px; }

/* ---- summary tiles ---- */
.stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:16px; margin:0 0 26px; }
.stat {
  background:var(--card); border:1px solid var(--line); border-radius:var(--radius);
  padding:16px 18px; box-shadow:var(--shadow); position:relative; overflow:hidden;
}
.stat::before { content:""; position:absolute; left:0; top:0; bottom:0; width:4px; background:var(--teal); }
.stat.accent-plum::before { background:var(--plum); }
.stat.accent-warn::before { background:var(--warn); }
.stat.accent-bad::before  { background:var(--bad); }
.stat .k { font-size:11.5px; font-weight:800; letter-spacing:.6px; text-transform:uppercase; color:var(--mut); }
.stat .v { font-size:28px; font-weight:800; color:var(--ink); line-height:1.15; margin-top:6px; font-variant-numeric:tabular-nums; }
.stat .n { font-size:12.5px; color:var(--mut); margin-top:2px; }

.section-head { display:flex; align-items:baseline; gap:12px; margin:0 0 14px; }
.section-head h2 { font-size:16px; }
.section-head .mut { font-size:13px; }

/* ---- analyzer cards ---- */
/* auto-fit, not auto-fill: on a wide screen the cards stretch to fill the row
   instead of leaving empty columns beside them. */
.grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(400px,1fr)); gap:18px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:var(--radius); box-shadow:var(--shadow); overflow:hidden; }
.card-top { padding:16px 18px 14px; border-bottom:1px solid var(--line); }
.card-title { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.card-title h3 { font-size:16px; }
.card-title .id { font-size:12px; color:var(--mut); font-weight:600; }
.meta { display:flex; flex-wrap:wrap; gap:6px 10px; margin-top:10px; font-size:12.5px; color:var(--mut); }
.tag {
  display:inline-block; padding:2px 9px; border-radius:6px; background:var(--plum-soft);
  color:var(--plum-600); font-weight:700; font-size:11.5px; letter-spacing:.3px;
}
.kv { display:flex; justify-content:space-between; gap:12px; padding:7px 0; font-size:13.5px; border-top:1px dashed var(--line); }
.kv:first-of-type { border-top:0; }
.kv .k { color:var(--mut); }
.kv .v { color:var(--ink); font-weight:600; }
.kv.stack { flex-direction:column; align-items:stretch; gap:6px; }
.kv.stack .v { font-weight:500; }
.codes { display:flex; flex-wrap:wrap; gap:4px; }
.code {
  display:inline-block; padding:1px 7px; border-radius:5px; font-size:11.5px; font-weight:700;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; border:1px solid transparent;
}
.code.ok   { background:var(--ok-soft);   color:var(--ok); }
.code.warn { background:var(--warn-soft); color:var(--warn); }
.code.mut  { background:transparent; color:var(--mut); border-color:var(--line); text-decoration:line-through; }
.codes-note { font-size:12px; color:var(--mut); margin-top:2px; }
.codes:not(.expanded) .code-x { display:none; }
.codes-more {
  border:1px dashed var(--line); background:transparent; color:var(--plum-600); cursor:pointer;
  padding:1px 7px; border-radius:5px; font-size:11.5px; font-weight:700;
}
.codes-more:hover { border-color:var(--plum-600); }
.card-body { padding:14px 18px 18px; }

/* ---- maximize: one machine fills the view, the rest step aside ---- */
.card-actions { display:flex; align-items:center; gap:8px; flex-shrink:0; }
.btn-max {
  border:1px solid var(--line); background:#fff; color:var(--mut); cursor:pointer;
  font:700 12px/1 var(--font); padding:6px 10px; border-radius:7px; white-space:nowrap;
  transition:background .15s,color .15s,border-color .15s;
}
.btn-max:hover { color:var(--teal-700); border-color:var(--teal-700); background:#fbfbfc; }
.grid.has-max { grid-template-columns:1fr; }
.grid.has-max .card:not(.is-max) { display:none; }
/* The whole point of maximizing is to read the wire log, so give the panel the
   height the grid layout could not. */
.card.is-max .panel { max-height:calc(100vh - 360px); min-height:420px; }

.tabs { display:flex; gap:6px; margin:0 0 12px; background:#f2f0f1; padding:4px; border-radius:10px; }
.tabs button {
  flex:1; border:0; background:transparent; color:var(--mut); cursor:pointer;
  font:700 13px/1 var(--font); padding:8px 10px; border-radius:7px; transition:background .15s,color .15s;
}
.tabs button:hover { color:var(--ink); }
.tabs button.active { background:#fff; color:var(--teal-700); box-shadow:0 1px 2px rgba(54,50,50,.12); }

.panel { border:1px solid var(--line); border-radius:10px; background:#fbfbfc; max-height:320px; overflow:auto; }
.panel .empty { padding:26px 16px; text-align:center; color:var(--mut); font-size:13px; }

/* ---- "latest 20" footer and the full machine page ---- */
a.btn-max { text-decoration:none; display:inline-flex; align-items:center; }
.more { padding:10px 12px; font-size:12.5px; color:var(--mut); text-align:center; border-top:1px solid var(--line); background:#fff; }
.more a { color:var(--teal-700); font-weight:800; text-decoration:none; }
.more a:hover { text-decoration:underline; }
.pager { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin:0 0 12px; }
.pager input[type=search] { flex:1 1 240px; min-width:180px; padding:8px 11px; border:1px solid var(--line); border-radius:8px; font:600 13px/1.2 var(--font); color:var(--ink); background:#fff; }
.pager select { padding:7px 8px; border:1px solid var(--line); border-radius:8px; font:600 12.5px var(--font); background:#fff; color:var(--ink); }
.pager .note { font-size:12.5px; color:var(--mut); font-variant-numeric:tabular-nums; }
.pager .seg { display:flex; gap:4px; background:#f2f0f1; padding:3px; border-radius:8px; }
.pager .seg button { border:0; background:transparent; color:var(--mut); cursor:pointer; font:700 12px/1 var(--font); padding:6px 10px; border-radius:6px; }
.pager .seg button.active { background:#fff; color:var(--teal-700); box-shadow:0 1px 2px rgba(54,50,50,.12); }
.panel.tall { max-height:calc(100vh - 300px); min-height:420px; }
.chan { font-weight:800; font-size:10px; letter-spacing:.4px; padding:1px 6px; border-radius:5px; background:#f2f0f1; color:var(--mut); text-transform:uppercase; }
.back { font-size:13px; font-weight:800; color:var(--teal-700); text-decoration:none; }
.back:hover { text-decoration:underline; }

.panel-tools { display:flex; align-items:center; gap:8px; margin:0 0 8px; }
.panel-tools .note { flex:1; min-width:0; font-size:12px; color:var(--mut); }
.btn.btn-danger { color:var(--bad); }
.btn.btn-force { color:var(--warn, #b45309); font-weight:600; }
.btn.btn-danger:hover { background:rgba(199,58,58,.08); }
.btn[disabled] { opacity:.45; cursor:not-allowed; }

.wire { margin:0; padding:0; list-style:none; }
.wire li { padding:9px 12px; border-bottom:1px solid var(--line); }
.wire li:last-child { border-bottom:0; }
.wire .head { display:flex; align-items:center; gap:8px; font-size:11.5px; color:var(--mut); margin-bottom:4px; }
.dir { font-weight:800; font-size:10.5px; letter-spacing:.5px; padding:1px 7px; border-radius:5px; }
.dir.IN  { background:var(--teal-soft); color:var(--teal-700); }
.dir.OUT { background:var(--plum-soft); color:var(--plum-600); }
.wire pre {
  margin:0; font:12px/1.55 "Cascadia Mono",Consolas,"SF Mono",Menlo,monospace;
  color:var(--ink); white-space:pre-wrap; word-break:break-all;
}
/* The link handshake behind a frame (Kermit: →S0 ←Y0 … ←Y4): every ←Y is
   the analyzer acknowledging a packet, ←N a rejection. */
.wire .trace { margin-top:4px; font:11px/1.5 "Cascadia Mono",Consolas,monospace; color:var(--mut); word-break:break-all; }
.wire .trace .nak { color:var(--bad); font-weight:700; }

.q { margin:0; padding:0; list-style:none; }
/* Wraps: in the narrow side panel the pills and buttons drop below the text
   instead of squeezing it to one word per line. */
.q li { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; padding:10px 12px; border-bottom:1px solid var(--line); }
.q li:last-child { border-bottom:0; }
.q .barcode { font:700 13px/1.3 "Cascadia Mono",Consolas,monospace; color:var(--ink); }
.q .err { font-size:11.5px; color:var(--bad); margin-top:3px; word-break:break-word; }
.q .grow { flex:1 1 240px; min-width:0; }

/* ---- per-sample parameter list (staged analyzers) ---- */
.params { margin-top:6px; }
.params summary { cursor:pointer; font-size:11.5px; color:var(--mut); user-select:none; }
.params-t { border-collapse:collapse; margin-top:4px; font-size:12px; }
.params-t td { padding:2px 10px 2px 0; white-space:nowrap; vertical-align:baseline; }
.params-t .p-code { font:700 12px/1.3 "Cascadia Mono",Consolas,monospace; color:var(--ink); }
.params-t .p-val { font-family:"Cascadia Mono",Consolas,monospace; color:var(--ink); text-align:right; }
.params-t .p-unit { color:var(--mut); font-size:11px; }
.params-t .p-flag { color:var(--warn); font-weight:700; }
.params-t .p-state { color:var(--mut); font-size:11px; }
.params-t tr.p-filed .p-state { color:var(--ok); }
.params-t tr.p-void .p-state { color:var(--bad); }
.params-t tr.o-sync .p-state { color:var(--ok); }
.params-t tr.o-nosync .p-state { color:var(--warn); }
.params-t tr.o-nosync .p-code { color:var(--mut); font-weight:400; }
.params-t .p-id { color:var(--mut); font-size:11px; }
/* "instrument code → the HMIS identifier it is filed as", inside a code chip. */
.code .p-as { color:var(--mut); font-size:11px; margin-left:3px; }

/* ---- change-password dialog ---- */
.backdrop { position:fixed; inset:0; background:rgba(54,50,50,.45); display:none; align-items:center; justify-content:center; padding:20px; z-index:50; }
.backdrop.open { display:flex; }
.modal { width:100%; max-width:410px; background:#fff; border-radius:18px; box-shadow:0 24px 60px rgba(54,50,50,.28); padding:26px 26px 22px; }
.modal h2 { font-size:19px; margin-bottom:4px; }
.modal > p.lead { margin:0 0 18px; font-size:13.5px; color:var(--mut); }
.modal .field { margin:0 0 14px; }
.modal .row { display:flex; gap:10px; margin-top:18px; }
.modal .row .btn { flex:1; }

footer.pagefoot { padding:16px 24px 28px; text-align:center; font-size:12.5px; color:var(--mut); }

@media (max-width:720px) {
  .topbar-inner { flex-wrap:wrap; gap:12px; padding:12px 16px; }
  .clock { display:none; }
  main { padding:20px 16px 32px; }
  .grid { grid-template-columns:1fr; }
}
`;

export function renderDashboard(o: DashboardOptions): string {
  const initial = esc((o.username[0] ?? 'A').toUpperCase());
  const defaultPwBanner = o.usingDefaultPassword
    ? `<div class="msg info" role="status" style="margin-bottom:22px">
         <strong>Commissioning password still active.</strong>
         Set a private password before this connector goes live &mdash;
         <a href="#" onclick="openPw();return false;">change it now</a>.
       </div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>Lab Connector &middot; Zydus Hospitals</title>
${FONT_LINK}
<style>${BASE_CSS}${SHELL_CSS}${PAGE_CSS}</style>
</head>
<body>
${renderSidebar('dashboard', { autoCertify: o.autoCertify })}
<div class="brandbar"></div>

<header class="topbar">
  <div class="topbar-inner">
    <div class="brand">
      <img class="logo" src="/assets/zydus-logo.svg" alt="Zydus Hospitals" />
      <span class="divider"></span>
      <div>
        <div class="sub">HMIS Interface</div>
        <h1>Lab Connector</h1>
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
  ${defaultPwBanner}
  <div id="alert"></div>
  ${
    o.machine
      ? `<div class="section-head">
    <a class="back" href="/">&larr; All machines</a>
    <h2>${esc(o.machine)}</h2>
    <span class="mut">wire log, results and orders of the last 7 days</span>
    <span class="mut" id="refreshed"></span>
  </div>
  <section class="grid has-max" id="cards"></section>
  <section class="card" style="margin-top:18px">
    <div class="card-body">
      <div class="tabs">
        <button type="button" data-a="${esc(o.machine)}" data-t="wire">Wire log</button>
        <button type="button" data-a="${esc(o.machine)}" data-t="spool" id="spoolTab">Results</button>
        <button type="button" data-a="${esc(o.machine)}" data-t="orders">Orders</button>
      </div>
      <div class="pager">
        <input type="search" id="pgSearch" placeholder="Search barcode or message text" autocomplete="off" />
        <span class="seg" id="pgChannel" style="display:none">
          <button type="button" data-ch="all" class="active">Both links</button>
          <button type="button" data-ch="orders">Orders out</button>
          <button type="button" data-ch="results">Results in</button>
        </span>
        <span class="note" id="pgTotal"></span>
        <button class="btn btn-ghost btn-sm" type="button" id="pgPrev">&larr; Newer</button>
        <span class="note" id="pgInfo"></span>
        <button class="btn btn-ghost btn-sm" type="button" id="pgNext">Older &rarr;</button>
        <select id="pgSize" title="Items per page">
          <option value="25">25 / page</option>
          <option value="50" selected>50 / page</option>
          <option value="100">100 / page</option>
          <option value="200">200 / page</option>
        </select>
        <button class="btn btn-ghost btn-sm" type="button" id="pgRefresh">Refresh</button>
      </div>
      <div class="panel tall" id="panel-${esc(o.machine)}"><div class="empty">Loading&hellip;</div></div>
    </div>
  </section>`
      : `<section class="stats" id="stats"></section>
  <div class="section-head">
    <h2>Analyzers</h2>
    <span class="mut" id="refreshed"></span>
  </div>
  <section class="grid" id="cards"></section>`
  }
</main>

<footer class="pagefoot">Zydus Hospitals &middot; HMIS Lab Connector &middot; local console</footer>

<div class="backdrop" id="pwBackdrop" role="dialog" aria-modal="true" aria-labelledby="pwTitle">
  <div class="modal">
    <h2 id="pwTitle">Change password</h2>
    <p class="lead">Signed in as <strong>${esc(o.username)}</strong>. All other sessions are signed out.</p>
    <div id="pwMsg"></div>
    <div class="field">
      <label for="pwCurrent">Current password</label>
      <input id="pwCurrent" type="password" autocomplete="current-password" />
    </div>
    <div class="field">
      <label for="pwNew">New password</label>
      <input id="pwNew" type="password" autocomplete="new-password" />
    </div>
    <div class="field">
      <label for="pwConfirm">Confirm new password</label>
      <input id="pwConfirm" type="password" autocomplete="new-password" />
    </div>
    <div class="row">
      <button class="btn btn-ghost" type="button" onclick="closePw()">Cancel</button>
      <button class="btn btn-primary" type="button" id="pwSubmit" onclick="submitPw()">Update</button>
    </div>
  </div>
</div>

<script>
// state.max is the id of the maximized machine, or null for the normal grid.
// state.analyzers caches the last poll so toggling repaints without a fetch.
// state.scroll remembers where the operator had scrolled each panel, keyed by
// analyzer+tab. Needed because the 5s poll rebuilds the whole card grid, which
// destroys the panel element and would otherwise snap the view back to the top
// mid-read.
const state = { open: null, tab: 'wire', max: null, analyzers: [], scroll: {} };

const scrollKey = (id) => id + '|' + state.tab;

/**
 * Keep the operator's place across a re-render.
 *
 * The wire log is newest-first, so a new frame is PREPENDED and everything the
 * operator was reading shifts down. Restoring the raw pixel offset would still
 * move the text under their eyes, so the offset is corrected by however much
 * the content grew above it — the frame they were looking at stays put.
 *
 * Sitting at the very top is treated as "follow the latest": the view is left
 * at 0 so incoming frames appear naturally, which is the one case where NOT
 * moving is what the operator wants.
 */
function keepScroll(el, id) {
  const key = scrollKey(id);
  const prev = state.scroll[key];
  if (prev && prev.top > 0) {
    // Only the wire log grows at the TOP (newest first), so only there is the
    // offset corrected by the growth; Results and Orders keep the exact place.
    el.scrollTop = state.tab === 'wire' ? prev.top + (el.scrollHeight - prev.height) : prev.top;
  }
  const save = () => { state.scroll[key] = { top: el.scrollTop, height: el.scrollHeight }; };
  save();
  // One listener per element: this runs twice per poll (once when the grid is
  // rebuilt, once when the fetch lands) and the element outlives both calls.
  if (!el.dataset.scrollBound) {
    el.dataset.scrollBound = '1';
    el.addEventListener('scroll', save, { passive: true });
  }
}

// ---- keep the operator's view across the 5-second refresh -----------------
// Every refresh rebuilds the analyzer cards. Three things used to move the view
// while someone was reading: (1) the drop-downs in Results / Orders snapped
// back to their default open/closed state, so the panel changed height under
// the reader; (2) the page's own scroll position was not carried over; (3) a
// long wire frame lost its own scroll. Auto-refresh stays; only the jump goes.
// (Emitted into a template literal: no backticks or dollar-braces in here.)
state.details = {};
let userScrollAt = 0;
// On document, like the dashboard's other listeners — these events reach it.
['wheel', 'touchmove', 'keydown', 'mousedown'].forEach(function (ev) {
  document.addEventListener(ev, function () { userScrollAt = Date.now(); }, { passive: true });
});
// Remember each drop-down the operator opens or closes, per panel and row.
document.addEventListener('toggle', function (e) {
  const d = e.target;
  if (!d || d.tagName !== 'DETAILS' || !d.dataset || !d.dataset.key || !state.open) return;
  state.details[scrollKey(state.open) + '|' + d.dataset.key] = d.open;
}, true);
function applyDetails(el, id) {
  if (!el || !el.querySelectorAll) return;
  const prefix = scrollKey(id) + '|';
  el.querySelectorAll('details[data-key]').forEach(function (d) {
    const want = state.details[prefix + d.dataset.key];
    if (want !== undefined && d.open !== want) d.open = want;
  });
}
// Scroll position of each long frame box, keyed by its row.
function snapInner(el) {
  const out = {};
  if (!el || !el.querySelectorAll) return out;
  el.querySelectorAll('[data-key] pre').forEach(function (p) {
    if (p.scrollTop || p.scrollLeft) out[p.closest('[data-key]').dataset.key] = [p.scrollTop, p.scrollLeft];
  });
  return out;
}
function restoreInner(el, snap) {
  if (!el || !snap || !el.querySelectorAll) return;
  el.querySelectorAll('[data-key] pre').forEach(function (p) {
    const s = snap[p.closest('[data-key]').dataset.key];
    if (s) { p.scrollTop = s[0]; p.scrollLeft = s[1]; }
  });
}

const AUTO_CERTIFY = ${o.autoCertify ? 'true' : 'false'};

// ---- latest 20 on the dashboard, everything on the machine page --------------
// MACHINE is set on /machine/<id>: one analyzer, and its wire log, results and
// orders of the last 7 days a page at a time, with a search box. On the
// dashboard (MACHINE null) each tab shows the latest TAB_ITEMS and links here.
const MACHINE = ${o.machine ? `'${esc(o.machine)}'` : 'null'};
const TAB_ITEMS = ${DASHBOARD_TAB_ITEMS};
state.page = 1;
state.size = 50;
state.q = '';
state.channel = 'all';
if (MACHINE) {
  const sp = new URLSearchParams(location.search);
  state.open = MACHINE;
  state.max = MACHINE;
  const t = sp.get('tab');
  state.tab = t === 'spool' || t === 'orders' ? t : 'wire';
  const ch = sp.get('channel');
  if (ch === 'orders' || ch === 'results') state.channel = ch;
  state.q = sp.get('q') || '';
}
/** The query string of a list call: ?limit= on the dashboard, a page on the machine page. */
function listQs(extra) {
  if (!MACHINE) return '?limit=' + TAB_ITEMS;
  return '?page=' + state.page + '&size=' + state.size + (state.q ? '&q=' + encodeURIComponent(state.q) : '') + (extra || '');
}
/** Dashboard footer under a tab: how much is shown, and the way to the rest. */
function moreLink(id, shown, total, tab, noun) {
  if (MACHINE) return '';
  const t = total == null ? shown : total;
  return '<div class="more">' + (t > shown ? 'Showing the latest ' + shown + ' of ' + t + ' ' + noun : shown + ' ' + noun) +
    ' &middot; <a href="/machine/' + encodeURIComponent(id) + '?tab=' + tab + '">Open full view &mdash; last 7 days &#8599;</a></div>';
}
/** Machine page: the counters and buttons of the pager for the list just loaded. */
function updatePager(r, noun) {
  if (!MACHINE || !r) return;
  state.page = r.page || 1;
  state.pages = r.pages || 1;
  document.getElementById('pgTotal').textContent = (r.total || 0) + ' ' + noun + (r.days ? ' \\u00b7 last ' + r.days + ' days' : '');
  document.getElementById('pgInfo').textContent = 'Page ' + state.page + ' of ' + state.pages;
  document.getElementById('pgPrev').disabled = state.page <= 1;
  document.getElementById('pgNext').disabled = state.page >= state.pages;
  document.getElementById('pgChannel').style.display = state.tab === 'wire' && r.twoChannel ? '' : 'none';
}
function syncUrl() {
  if (!MACHINE) return;
  const sp = new URLSearchParams();
  sp.set('tab', state.tab);
  if (state.tab === 'wire' && state.channel !== 'all') sp.set('channel', state.channel);
  if (state.q) sp.set('q', state.q);
  history.replaceState(null, '', location.pathname + '?' + sp.toString());
}
if (MACHINE) {
  const search = document.getElementById('pgSearch');
  search.value = state.q;
  let typing = null;
  search.addEventListener('input', function () {
    clearTimeout(typing);
    typing = setTimeout(function () {
      state.q = search.value.trim();
      state.page = 1;
      syncUrl();
      renderPanel(MACHINE);
    }, 350);
  });
  document.getElementById('pgPrev').onclick = function () { if (state.page > 1) { state.page--; renderPanel(MACHINE); } };
  document.getElementById('pgNext').onclick = function () { if (state.page < (state.pages || 1)) { state.page++; renderPanel(MACHINE); } };
  document.getElementById('pgSize').onchange = function (e) { state.size = Number(e.target.value) || 50; state.page = 1; renderPanel(MACHINE); };
  document.getElementById('pgRefresh').onclick = function () { renderPanel(MACHINE); };
  document.querySelectorAll('#pgChannel button').forEach(function (b) {
    b.classList.toggle('active', b.dataset.ch === state.channel);
    b.onclick = function () {
      state.channel = b.dataset.ch;
      state.page = 1;
      document.querySelectorAll('#pgChannel button').forEach(function (x) { x.classList.toggle('active', x === b); });
      syncUrl();
      renderPanel(MACHINE);
    };
  });
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function time(iso) { return iso ? new Date(iso).toLocaleTimeString() : '\u2014'; }
// A time that may not be today: the date is added when it differs, so
// "received 6:43 PM" from yesterday no longer reads as later than 9:26 AM today.
function when(iso) {
  if (!iso) return '\u2014';
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString()
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString();
}

// The order list's own "when" variable shadows when(); this is the same thing.
function seenAt(iso) { return when(iso); }

// Any 401 means the session lapsed while the page sat open — bounce to sign-in.
async function j(url, opts) {
  const r = await fetch(url, opts);
  if (r.status === 401) { location.href = '/login'; throw new Error('signed out'); }
  return r.json();
}

// Three states, because two of the site's machines behave differently: the
// BC-5150 keeps a socket open (the connector dials it), so no socket means it
// is unreachable; the GH900 dials the connector only when it has a result and
// hangs up afterwards, so no socket is the NORMAL state between samples and
// the honest word is "Listening", not "Offline".
function statusPill(a) {
  const link = a.link || (a.connected ? 'connected' : 'offline');
  if (link === 'connected') return '<span class="pill ok">Connected</span>';
  if (link === 'listening') return '<span class="pill mut" title="Port open — the instrument connects when it has a result to send">Listening</span>';
  return '<span class="pill bad"' + (a.linkError ? ' title="' + esc(a.linkError) + '"' : '') + '>Offline</span>';
}
// HMIS lanes (both mode files into HINAI and GenX). The API sends lane names
// only; the page spells them.
function laneName(l) { return l === 'genx' ? 'GenX' : l === 'hinai' ? 'HINAI' : l === 'tatva' ? 'Tatva' : String(l || ''); }
function hmisLine(a) {
  const lanes = a.lanes || [];
  if (!lanes.length) return '&mdash;';
  const text = esc(lanes.map(l => laneName(l.lane)).join(' + ') + (a.hmisMode === 'both' ? ' (both)' : ''));
  const bad = lanes.filter(l => !l.ok).map(l => '<span class="pill bad" title="' + esc(l.lastError || '') + '">' + esc(laneName(l.lane)) + ' poll failing</span>');
  return text + (bad.length ? ' ' + bad.join(' ') : '');
}
function queuePill(a) {
  const sp = a.spool || { pending: 0, failed: 0 };
  // A staged analyzer has no queue: its results wait, per sample, for the
  // HMIS order to exist. "Waiting" is the honest word for that.
  if (a.filing === 'staged') {
    const st = a.staged || { waiting: 0, complete: 0 };
    if (st.waiting > 0) return '<span class="pill warn">' + st.waiting + ' waiting</span>';
    return '<span class="pill ok">Clear</span>';
  }
  if (sp.failed > 0)  return '<span class="pill bad">' + sp.failed + ' failed</span>';
  if (sp.pending > 0) return '<span class="pill warn">' + sp.pending + ' pending</span>';
  return '<span class="pill ok">Clear</span>';
}
// Order store + poller state. A poll error is the thing an operator must see:
// it means new orders are not reaching this analyzer.
function ordersLine(o) {
  if (!o) return '—';
  // Every pending call carries the machine's eqCode and is repeated over each
  // site in siteIds (a referral analyzer lists several); an empty answer for
  // that pair is "no work here", never widened. The warning span is appended
  // AFTER escaping — built into the escaped text it showed as literal markup.
  var sites = o.siteIds && o.siteIds.length ? o.siteIds : (o.siteId ? [o.siteId] : []);
  var codes = o.eqCodes && o.eqCodes.length ? o.eqCodes.join('+') : '';
  var stored = esc(o.stored + ' stored · ' + codes) +
    (sites.length ? esc(' @ site' + (sites.length > 1 ? 's ' : ' ') + sites.join('+')) : ' @ <span class="err">no siteId — every site</span>');
  if (!o.pollEnabled) return stored + ' · poll off';
  if (o.lastPollError) return '<span class="pill bad">poll failing</span> ' + stored + ' · ' + esc(o.lastPollError);
  return stored + ' · polled ' + time(o.lastPollAt);
}
// The interfaced-parameter filter (config allowTestCodes) set against the
// identifiers HMIS has actually offered this analyzer. Green: in the list and
// HMIS has a parameter for it. Amber: in the list but HMIS has not offered it
// yet — either a code entered by hand on the instrument (ABL9 FIO2/T) or a
// spelling HMIS does not know. The struck-through chips are ignoreTestCodes.
// The second argument is the same machine's InterfaceScope. It carries the two
// things the chips above cannot show — which instrument codes are filed under a
// DIFFERENT HMIS name, and which identifiers this machine must never file into.
// Both are config the operator cannot otherwise see from the console, so they
// are kept here rather than dropped when the chip view replaced the old summary
// line. NOTE: this function is emitted INTO a template literal, so neither a
// backtick nor an unescaped dollar-brace may appear anywhere in here — either
// one ends the literal and the whole module stops compiling.
//
// A long chip list (a 22-code allow-list, a Maglumi's full HMIS menu) pushed
// everything under it off the card, so each list shows its first CODES_SHOWN
// chips and folds the rest behind a "+N more" button. The open/closed choice
// is kept per machine and list in state.codesOpen, because the 5s poll
// rebuilds the whole grid and would otherwise fold it straight back up.
var CODES_SHOWN = 5;
state.codesOpen = {};
function chipList(chips, key) {
  if (chips.length <= CODES_SHOWN) return '<span class="codes">' + chips.join('') + '</span>';
  var open = !!state.codesOpen[key];
  var hidden = chips.length - CODES_SHOWN;
  return '<span class="codes' + (open ? ' expanded' : '') + '">' +
         chips.map(function (c, i) {
           return i < CODES_SHOWN ? c : c.replace('class="code', 'class="code-x code');
         }).join('') +
         '<button type="button" class="codes-more" data-codes="' + esc(key) + '" data-hidden="' + hidden + '">' +
         (open ? 'Show less' : '+' + hidden + ' more') + '</button></span>';
}
document.addEventListener('click', function (e) {
  var b = e.target && e.target.closest ? e.target.closest('button[data-codes]') : null;
  if (!b) return;
  var key = b.dataset.codes;
  state.codesOpen[key] = !state.codesOpen[key];
  b.parentNode.classList.toggle('expanded', state.codesOpen[key]);
  b.textContent = state.codesOpen[key] ? 'Show less' : '+' + b.dataset.hidden + ' more';
});
function filterBlock(f, scope, id) {
  if (!f) return '';
  var seen = {};
  (f.hmis || []).forEach(function (id) { seen[String(id).trim().toUpperCase()] = true; });
  var hasHmis = (f.hmis || []).length > 0;
  var html = '';
  if (f.allow && f.allow.length) {
    var missing = 0;
    var chips = f.allow.map(function (c) {
      var ok = seen[String(c).trim().toUpperCase()];
      if (hasHmis && !ok) missing++;
      var cls = !hasHmis ? 'warn' : (ok ? 'ok' : 'warn');
      var tip = !hasHmis ? 'HMIS has not offered any parameter yet' : (ok ? 'HMIS interfaces this parameter' : 'in the list, but HMIS has not offered a row for it yet');
      return '<span class="code ' + cls + '" title="' + esc(tip) + '">' + esc(c) + '</span>';
    });
    var extra = hasHmis ? (f.hmis || []).filter(function (id) {
      var k = String(id).trim().toUpperCase();
      return !f.allow.some(function (c) { return String(c).trim().toUpperCase() === k; });
    }) : [];
    var note;
    if (!hasHmis) note = 'Waiting for the first HMIS pending rows to confirm against.';
    else if (missing === 0 && extra.length === 0) note = 'All ' + f.allow.length + ' match what HMIS offers — nothing missing, nothing extra.';
    else {
      note = (missing ? missing + ' not yet offered by HMIS' : '') +
             (missing && extra.length ? ' · ' : '') +
             (extra.length ? 'HMIS also lists ' + extra.length + ' identifier' + (extra.length === 1 ? '' : 's') + ' not interfaced here' : '');
    }
    html += '<div class="kv stack"><span class="k">Interfaced parameters <span class="mut">(' + f.allow.length + ' allowed)</span></span>' +
            '<span class="v">' + chipList(chips, id + '|allow') +
            '<div class="codes-note"' + (extra.length ? ' title="' + esc(extra.join(', ')) + '"' : '') + '>' + esc(note) + '</div></span></div>';
  } else {
    // No allow-list (the Maglumi, the U-WAM): the scope is whatever HMIS
    // registers under the machine's equipment code, so SHOW that list — a
    // bare sentence told the operator nothing about what is interfaced.
    if (hasHmis) {
      var dedup = {};
      var ids = (f.hmis || []).filter(function (id) {
        var k = String(id).trim().toUpperCase();
        if (!k || dedup[k]) return false;
        dedup[k] = true;
        return true;
      }).sort(function (a, b) { return String(a).localeCompare(String(b)); });
      var idChips = ids.map(function (c) {
        return '<span class="code ok" title="registered in HMIS for this machine - a result with this code is filed">' + esc(c) + '</span>';
      });
      html += '<div class="kv stack"><span class="k">Interfaced parameters <span class="mut">(' + ids.length + ' in HMIS)</span></span>' +
              '<span class="v">' + chipList(idChips, id + '|hmis') +
              '<div class="codes-note" title="Every parameter HMIS registers for this machine is filed. A code the machine sends that is not in this list waits as unmatched until HMIS maps it.">No allow-list</div></span></div>';
    } else {
      html += '<div class="kv"><span class="k">Interfaced parameters</span><span class="v" title="Files whatever HMIS registers for this machine. No HMIS order rows seen yet.">No allow-list</span></div>';
    }
  }
  if (f.ignore && f.ignore.length) {
    html += '<div class="kv stack"><span class="k">Dropped, never filed <span class="mut">(' + f.ignore.length + ')</span></span>' +
            '<span class="v">' + chipList(f.ignore.map(function (c) {
              return '<span class="code mut" title="ignoreTestCodes: not a reportable result">' + esc(c) + '</span>';
            }), id + '|ignore') + '</span></div>';
  }
  var alias = (scope && scope.aliases) || {};
  var aliased = Object.keys(alias);
  if (aliased.length) {
    html += '<div class="kv stack"><span class="k">Filed under another name <span class="mut">(' + aliased.length + ')</span></span>' +
            '<span class="v">' + chipList(aliased.map(function (c) {
              return '<span class="code" title="testCodeAliases: the instrument code HMIS knows by a different identifier">' +
                     esc(c) + '<span class="p-as">&rarr;' + esc(alias[c]) + '</span></span>';
            }), id + '|alias') + '</span></div>';
  }
  if (scope && scope.excluded && scope.excluded.length) {
    html += '<div class="kv"><span class="k">Never filed into</span><span class="v">' + esc(scope.excluded.join(', ')) + '</span></div>';
  }
  return html;
}

function renderStats(analyzers) {
  if (MACHINE) return; // the machine page has no tiles
  const online  = analyzers.filter(a => a.connected || a.link === 'listening').length;
  const pending = analyzers.reduce((n, a) => n + a.spool.pending, 0);
  const failed  = analyzers.reduce((n, a) => n + a.spool.failed, 0);
  const last    = analyzers.map(a => a.lastMessageAt).filter(Boolean).sort().pop() || null;

  const tiles = [
    { k: 'Analyzers online', v: online + '/' + analyzers.length,
      n: !analyzers.length ? 'None configured' : online === analyzers.length ? 'All links up' : (analyzers.length - online) + ' link(s) down',
      accent: online === analyzers.length ? '' : 'accent-bad' },
    { k: 'Queued uploads', v: pending, n: 'Awaiting delivery to HMIS',
      accent: pending > 0 ? 'accent-warn' : '' },
    { k: 'Parked results', v: failed, n: failed > 0 ? 'Needs a manual retry' : 'Nothing parked',
      accent: failed > 0 ? 'accent-bad' : '' },
    { k: 'Last message', v: time(last), n: last ? new Date(last).toLocaleDateString() : 'No traffic yet',
      accent: 'accent-plum' },
  ];

  document.getElementById('stats').innerHTML = tiles.map(t =>
    '<div class="stat ' + t.accent + '"><div class="k">' + t.k + '</div>' +
    '<div class="v">' + esc(t.v) + '</div><div class="n">' + esc(t.n) + '</div></div>').join('');
}

function renderCards(analyzers) {
  if (MACHINE) {
    analyzers = analyzers.filter(a => a.id === MACHINE);
    const one = analyzers[0];
    const st = document.getElementById('spoolTab');
    if (st && one) st.textContent = one.filing === 'staged' ? 'Results' : 'Upload queue';
    if (!one) {
      document.getElementById('cards').innerHTML = '<div class="card"><div class="card-body"><div class="empty">' + esc(MACHINE) + ' is not running. <a href="/">Back to all machines</a></div></div></div>';
      return;
    }
  }
  state.analyzers = analyzers;
  // An analyzer dropped from the config must not leave the grid stuck on a
  // card that no longer renders.
  if (state.max && !analyzers.some(a => a.id === state.max)) state.max = null;

  const grid = document.getElementById('cards');
  grid.classList.toggle('has-max', !!state.max);

  // Auto-Certify-only install: config.json has no analyzers, so there is no
  // link to show. Say so rather than leave an empty grid.
  if (!analyzers.length) {
    grid.innerHTML = '<div class="card"><div class="card-body" style="padding:28px 24px;text-align:center">' +
      '<h3 style="margin-bottom:6px">No analyzers configured</h3>' +
      '<div class="mut" style="margin-bottom:16px">This connector is running in Auto-Certify-only mode: it certifies interfaced results in HIS and has no analyzer links. ' +
      'Add an entry under <code>analyzers</code> in config.json to connect a machine.</div>' +
      (AUTO_CERTIFY ? '<a class="btn btn-primary btn-sm" href="/auto-certify">Open Auto Certify</a>' : '') + '</div></div>';
    return;
  }

  // Rebuilding the grid throws away the open panel and replaces it with the
  // "Pick a view above" placeholder, and renderPanel only refills it once its
  // fetch returns. On the 5s poll that collapsed the panel and flashed the
  // operator's reading position away several times a minute. Carry the current
  // contents across so the panel is never empty in between.
  // (The machine page keeps its panel outside the grid, so nothing to carry.)
  const openPanel = state.open && !MACHINE ? document.getElementById('panel-' + state.open) : null;
  const carried = openPanel ? openPanel.innerHTML : null;
  const carriedInner = snapInner(openPanel);

  grid.innerHTML = analyzers.map(a => \`
    <article class="card \${state.max === a.id ? 'is-max' : ''}">
      <div class="card-top">
        <div class="card-title">
          <div>
            <h3>\${esc(a.equipmentCode)}</h3>
            <div class="id">\${esc(a.id)}</div>
          </div>
          <div class="card-actions">
            \${statusPill(a)}
            \${MACHINE ? '' : '<a class="btn-max" href="/machine/' + encodeURIComponent(a.id) + '?tab=' + state.tab + '" title="Open this machine on its own page: wire log, results and orders of the last 7 days, page by page">&#8599; Open</a>'}
            \${MACHINE ? '' : '<button class="btn-max" type="button" data-max="' + esc(a.id) + '" title="' + (state.max === a.id ? 'Back to all machines (Esc)' : 'Show only this machine') + '">' + (state.max === a.id ? '&#8600; Normal view' : '&#8599; Maximize') + '</button>'}
          </div>
        </div>
        <div class="meta">
          <span class="tag">\${esc(a.protocol.toUpperCase())}</span>
          <span>\${esc(a.endpoint)}</span>
        </div>
      </div>
      <div class="card-body">
        <div class="kv"><span class="k">Last message</span><span class="v">\${time(a.lastMessageAt)}</span></div>
        \${a.link === 'offline' && a.linkError ? '<div class="kv"><span class="k">Link</span><span class="v err">' + esc(a.linkError) + '</span></div>' : ''}
        <div class="kv"><span class="k">\${a.filing === 'staged' ? 'Results' : 'Upload queue'}</span><span class="v">\${queuePill(a)}</span></div>
        <div class="kv"><span class="k">Orders</span><span class="v">\${ordersLine(a.orders)}</span></div>
        <div class="kv"><span class="k">HMIS</span><span class="v">\${hmisLine(a)}</span></div>
        \${filterBlock(a.filter, a.interface, a.id)}
        \${MACHINE ? '' : \`<div class="tabs">
          <button type="button" data-a="\${esc(a.id)}" data-t="wire"
                  class="\${state.open === a.id && state.tab === 'wire' ? 'active' : ''}">Wire log</button>
          <button type="button" data-a="\${esc(a.id)}" data-t="spool"
                  class="\${state.open === a.id && state.tab === 'spool' ? 'active' : ''}">\${a.filing === 'staged' ? 'Results' : 'Upload queue'}</button>
          <button type="button" data-a="\${esc(a.id)}" data-t="orders"
                  class="\${state.open === a.id && state.tab === 'orders' ? 'active' : ''}">Orders</button>
        </div>
        <div id="tools-\${esc(a.id)}"></div>
        <div class="panel" id="panel-\${esc(a.id)}">
          <div class="empty">Pick a view above.</div>
        </div>\`}
      </div>
    </article>\`).join('');

  // Put the carried contents back before the browser paints, so the panel keeps
  // both its text and the operator's scroll position while renderPanel refetches.
  if (carried !== null) {
    const fresh = document.getElementById('panel-' + state.open);
    if (fresh) {
      fresh.innerHTML = carried;
      restoreInner(fresh, carriedInner);
      keepScroll(fresh, state.open);
    }
  }

  document.querySelectorAll('button[data-max]').forEach(b => {
    b.onclick = () => setMax(state.max === b.dataset.max ? null : b.dataset.max);
  });

  document.querySelectorAll('button[data-a]').forEach(b => {
    b.onclick = () => {
      state.open = b.dataset.a;
      if (MACHINE && state.tab !== b.dataset.t) { state.page = 1; }
      state.tab = b.dataset.t;
      syncUrl();
      // Repaint the tab strip locally rather than re-fetching the whole page.
      document.querySelectorAll('button[data-a]').forEach(x => x.classList.toggle(
        'active', x.dataset.a === state.open && x.dataset.t === state.tab));
      renderPanel(state.open);
    };
  });
  if (MACHINE) document.querySelectorAll('button[data-a]').forEach(x => x.classList.toggle('active', x.dataset.t === state.tab));
}

/** Switch between the grid and a single maximized machine. */
function setMax(id) {
  state.max = id;
  // Maximizing is always "I want to watch this one", so open its panel rather
  // than leaving the card showing "Pick a view above".
  if (id) state.open = id;
  renderCards(state.analyzers);
  if (state.open) renderPanel(state.open);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && state.max) setMax(null);
});

async function renderPanel(id) {
  const el = document.getElementById('panel-' + id);
  if (!el) return;
  const tools = document.getElementById('tools-' + id);

  if (state.tab === 'wire') {
    let rows, total = null, pageInfo = null;
    if (MACHINE) {
      // The disk log, newest first, one page at a time.
      pageInfo = await j('/api/analyzers/' + encodeURIComponent(id) + '/wire/history' + listQs(state.channel !== 'all' ? '&channel=' + state.channel : ''));
      rows = pageInfo.items || [];
      updatePager(pageInfo, 'frames');
    } else {
      const r = await j('/api/analyzers/' + encodeURIComponent(id) + '/wire' + listQs());
      rows = (r.wire || []).slice(-TAB_ITEMS).reverse();
      total = r.total;
    }
    // Refresh pulls the log on demand — the 5s poll can lag a live exchange —
    // and Clear empties it so the next exchange can be read on its own.
    if (tools && !MACHINE) {
      tools.innerHTML =
        '<div class="panel-tools"><span class="note">' +
        (rows.length ? 'latest ' + rows.length + ' frame(s)' : 'no frames') + '</span>' +
        '<button class="btn btn-ghost btn-sm" type="button" data-wire-refresh="1">Refresh</button>' +
        '<button class="btn btn-ghost btn-sm btn-danger" type="button" data-wire-clear="1"' +
        (rows.length ? '' : ' disabled') + '>Clear</button></div>';
      const r = tools.querySelector('[data-wire-refresh]');
      if (r) r.onclick = () => renderPanel(id);
      const c = tools.querySelector('[data-wire-clear]');
      if (c) c.onclick = () => clearWire(id);
    }
    const wireSnap = snapInner(el);
    el.innerHTML = rows.length
      ? '<ul class="wire">' + rows.map(w =>
          '<li data-key="' + esc(w.at + '|' + w.direction) + '"><div class="head"><span class="dir ' + esc(w.direction) + '">' + esc(w.direction) + '</span>' +
          (w.channel ? '<span class="chan">' + (w.channel === 'orders' ? 'order link' : 'result link') + '</span>' : '') +
          '<span>' + when(w.at) + '</span></div><pre>' + esc(w.text) + '</pre>' +
          (w.trace ? '<div class="trace">' + esc(w.trace).replace(/(←N[0-9]+)/g, '<span class="nak">$1</span>') + '</div>' : '') +
          '</li>').join('') + '</ul>' + moreLink(id, rows.length, total, 'wire', 'frames')
      : '<div class="empty">' + (MACHINE && (state.q || state.channel !== 'all') ? 'Nothing matches.' : 'No traffic on the wire yet.') + '</div>';
    restoreInner(el, wireSnap);
    keepScroll(el, id);
    return;
  }

  if (tools) tools.innerHTML = '';
  if (state.tab === 'orders') return renderOrders(id, el);
  const an = (state.analyzers || []).find(a => a.id === id);
  if (an && an.filing === 'staged') return renderStaged(id, el);
  const s = await j('/api/analyzers/' + encodeURIComponent(id) + '/spool' + listQs());
  updatePager(s, 'queued uploads');
  // Ids and barcodes ride in attributes, so they go through esc() here too.
  const removeBtn = (env) =>
    '<button class="btn btn-ghost btn-sm btn-danger" type="button" data-q-remove="' + esc(env.id) +
    '" data-q-barcode="' + esc(env.payload.barcode) + '">Remove</button>';
  // A remainder item holds only the analytes that had no order row; the rest of
  // the sample is already filed and acknowledged. Saying "queued" against the
  // bare barcode reads as though nothing reached HMIS, so show the split.
  const partly = (env) => {
    const filed = (env.payload && env.payload.filedAnalytes) || 0;
    if (!filed) return '';
    const left = ((env.payload && env.payload.results) || []).length;
    return '<div class="err">' + filed + ' analyte' + (filed === 1 ? '' : 's') +
      ' already filed to HMIS &mdash; ' + left + ' still ' + (left === 1 ? 'has' : 'have') +
      ' no order row</div>';
  };
  const failed = (s.failed || []).map(f =>
    '<li><div class="grow"><div class="barcode">' + esc(f.payload.barcode) + '</div>' +
    partly(f) +
    '<div class="err">' + esc(f.lastError || 'delivery failed') + '</div></div>' +
    '<span class="pill bad">' + f.attempts + ' tries</span>' +
    '<button class="btn btn-ghost btn-sm" type="button" data-q-retry="' + esc(f.id) + '">Retry</button>' +
    removeBtn(f) + '</li>').join('');
  const pending = (s.pending || []).map(p => {
    const filed = (p.payload && p.payload.filedAnalytes) || 0;
    return '<li><div class="grow"><div class="barcode">' + esc(p.payload.barcode) + '</div>' +
      partly(p) + '</div>' +
      '<span class="pill ' + (filed ? 'mut' : 'warn') + '">' +
      (filed ? 'partly filed' : 'queued') + '</span>' + removeBtn(p) + '</li>';
  }).join('');

  el.innerHTML = (failed || pending)
    ? '<ul class="q">' + failed + pending + '</ul>' + moreLink(id, (s.failed || []).length + (s.pending || []).length, s.total, 'spool', 'queued uploads')
    : '<div class="empty">Upload queue is empty &mdash; everything has reached the HMIS.</div>';

  el.querySelectorAll('[data-q-retry]').forEach(b => { b.onclick = () => retry(id, b.dataset.qRetry); });
  el.querySelectorAll('[data-q-remove]').forEach(b => {
    b.onclick = () => removeQueued(id, b.dataset.qRemove, b.dataset.qBarcode);
  });
  keepScroll(el, id);
}

// The order store: one row per barcode HMIS has raised work for, each of its
// parameter rows marked SYNC (this analyzer files into it — directly or via an
// alias) or NO SYNC (an HMIS row the interface is not scoped to: a smear-review
// line, a parameter registered under a name no instrument code maps to). The
// no-sync rows are the ones the lab must expect to complete by hand.
async function renderOrders(id, el) {
  const res = await j('/api/analyzers/' + encodeURIComponent(id) + '/orders' + listQs());
  const orders = res.orders || [];
  updatePager(res, 'orders');
  const rows = orders.map(o => {
    const pill = o.noSyncCount === 0
      ? '<span class="pill ok">' + o.syncCount + ' sync</span>'
      : '<span class="pill mut">' + o.syncCount + ' sync</span> <span class="pill warn">' + o.noSyncCount + ' no sync</span>';
    const list = '<details class="params" data-key="' + esc(o.barcode) + '"><summary>' + o.rows.length + ' HMIS row' + (o.rows.length === 1 ? '' : 's') + '</summary>' +
      '<table class="params-t"><tbody>' +
      o.rows.map(r =>
        '<tr class="' + (r.sync ? 'o-sync' : 'o-nosync') + '"><td class="p-code">' + esc(r.identifier) + '</td>' +
        '<td class="p-state">' + (r.sync ? 'sync' : 'no sync') + (r.downloaded ? ' · sent to analyzer' : '') + '</td>' +
        '<td class="p-id">' + (r.parameterId != null ? 'param ' + esc(String(r.parameterId)) : '') + '</td></tr>'
      ).join('') + '</tbody></table></details>';
    const when = 'seen ' + seenAt(o.firstSeenAt) + ' · updated ' + seenAt(o.updatedAt) + ' · ' + esc(o.source);
    // "Re-send": the poller never offers an order twice, so a worklist the
    // instrument lost stays "sent" here forever. This pushes the whole order
    // again, with the rows read from HMIS afresh.
    const resendBtn = '<button class="btn btn-ghost btn-sm" type="button" data-o-resend="' + esc(o.barcode) +
      '" title="Read this order from HMIS again and push every test to the analyzer now.">Re-send</button>';
    return '<li><div class="grow"><div class="barcode">' + esc(o.sampleId || o.barcode) + '</div>' +
      '<div class="err">' + esc(when) + '</div>' + list + '</div>' + pill + resendBtn + '</li>';
  }).join('');
  el.innerHTML = rows
    ? '<ul class="q">' + rows + '</ul>' + moreLink(id, orders.length, res.total, 'orders', 'orders')
    : '<div class="empty">' + (MACHINE && state.q ? 'No order matches.' : 'No orders in the store &mdash; nothing pending in the HMIS for this machine (or polling is off).') + '</div>';
  el.querySelectorAll('[data-o-resend]').forEach(b => { b.onclick = () => resendOrder(id, b.dataset.oResend, b); });
  applyDetails(el, id);
  keepScroll(el, id);
}

// Programs work on the machine, so the operator confirms the barcode first.
// The button is disabled while the push is in flight: a Kermit download can
// take a while, and a second click would send the order twice.
async function resendOrder(id, barcode, btn) {
  if (!confirm('Re-send order ' + barcode + ' to the analyzer?\\n\\nThe order is read from HMIS again and every test is pushed to the machine.')) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
  let r;
  try {
    r = await j('/api/analyzers/' + encodeURIComponent(id) + '/orders/' + encodeURIComponent(barcode) + '/resend', { method: 'POST' });
  } catch (e) {
    r = { error: String(e && e.message || e) };
  }
  if (!r || r.error) {
    alert('Re-send failed: ' + (r && r.error ? r.error : 'no answer'));
  } else {
    alert(r.barcode + ': ' + r.tests.length + ' test' + (r.tests.length === 1 ? '' : 's') + ' sent to the analyzer (' +
      (r.source === 'hmis' ? 'read from HMIS' : 'HMIS had nothing pending — cached order sent') + ')\\n\\n' + r.tests.join(', '));
  }
  renderPanel(id);
}

// Staged analyzers (filing.mode "staged"): one row per sample, showing how
// much of it has reached HMIS and what is still waiting for an order row.
async function renderStaged(id, el) {
  const res = await j('/api/analyzers/' + encodeURIComponent(id) + '/staged' + listQs());
  const samples = res.samples || [];
  const force = res.force;
  updatePager(res, 'samples');
  const rows = samples.map(s => {
    const pill = s.complete
      ? '<span class="pill ok">filed</span>' + (s.withheld ? '<span class="pill mut">' + s.withheld + ' withheld</span>' : '')
      : s.held && s.held.mismatch ? '<span class="pill bad">held: patient differs</span>'
      : s.held ? '<span class="pill warn">held: ' + (s.held.in && s.held.in.length ? 'only in ' + esc(s.held.in.map(laneName).join(' + ')) : 'in neither HMIS') + '</span>'
      : (s.filed > 0 ? '<span class="pill mut">partly filed</span>' : '<span class="pill warn">waiting for order</span>');
    // Both HMIS mode: how far each system has got with this sample.
    const laneDetail = (s.lanes || []).map(l => laneName(l.lane) + ' ' + l.filed + '/' + (l.filed + l.waiting + l.skipped) + (l.skipped ? ' (' + l.skipped + ' skipped by operator)' : '')).join(' · ');
    const codes = (s.waitingCodes || []);
    const detail = s.filed + ' of ' + s.total + ' filed' +
      (s.waiting ? ' &mdash; ' + s.waiting + ' waiting: ' + esc(codes.slice(0, 8).join(', ')) + (codes.length > 8 ? ' &hellip;' : '') : '') +
      (s.withheld ? ' &mdash; ' + s.withheld + ' withheld: ' + esc((s.withheldCodes || []).join(', ')) : '') +
      (s.dropped ? ' &mdash; ' + s.dropped + ' not interfaced' : '') +
      (laneDetail ? ' &mdash; ' + esc(laneDetail) : '');
    // Pass count only while something is genuinely waiting for HMIS — a
    // withheld value is retried too, but counting it only looked like a fault.
    const seen = 'received ' + when(s.firstReceivedAt) +
      (s.lastCheckedAt ? ' · HMIS checked ' + when(s.lastCheckedAt) : '') +
      (s.attempts && s.waiting ? ' · ' + s.attempts + ' pass' + (s.attempts === 1 ? '' : 'es') : '');
    const from = s.rekeyedFrom ? '<div class="err">re-keyed from ' + esc(s.rekeyedFrom) + '</div>' : '';
    const err = (s.lastError && !s.complete && !/^no order row yet/.test(s.lastError))
      ? '<div class="err">' + esc(s.lastError) + '</div>' : '';
    const actions = s.complete ? '' :
      '<button class="btn btn-ghost btn-sm" type="button" data-s-file="' + esc(s.barcode) + '">File now</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-s-rekey="' + esc(s.barcode) + '">Re-key</button>';
    // "Force" — only once HMIS has taken at least one value (filed or partly
    // filed): re-push the whole sample straight to the results endpoint,
    // pending rows unchecked. Password-gated (config Force_Hmis); offered only
    // when that password is set.
    const forceBtn = (force && s.filed > 0)
      ? '<button class="btn btn-ghost btn-sm btn-force" type="button" data-s-force="' + esc(s.barcode) + '" title="Push every value to HMIS now, without checking the pending rows. Password required.">Force</button>'
      : '';
    // The interfaced parameters, as the analyzer sent them: code, value, unit,
    // flag, and whether HMIS has taken each one. Only what the interface is
    // scoped to (allowTestCodes) is held for the sample, so this IS the list
    // the lab expects to see on the report.
    const vals = (s.values || []);
    const params = vals.length
      ? '<details class="params" data-key="' + esc(s.barcode) + '"' + (s.complete ? '' : ' open') + '><summary>' + vals.length + ' parameter' + (vals.length === 1 ? '' : 's') + '</summary>' +
        '<table class="params-t"><tbody>' +
        vals.map(v =>
          '<tr class="p-' + v.state + '"><td class="p-code">' + esc(v.testCode) + '</td>' +
          '<td class="p-val">' + esc(v.value) + (v.unit ? ' <span class="p-unit">' + esc(v.unit) + '</span>' : '') + '</td>' +
          '<td class="p-flag">' + esc(v.abnormalFlag || '') + '</td>' +
          '<td class="p-state">' + (v.state === 'filed' ? 'filed' + (v.identifier && v.identifier !== v.testCode ? ' as ' + esc(v.identifier) : '') : v.state === 'void' ? 'no value' : v.state === 'withheld' ? '<span title="' + esc(v.note || '') + '">withheld &mdash; HMIS row excluded</span>' : 'waiting') + '</td></tr>'
        ).join('') + '</tbody></table></details>'
      : '';
    return '<li><div class="grow"><div class="barcode">' + esc(s.barcode) + '</div>' +
      '<div class="err">' + detail + '</div><div class="err">' + esc(seen) + '</div>' + from + err + params + '</div>' +
      pill + actions + forceBtn +
      '<button class="btn btn-ghost btn-sm btn-danger" type="button" data-s-remove="' + esc(s.barcode) + '">Remove</button></li>';
  }).join('');
  el.innerHTML = rows
    ? '<ul class="q">' + rows + '</ul>' + moreLink(id, samples.length, res.total, 'spool', 'samples')
    : '<div class="empty">' + (MACHINE && state.q ? 'No sample matches.' : 'No staged results &mdash; everything received has reached the HMIS.') + '</div>';
  el.querySelectorAll('[data-s-force]').forEach(b => { b.onclick = () => stagedForce(id, b.dataset.sForce); });
  el.querySelectorAll('[data-s-file]').forEach(b => { b.onclick = () => stagedFile(id, b.dataset.sFile); });
  el.querySelectorAll('[data-s-rekey]').forEach(b => { b.onclick = () => stagedRekey(id, b.dataset.sRekey); });
  el.querySelectorAll('[data-s-remove]').forEach(b => { b.onclick = () => stagedRemove(id, b.dataset.sRemove); });
  applyDetails(el, id);
  keepScroll(el, id);
}

async function stagedFile(id, barcode) {
  const r = await j('/api/analyzers/' + encodeURIComponent(id) + '/staged/' + encodeURIComponent(barcode) + '/file', { method: 'POST' });
  // Refused, e.g. HINAI and GenX name different patients for this barcode.
  if (r && r.error && r.error !== 'unknown sample') alert('File now refused: ' + r.error);
  renderPanel(id);
}

// Force: every value of the sample goes to the HMIS results endpoint now —
// filed ones again, waiting ones mapped from the cached order rows and the
// parameter catalogue — without asking HMIS for its pending rows first.
async function stagedForce(id, barcode) {
  const password = prompt('FORCE push ' + barcode + ' to HMIS?\\n\\nEvery value is sent again, and the pending rows are NOT checked.\\nEnter the Force password to continue.');
  if (password === null || !password) return;
  const r = await j('/api/analyzers/' + encodeURIComponent(id) + '/staged/' + encodeURIComponent(barcode) + '/force',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  if (!r || r.error) { alert('Force failed: ' + (r && r.error ? r.error : 'no answer')); return; }
  const lines = [
    barcode + ': ' + r.accepted + ' of ' + r.sent + ' accepted by HMIS (' + r.values + ' values held)',
    r.message ? 'HMIS: ' + r.message : '',
    (r.rows || []).map(x => '  ' + x.testCode + ' → ' + x.identifier + ' (' + (x.parameterId == null ? '?' : x.parameterId) + ') = ' + x.value).join('\\n'),
    (r.unresolved && r.unresolved.length) ? 'NOT sent — no HMIS parameter known for: ' + r.unresolved.join(', ') : '',
  ].filter(Boolean);
  alert(lines.join('\\n'));
  refresh();
  renderPanel(id);
}

// The fix for a sample the operator typed wrongly on the instrument (an MRN, a
// short number, a name): move its values to the real tube barcode and file.
async function stagedRekey(id, barcode) {
  const to = prompt('Move the results of ' + barcode + ' to which barcode?\\n\\nType the barcode exactly as printed on the tube.');
  if (!to || !to.trim()) return;
  const r = await j('/api/analyzers/' + encodeURIComponent(id) + '/staged/' + encodeURIComponent(barcode) + '/rekey',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: to.trim() }) });
  if (r && r.error) alert(r.error);
  refresh();
  renderPanel(id);
}

async function stagedRemove(id, barcode) {
  if (!confirm('Remove sample ' + barcode + ' from the result store?\\n\\nIts unfiled values will never be sent to the HMIS.')) return;
  await j('/api/analyzers/' + encodeURIComponent(id) + '/staged/' + encodeURIComponent(barcode), { method: 'DELETE' });
  refresh();
  renderPanel(id);
}

async function retry(id, msgId) {
  await j('/api/analyzers/' + encodeURIComponent(id) + '/retry/' + encodeURIComponent(msgId), { method: 'POST' });
  renderPanel(id);
}

// Dropping a sample means its results never reach the HMIS — name the barcode
// in the prompt so the operator sees exactly what they are discarding.
async function removeQueued(id, msgId, barcode) {
  if (!confirm('Remove sample ' + barcode + ' from the upload queue?\\n\\nIts results will not be sent to the HMIS.')) return;
  await j('/api/analyzers/' + encodeURIComponent(id) + '/queue/' + encodeURIComponent(msgId), { method: 'DELETE' });
  refresh(); // the queue counts on the tiles and the card pill move too
}

async function clearWire(id) {
  if (!confirm('Clear the wire log for this analyzer?\\n\\nThe on-disk log keeps the full record.')) return;
  await j('/api/analyzers/' + encodeURIComponent(id) + '/wire', { method: 'DELETE' });
  renderPanel(id);
}

async function refresh() {
  try {
    const { analyzers } = await j('/api/status');
    // Keep the page where the operator left it: rebuilding the cards can
    // shorten the page for a moment and the browser then pulls the view up.
    const pageY = window.scrollY || 0;
    const touched = userScrollAt;
    renderStats(analyzers);
    renderCards(analyzers);
    window.scrollTo(0, pageY);
    // The machine page refreshes its list only on the first (newest) page: an
    // older page must hold still while it is being read.
    if (state.open && (!MACHINE || state.page === 1)) await renderPanel(state.open);
    // Restore again after the panel's fetch — unless the operator scrolled
    // in the meantime, in which case their new position wins.
    if (userScrollAt === touched && (window.scrollY || 0) !== pageY) window.scrollTo(0, pageY);
    document.getElementById('alert').innerHTML = '';
    document.getElementById('refreshed').textContent = 'refreshed ' + new Date().toLocaleTimeString();
  } catch (err) {
    document.getElementById('alert').innerHTML =
      '<div class="msg error">Lost contact with the connector service. Retrying\\u2026</div>';
  }
  document.getElementById('clock').textContent = new Date().toLocaleString();
}

// ---- change password ----
function openPw() {
  document.getElementById('pwMsg').innerHTML = '';
  ['pwCurrent', 'pwNew', 'pwConfirm'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('pwBackdrop').classList.add('open');
  document.getElementById('pwCurrent').focus();
}
function closePw() { document.getElementById('pwBackdrop').classList.remove('open'); }
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePw(); });

async function submitPw() {
  const msg = document.getElementById('pwMsg');
  const btn = document.getElementById('pwSubmit');
  const body = {
    current: document.getElementById('pwCurrent').value,
    password: document.getElementById('pwNew').value,
    confirm: document.getElementById('pwConfirm').value,
  };
  btn.disabled = true;
  try {
    const r = await j('/api/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      msg.innerHTML = '<div class="msg ok">Password updated. Signing you back in\\u2026</div>';
      setTimeout(() => { location.href = '/login'; }, 1200);
      return;
    }
    msg.innerHTML = '<div class="msg error">' + esc(r.error || 'Could not update the password.') + '</div>';
  } catch (err) {
    msg.innerHTML = '<div class="msg error">Request failed. Is the connector still running?</div>';
  }
  btn.disabled = false;
}

// The sidebar's "Change password" on another page lands here as /#password.
if (location.hash === '#password') {
  history.replaceState(null, '', location.pathname);
  openPw();
}

refresh();
setInterval(refresh, 5000);
</script>
<script>${SHELL_JS}</script>
</body>
</html>`;
}
