// Renders one frozen night of the live table spend page as a static file.
//
// Uses the same renderHTML() the Worker serves, so the sample looks exactly
// like the real page. The snapshot (2026-10-31.json) was pulled once from the
// live page; guest names were removed and staff names replaced with labels.
//
//   node sample/build_sample.mjs            -> sample/table-spend-sample.html
//
// The output has no auto-refresh, no date navigation and no refresh button,
// so it can never reach the live service or show another night.
import { readFileSync, writeFileSync } from "node:fs";
import { renderHTML } from "../worker/src/spend.js";

const here = new URL(".", import.meta.url);
const snap = JSON.parse(readFileSync(new URL("2026-10-31.json", here), "utf8"));

// renderHTML expects the in-memory shapes: Sets for staff, a Map for items.
const s = {
  ...snap,
  rows: snap.rows.map((r) => ({
    ...r,
    servers: new Set(r.servers),
    assisted: new Set(r.assisted),
    items: new Map(Object.entries(r.items)),
  })),
};

let html = renderHTML(s, { refresh: 0 });

const swap = (from, to, what) => {
  if (!from.test(html)) throw new Error(`sample build: could not find ${what}`);
  html = html.replace(from, to);
};

// No auto-refresh and no refresh button: the night is frozen.
swap(/<meta http-equiv="refresh"[^>]*>\n?/, "", "the refresh meta tag");
swap(/<a class="refresh"[^>]*>Refresh<\/a>\n?/, "", "the refresh button");

// Date arrows and the date picker become a plain label.
swap(/<button onclick="go\(-1\)"[^>]*>&lsaquo;<\/button>/, "", "the previous-night button");
swap(/<button onclick="go\(1\)"[^>]*>&rsaquo;<\/button>/, "", "the next-night button");
swap(/\s*<input type="date"[^>]*>/, "", "the date picker");

// "as of hh:mm:ss" is the render time, which here means build time.
swap(/as of [0-9:]+\s*[AP]M/, "full night", "the as-of timestamp");

// Banner, so nobody mistakes this for the live page.
const banner = `<div style="background:#F0B429;color:#111;font:600 13px/1.45 -apple-system,system-ui,sans-serif;padding:10px 14px;text-align:center">
Sample page, not the live one. A frozen copy of one night, Saturday Oct 31, 2026 (Halloween weekend), at The Lobby Social Bar.
Guest names are removed and staff names are replaced with labels.
<a href="https://github.com/gharvey135/venue-integration#running-in-production-at-the-lobby" style="color:#111">Read how it works</a></div>`;
swap(/<body([^>]*)>/, `<body$1>\n${banner}`, "the body tag");
swap(/<title>[^<]*<\/title>/, "<title>Sample: table spend, Sat Oct 31 2026 · The Lobby</title>", "the title");
html = html.replace("<head>", '<head>\n<meta name="robots" content="noindex">');

writeFileSync(new URL("table-spend-sample.html", here), html);
console.log(`wrote sample/table-spend-sample.html: ${s.rows.length} tables, ${snap.date}`);
