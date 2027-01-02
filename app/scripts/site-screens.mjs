/**
 * Website screenshots of the real app screens, from made-up mail (no one's real inbox).
 *
 * Reuses the renderer smoke test's stubbed preload (scripts/renderer-smoke.mjs), swaps its three test emails for a
 * few thousand generated ones from generic senders, opens one view per Chrome run and saves a PNG into
 * website/public/screens/. Light theme, 1440×900.
 *
 * Usage: node scripts/site-screens.mjs [view …]     (default: the views listed in VIEWS)
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RENDERER = path.join(ROOT, "src", "renderer");
const HARNESS = path.join(RENDERER, "__site_screens.html");
const OUT = path.join(ROOT, "website", "public", "screens");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const VIEWS = { dailypie: "dailypie", trends: "trends", galaxy: "galaxy", sunburst: "pieview", sender: "by-sender", domain: "by-domain", size: "by-size", timeline: "timeline", subscriptions: "subscriptions", contacts: "contacts", browse: "browse" };

// The smoke test's stub, with its mail swapped for ours.
const smoke = fs.readFileSync(path.join(ROOT, "scripts", "renderer-smoke.mjs"), "utf8");
const stubStart = smoke.indexOf("const STUB = `") + "const STUB = `".length;
let STUB = smoke.slice(stubStart, smoke.indexOf("\n`;", stubStart));
STUB = STUB.replace("function messagesFor(accountId) {", "function messagesFor(accountId) { if (window.__SITE_MSGS) return window.__SITE_MSGS(accountId || 'acct_1');");
STUB = STUB.replace(/\{ id: "acct_1", name: "one@example\.com"/, '{ id: "acct_1", name: "alex@example.com"');
STUB = STUB.replace("getDailyPie: function () {", "getDailyPie: function (m) { if (window.__SITE_DAILYPIE) return window.__SITE_DAILYPIE(activeAcct, (m && m.daysAgo) || 0);");
STUB = STUB.replace("getTrends: function () {", "getTrends: function (m) { if (window.__SITE_TRENDS) return window.__SITE_TRENDS(activeAcct, (m && m.days) || 7, (m && m.compare) || 'period');");

// ~2,600 emails over three years from senders people recognise as kinds of mail; read rates differ by kind.
const GENERATOR = `
window.__SITE_MSGS = function (acct) {
  var S = [
    ['notifications@github.com','GitHub',.55,90,'[repo] Pull request merged'], ['noreply@slack.com','Slack',.7,60,'New messages in #team'],
    ['calendar@google.com','Google Calendar',.8,55,'Invitation: Weekly sync'], ['no-reply@accounts.google.com','Google',.6,20,'Security alert'],
    ['team@figma.com','Figma',.5,30,'Comments on your file'], ['digest@medium.com','Medium',.04,140,'Your daily digest'],
    ['news@substack.com','Substack',.08,110,'This week in tech'], ['jobs@linkedin.com','LinkedIn',.06,160,'New jobs for you'],
    ['messages@linkedin.com','LinkedIn',.35,70,'You have a new message'], ['auto-confirm@amazon.com','Amazon',.85,75,'Your order has shipped'],
    ['digital-no-reply@amazon.com','Amazon',.3,40,'Deals picked for you'], ['receipts@uber.com','Uber',.6,45,'Your trip receipt'],
    ['no-reply@airbnb.com','Airbnb',.75,15,'Your reservation is confirmed'], ['info@netflix.com','Netflix',.2,25,'New on Netflix'],
    ['service@paypal.com','PayPal',.8,50,'You sent a payment'], ['statements@bank.example','Your bank',.9,36,'Your statement is ready'],
    ['billing@electric.example','City Power',.9,36,'Your bill is due'], ['renewals@insure.example','Car insurance',.95,6,'Your policy renews soon'],
    ['hello@notion.so','Notion',.25,30,'What is new in Notion'], ['no-reply@zoom.us','Zoom',.5,40,'Cloud recording available'],
    ['news@stripe.com','Stripe',.1,30,'Product updates'], ['newsletter@nytimes.com','The New York Times',.05,180,'The Morning'],
    ['offers@booking.com','Booking.com',.1,60,'Deals for your next trip'], ['support@dropbox.com','Dropbox',.4,20,'Your storage is almost full'],
    ['priya@work.example','Priya Shah',.97,120,'Q1 planning'], ['sam@work.example','Sam Lee',.95,90,'Re: Design review'],
    ['hr@work.example','People Team',.85,30,'Benefits enrollment'], ['it@work.example','IT Helpdesk',.6,25,'Scheduled maintenance'],
    ['mom@family.example','Mom',.99,40,'Photos from the weekend'], ['school@family.example','School office',.9,30,'Newsletter and dates'],
    ['events@meetup.com','Meetup',.15,50,'New events near you'], ['updates@spotify.com','Spotify',.1,30,'Your year in music'],
  ];
  var out = [], n = 0, now = Date.now(), DAY = 864e5;
  var seed = 11; function r() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
  var M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  S.forEach(function (s) {
    for (var k = 0; k < s[3]; k++) {
      var age = Math.floor(Math.pow(r(), 1.3) * 1095), d = new Date(now - age * DAY - r() * DAY);
      n++;
      out.push({ id: acct + '-' + n, messageId: 'm' + n, subject: s[4], author: s[1] + ' <' + s[0] + '>', senderName: s[1], senderEmail: s[0],
        domain: s[0].split('@')[1], date: d.toISOString(), year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, monthName: M[d.getUTCMonth()],
        read: r() < s[2], flagged: false, folder: 'INBOX', folderType: 'inbox', account: acct, accountId: acct, tags: [],
        size: Math.floor(8000 + r() * (s[2] < .2 ? 120000 : 60000) + (r() < .04 ? 4e6 : 0)), addressed: s[0].indexOf('work.example') > 0 ? 'to' : 'other',
        listMail: s[2] < .3 ? 1 : 0, body_preview: '' });
    }
  });
  // today's mail: two priority senders, two first-time senders, the usual traffic
  var day0 = new Date(); day0.setHours(0, 0, 0, 0);
  var TODAY = [['priya@work.example','Priya Shah','Q1 hiring plan — can you send it by Friday?',false], ['mom@family.example','Mom','Dinner on Sunday?',true],
    ['hello@fitlab.example','FitLab','Welcome to FitLab — your first class is booked',false], ['recruiter@talent.example','Talent Partners','Senior engineer role at a fintech',false],
    ['auto-confirm@amazon.com','Amazon','Your order has shipped',true], ['notifications@github.com','GitHub','[repo] Review requested',false],
    ['noreply@slack.com','Slack','New messages in #team',true], ['renewals@insure.example','Car insurance','Your policy renews on Jan 12',false],
    ['digest@medium.com','Medium','Your daily digest',false], ['jobs@linkedin.com','LinkedIn','New jobs for you',false],
    ['calendar@google.com','Google Calendar','Invitation: Design review',true], ['service@paypal.com','PayPal','You sent a payment',true],
    ['news@substack.com','Substack','This week in tech',false], ['sam@work.example','Sam Lee','Re: Design review',true]];
  var span = Math.max(Date.now() - day0.getTime(), 3600e3);
  TODAY.forEach(function (t, i) {
    var d = new Date(day0.getTime() + span * (i + 0.5) / TODAY.length); n++;
    out.push({ id: acct + '-' + n, messageId: 'm' + n, subject: t[2], author: t[1] + ' <' + t[0] + '>', senderName: t[1], senderEmail: t[0], domain: t[0].split('@')[1],
      date: d.toISOString(), year: d.getFullYear(), month: d.getMonth() + 1, monthName: M[d.getMonth()], read: t[3], flagged: false, folder: 'INBOX', folderType: 'inbox',
      account: acct, accountId: acct, tags: [], size: 24000, addressed: 'to', listMail: 0, body_preview: '' });
  });
  return out;
};

// DailyPie and Trends are counted in the main process — the same counting, here, over the made-up mail
// (src/main/analytics/dailypie.ts computeDailyPie / computeTrends).
(function () {
  var PRIORITY = ['priya@work.example', 'mom@family.example'];
  function dayStart(t, back) { var d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - back); return d.getTime(); }
  function facts(acct) {
    return window.__SITE_MSGS(acct).map(function (m) { return { id: m.id, senderEmail: m.senderEmail, senderName: m.senderName, domain: m.domain,
      subject: m.subject, time: Date.parse(m.date), read: m.read, size: m.size, listMail: m.listMail, addressed: m.addressed }; });
  }
  function firstSeen(all) { var f = {}; all.forEach(function (m) { if (!(m.senderEmail in f) || m.time < f[m.senderEmail]) f[m.senderEmail] = m.time; }); return f; }
  window.__SITE_DAILYPIE = function (acct, daysAgo) {
    var all = facts(acct), seen = firstSeen(all), now = Date.now(), from = dayStart(now, daysAgo || 0), to = dayStart(now, (daysAgo || 0) - 1);
    var today = all.filter(function (m) { return m.time >= from && m.time < to; }).sort(function (a, b) { return b.time - a.time; });
    var isP = function (m) { return PRIORITY.indexOf(m.senderEmail) >= 0; };
    var isNew = function (m) { var t = seen[m.senderEmail]; return t >= from && t < to; };
    var priority = today.filter(isP).concat(all.filter(function (m) { return isP(m) && !m.read && m.time < from; }).slice(0, 3));
    var newSenders = today.filter(function (m) { return isNew(m) && !isP(m); });
    var others = today.filter(function (m) { return !isNew(m) && !isP(m); });
    var groups = {}; others.forEach(function (m) { var g = groups[m.senderEmail] || (groups[m.senderEmail] = { senderEmail: m.senderEmail, senderName: m.senderName, count: 0, unread: 0, ids: [] }); g.count++; if (!m.read) g.unread++; g.ids.push(m.id); });
    var doms = {}; today.forEach(function (m) { var d = doms[m.domain] || (doms[m.domain] = {}); d[m.senderEmail] = (d[m.senderEmail] || 0) + 1; });
    return { day: { from: from, to: to },
      stats: { total: today.length, unread: today.filter(function (m) { return !m.read; }).length, newSenders: newSenders.length, priority: priority.length, others: others.length },
      today: today, priority: priority, newSenders: newSenders,
      otherGroups: Object.keys(groups).map(function (k) { return groups[k]; }).sort(function (a, b) { return b.count - a.count; }),
      byDomain: Object.keys(doms).map(function (d) { var s = doms[d]; return { domain: d, count: Object.keys(s).reduce(function (n, k) { return n + s[k]; }, 0),
        senders: Object.keys(s).map(function (k) { return { senderEmail: k, count: s[k] }; }) }; }).sort(function (a, b) { return b.count - a.count; }),
      prioritySenders: PRIORITY };
  };
  window.__SITE_TRENDS = function (acct, days, compare) {
    var all = facts(acct), seen = firstSeen(all), now = Date.now();
    var cur = [dayStart(now, days - 1), dayStart(now, -1)];
    var prev = compare === 'month' ? [cur[0] - 30 * 864e5, cur[1] - 30 * 864e5] : [dayStart(now, 2 * days - 1), cur[0]];
    var inR = function (r) { return all.filter(function (m) { return m.time >= r[0] && m.time < r[1]; }); };
    var sum = function (l, r) { var s = {}; l.forEach(function (m) { s[m.senderEmail] = 1; });
      return { total: l.length, unread: l.filter(function (m) { return !m.read; }).length, senders: Object.keys(s).length,
        newSenders: Object.keys(s).filter(function (e) { return seen[e] >= r[0]; }).length }; };
    var perDay = function (l, from) { return Array.from({ length: days }, function (_, i) { var a = dayStart(from, -i), b = dayStart(from, -i - 1); return l.filter(function (m) { return m.time >= a && m.time < b; }).length; }); };
    var cl = inR(cur), pl = inR(prev), by = function (l) { var o = {}; l.forEach(function (m) { o[m.senderEmail] = (o[m.senderEmail] || 0) + 1; }); return o; };
    var cb = by(cl), pb = by(pl);
    return { ranges: { current: cur, previous: prev }, current: sum(cl, cur), previous: sum(pl, prev),
      days: Array.from({ length: days }, function (_, i) { return dayStart(cur[0], -i); }), currentPerDay: perDay(cl, cur[0]), previousPerDay: perDay(pl, prev[0]),
      topSenders: Object.keys(cb).sort(function (a, b) { return cb[b] - cb[a]; }).slice(0, 8).map(function (e) { return { email: e, current: cb[e], previous: pb[e] || 0 }; }) };
  };
})();
try { localStorage.setItem('mail-audit-theme', 'light'); } catch (e) {}
`;

// Open the account, wait for the scan, then the view named in ?view=.
const DRIVER = `
(async function () {
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  async function until(fn, t) { var t0 = Date.now(); while (Date.now() - t0 < t) { var v = fn(); if (v) return v; await wait(50); } return null; }
  var card = await until(function () { return document.querySelector('.account-list-card'); }, 8000);
  if (card) card.click();
  await until(function () { var el = document.getElementById('statsBar'); return el && el.style.display === 'flex'; }, 15000);
  // icons-only sidebar: more of the screenshot is the view itself
  var toggle = document.getElementById('sidebarToggleBtn');
  if (toggle && !document.body.classList.contains('sidebar-collapsed')) toggle.click();
  await wait(1500);
  var view = new URLSearchParams(location.search).get('view');
  var tab = document.querySelector('.tab[data-view="' + view + '"]');
  if (tab) { tab.style.display = ''; tab.click(); }
  await wait(8000);
  document.documentElement.setAttribute('data-site-ready', view);
})();
`;

let html = fs.readFileSync(path.join(RENDERER, "index.html"), "utf8");
html = html.replace(/<script src="([^"]+)"><\/script>/g, '<script src="public/$1"></script>');
html = html.replace(/<script src="public\/shell\.js"><\/script>/, `<script>${GENERATOR}</script>\n  <script>${STUB}</script>\n  <script src="public/shell.js"></script>`);
html = html.replace(/<\/body>/, `  <script>${DRIVER}</script>\n  </body>`);
fs.writeFileSync(HARNESS, html);

fs.mkdirSync(OUT, { recursive: true });
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(VIEWS);
try {
  for (const view of wanted) {
    const file = path.join(OUT, `${VIEWS[view] ?? view}.png`);
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-screens-"));
    execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--allow-file-access-from-files",
      `--user-data-dir=${profile}`, "--window-size=1440,900", "--force-device-scale-factor=2", "--virtual-time-budget=30000",
      `--screenshot=${file}`, `file://${HARNESS}?view=${view}`], { stdio: "ignore", timeout: 120000 });
    fs.rmSync(profile, { recursive: true, force: true });
    console.log(`saved ${path.relative(ROOT, file)}`);
  }
} finally {
  fs.rmSync(HARNESS, { force: true });
}
