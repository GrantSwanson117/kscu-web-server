/**
 * KSCU Web Director tool.
 *
 * One page for the quarterly chores:
 *   1. Connect the Programming Director's schedule sheet (once a quarter).
 *   2. kscu.org then follows that sheet by itself: every 10 minutes this checks the
 *      "Detailed schedule" tab and, if anything changed, sends it to the station server
 *      (POST https://kscuapi.org/schedule/sync). Problems stop it from publishing and
 *      get emailed to you; the last good schedule stays live.
 *   3. Email every show its welcome note, with a show card.
 *
 * Setup and the secret key: see README.md next to this file.
 * Only the schedule columns (day, time slot, show, DJ name, email, name) and the show
 * description ever leave the sheet. Card numbers, student IDs etc. are never read.
 */

const SERVER = 'https://kscuapi.org';
const SYNC_EVERY_MINUTES = 10;
const PROPS = PropertiesService.getScriptProperties();

/**
 * A plain-words error that keeps Google's or the server's own message after "Details:",
 * so the page shows exactly what went wrong and it can be looked up.
 */
function withDetails(message, e) {
  const raw = String((e && e.message) || e || '').trim();
  const hint = /permissions are not sufficient|authoriz/i.test(raw)
    ? ' Google needs your OK for this tool\'s permissions: open the Apps Script project, pick askForPermissions in the bar at the top, click Run, and allow it.'
    : '';
  return new Error(message + hint + (raw ? ' Details: ' + raw.slice(0, 400) : ''));
}

/**
 * Run this from the Apps Script editor if the page says Google needs your OK. Google asks for
 * new permissions one at a time and won't ask again by itself after the code adds one.
 */
function askForPermissions() {
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  console.log('All permissions are allowed. You can close this and use the tool.');
}

// ---------- page ----------

function doGet() {
  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle('KSCU Web Director')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function getState() {
  const sheetId = PROPS.getProperty('SHEET_ID');
  let sheet = null;
  if (sheetId) {
    try {
      const ss = SpreadsheetApp.openById(sheetId);
      sheet = { id: sheetId, name: ss.getName(), url: ss.getUrl(), tab: PROPS.getProperty('SHEET_TAB') };
    } catch (e) {
      sheet = { id: sheetId, error: withDetails("Can't open the connected sheet anymore. Was it moved, or did your access change?", e).message };
    }
  }
  return {
    keySet: !!PROPS.getProperty('SCHEDULE_SYNC_KEY'),
    sheet: sheet,
    paused: PROPS.getProperty('PAUSED') === 'true',
    autoSyncOn: ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'autoSync'),
    lastSync: JSON.parse(PROPS.getProperty('LAST_SYNC') || 'null'),
    lastRun: PROPS.getProperty('LAST_RUN'),
    lastFailure: PROPS.getProperty('LAST_FAILURE'),
    live: liveStatus(),
    email: getEmailSettings(),
    emailsSentAt: PROPS.getProperty('EMAILS_SENT_AT_' + (sheetId || '')),
    mailQuota: MailApp.getRemainingDailyQuota(),
  };
}

/** What kscu.org is showing right now, from the station server. */
function liveStatus() {
  const key = PROPS.getProperty('SCHEDULE_SYNC_KEY');
  if (!key) return null;
  try {
    const res = UrlFetchApp.fetch(SERVER + '/schedule/sync', { headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true });
    return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : { error: res.getResponseCode() };
  } catch (e) {
    return { error: 'unreachable: ' + String(e && e.message || e).slice(0, 200) };
  }
}

// ---------- 1. connect ----------

function connectSheet(urlOrId) {
  if (!PROPS.getProperty('SCHEDULE_SYNC_KEY')) throw new Error("Add the secret key first: the secret key isn't set yet. See the setup guide, step 'The secret key'.");
  const id = (String(urlOrId).match(/\/d\/([a-zA-Z0-9_-]{20,})/) || [])[1] || String(urlOrId).trim();
  let ss;
  try {
    ss = SpreadsheetApp.openById(id);
  } catch (e) {
    throw withDetails("Couldn't open that sheet. Paste the full link, and check you can open it yourself.", e);
  }
  const tab = findScheduleTab(ss);
  if (!tab) throw new Error('No tab in "' + ss.getName() + '" has Day, Timeslot, Show Title, Email, Name and DJ Name columns.');
  const before = { SHEET_ID: PROPS.getProperty('SHEET_ID'), SHEET_TAB: PROPS.getProperty('SHEET_TAB') };
  PROPS.setProperties({ SHEET_ID: id, SHEET_TAB: tab.getName(), PAUSED: 'false' });
  let report;
  try {
    report = checkNow(); // proves the key and the server work before the timer starts
  } catch (e) {
    Object.keys(before).forEach(k => before[k] ? PROPS.setProperty(k, before[k]) : PROPS.deleteProperty(k));
    throw e;
  }
  PROPS.deleteProperty('LAST_SENT_HASH');
  PROPS.deleteProperty('LAST_ALERT_HASH');
  ensureTrigger();
  return { state: getState(), report: report };
}

function disconnectSheet() {
  ['SHEET_ID', 'SHEET_TAB', 'LAST_SENT_HASH', 'LAST_ALERT_HASH'].forEach(k => PROPS.deleteProperty(k));
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'autoSync').forEach(t => ScriptApp.deleteTrigger(t));
  return getState();
}

function setPaused(paused) {
  PROPS.setProperty('PAUSED', paused ? 'true' : 'false');
  if (!paused) ensureTrigger();
  return getState();
}

function ensureTrigger() {
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'autoSync')) {
    ScriptApp.newTrigger('autoSync').timeBased().everyMinutes(SYNC_EVERY_MINUTES).create();
  }
}

// ---------- reading the sheet ----------

const HEADERS = {
  day: ['day'],
  timeslot: ['timeslot', 'time slot', 'time', 'showtime', 'show time'],
  show_title: ['show title', 'show name', 'show'],
  dj_name: ['dj name', 'dj'],
  email: ['email', 'email address'],
  name: ['name', 'full name', 'host name'],
};

function headerKey(text) {
  return String(text).toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
}

function columnMap(headerRow) {
  const keys = headerRow.map(headerKey);
  const map = {};
  Object.keys(HEADERS).forEach(field => {
    const i = keys.findIndex(k => HEADERS[field].indexOf(k) !== -1);
    if (i !== -1) map[field] = i;
  });
  return Object.keys(map).length === Object.keys(HEADERS).length ? map : null;
}

function findScheduleTab(ss) {
  const tabs = ss.getSheets();
  const named = tabs.filter(t => /detailed\s*schedule/i.test(t.getName()));
  return named.concat(tabs).find(t => t.getLastRow() > 1 && columnMap(t.getRange(1, 1, 1, t.getLastColumn()).getValues()[0]));
}

/** Show descriptions from the application tabs, by email (only the email and description columns). */
function descriptionsByEmail(ss) {
  const found = {};
  ss.getSheets().forEach(t => {
    if (t.getLastRow() < 2) return;
    const head = t.getRange(1, 1, 1, t.getLastColumn()).getValues()[0].map(headerKey);
    const e = head.findIndex(h => h === 'email' || h === 'email address');
    const d = head.findIndex(h => h === 'show description');
    if (e === -1 || d === -1) return;
    // only these two columns are read: the application tabs also hold card and ID numbers
    const n = t.getLastRow() - 1;
    const emails = t.getRange(2, e + 1, n, 1).getDisplayValues();
    const descs = t.getRange(2, d + 1, n, 1).getDisplayValues();
    emails.forEach((r, i) => {
      const email = String(r[0]).trim().toLowerCase();
      if (email && descs[i][0]) found[email] = String(descs[i][0]).trim();
    });
  });
  return found;
}

function readRows() {
  const id = PROPS.getProperty('SHEET_ID');
  if (!id) throw new Error('Connect the schedule sheet first.');
  const ss = SpreadsheetApp.openById(id);
  const tab = ss.getSheetByName(PROPS.getProperty('SHEET_TAB')) || findScheduleTab(ss);
  if (!tab) throw new Error("The schedule tab is gone. Connect the sheet again.");
  const values = tab.getDataRange().getDisplayValues();
  const map = columnMap(values[0]);
  if (!map) throw new Error('The schedule tab lost one of its columns (Day, Timeslot, Show Title, Email, Name, DJ Name).');
  const descriptions = descriptionsByEmail(ss);
  // Only the six schedule columns are read from each row, cut to the lengths the server
  // takes, and blank rows are left out (sheets often carry hundreds of them).
  const LIMITS = { day: 20, timeslot: 60, show_title: 200, dj_name: 200, email: 200, name: 200 };
  const rows = [];
  values.slice(1).forEach((r, i) => {
    const row = { row: i + 2 };
    Object.keys(map).forEach(f => row[f] = String(r[map[f]] == null ? '' : r[map[f]]).trim().slice(0, LIMITS[f]));
    if (!row.show_title && !row.day && !row.timeslot && !row.email) return;
    row.description = (descriptions[row.email.toLowerCase()] || '').slice(0, 2000);
    rows.push(row);
  });
  if (rows.length > 1000) throw new Error('The schedule tab has ' + rows.length + ' filled rows, more than the 1,000 this can send. Is the right tab connected?');
  return { rows: rows, source: ss.getName() + ' / ' + tab.getName() };
}

// ---------- 2. sync ----------

function callServer(rows, source, dryRun) {
  const key = PROPS.getProperty('SCHEDULE_SYNC_KEY');
  if (!key) throw new Error('The secret key isn\'t set yet. Add SCHEDULE_SYNC_KEY in Project Settings > Script properties.');
  let res;
  try {
    res = UrlFetchApp.fetch(SERVER + '/schedule/sync', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + key },
      payload: JSON.stringify({ rows: rows, dry_run: dryRun, source: String(source).slice(0, 300) }),
      muteHttpExceptions: true,
    });
  } catch (e) {
    throw withDetails("Couldn't reach the station server (kscuapi.org). It may be restarting or down. kscu.org keeps its current schedule.", e);
  }
  const code = res.getResponseCode();
  if (code === 401) throw new Error("The station server didn't accept the secret key. Check SCHEDULE_SYNC_KEY is the same in Script properties and in the server's .env file.");
  if (code === 503) throw new Error("The station server doesn't have SCHEDULE_SYNC_KEY in its .env file yet, or wasn't restarted after it was added.");
  if (code === 422) throw new Error('The station server turned down the sheet as too large or oddly formatted. Check the right tab is connected. Details: ' + res.getContentText().slice(0, 300));
  if (code >= 500) throw new Error('The station server had a problem (' + code + '). kscu.org keeps its current schedule. Try again in a few minutes. Details: ' + res.getContentText().slice(0, 300));
  if (code !== 200) throw new Error('The station server answered ' + code + ': ' + res.getContentText().slice(0, 300));
  try {
    return JSON.parse(res.getContentText());
  } catch (e) {
    throw new Error('The station server sent back something unexpected. Is kscuapi.org pointing at the right server? Details: ' + res.getContentText().slice(0, 200));
  }
}

function rememberSync(report, how) {
  PROPS.setProperty('LAST_SYNC', JSON.stringify({
    at: new Date().toISOString(), how: how, published: report.published, unchanged: report.unchanged,
    errors: report.errors.length, warnings: report.warnings.length, shows: report.shows,
  }));
}

/** Checks the sheet without publishing. */
function checkNow() {
  const data = readRows();
  return callServer(data.rows, data.source, true);
}

/** Checks and, if nothing's wrong, publishes right away. */
function publishNow() {
  const data = readRows();
  const report = callServer(data.rows, data.source, false);
  rememberSync(report, 'by hand');
  if (!report.errors.length) PROPS.setProperty('LAST_SENT_HASH', rowsHash(data.rows));
  return report;
}

function rowsHash(rows) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(rows));
  return Utilities.base64Encode(bytes);
}

/** Runs every 10 minutes. */
function autoSync() {
  if (PROPS.getProperty('PAUSED') === 'true' || !PROPS.getProperty('SHEET_ID')) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  PROPS.setProperty('LAST_RUN', new Date().toISOString()); // the page warns if this goes stale
  try {
    const data = readRows();
    const hash = rowsHash(data.rows);
    if (hash === PROPS.getProperty('LAST_SENT_HASH')) { // nothing changed on the sheet
      PROPS.deleteProperty('LAST_FAILURE'); // and it's readable again
      return;
    }
    const report = callServer(data.rows, data.source, false);
    rememberSync(report, 'automatically');
    PROPS.deleteProperty('LAST_FAILURE');
    if (!report.errors.length) {
      PROPS.setProperty('LAST_SENT_HASH', hash);
      PROPS.deleteProperty('LAST_ALERT_HASH');
      return;
    }
    // tell the web director once per set of problems, not every 10 minutes
    const alertHash = rowsHash(report.errors);
    if (alertHash === PROPS.getProperty('LAST_ALERT_HASH')) return;
    PROPS.setProperty('LAST_ALERT_HASH', alertHash);
    MailApp.sendEmail({
      to: Session.getEffectiveUser().getEmail(),
      subject: 'KSCU schedule: ' + report.errors.length + ' problem' + (report.errors.length === 1 ? '' : 's') + ' to fix before it can go live',
      body: 'The schedule sheet changed, but it wasn\'t published because:\n\n- ' + report.errors.join('\n- ') +
        '\n\nThe last good schedule is still live on kscu.org. Once the sheet is fixed it publishes by itself within ' +
        SYNC_EVERY_MINUTES + ' minutes.\n\nSheet: ' + SpreadsheetApp.openById(PROPS.getProperty('SHEET_ID')).getUrl(),
    });
  } catch (e) {
    // Lost access to the sheet, a wrong key, the server down: say so once, not every 10 minutes.
    console.error(e);
    const message = String(e && e.message || e);
    if (PROPS.getProperty('LAST_FAILURE') !== message) {
      PROPS.setProperty('LAST_FAILURE', message);
      MailApp.sendEmail({
        to: Session.getEffectiveUser().getEmail(),
        subject: 'KSCU schedule: automatic updates are stuck',
        body: 'The Web Director tool couldn\'t update kscu.org from the schedule sheet:\n\n' + message +
          '\n\nkscu.org keeps showing the last schedule that went live. It tries again every ' + SYNC_EVERY_MINUTES +
          ' minutes, and you\'ll get another email only if the problem changes. Open the tool for details.',
      });
    }
  } finally {
    lock.releaseLock();
  }
}

// ---------- 3. DJ emails ----------

const EMAIL_DEFAULTS = {
  myName: '',
  subject: 'Your KSCU show this quarter: {show}',
  firstWeek: '',
  message: 'Hi {first_names},\n\nWelcome to KSCU this quarter! Here\'s your show. Please check the day and time, and reply to this email if anything looks wrong.\n\nA few reminders:\n- Arrive 5 minutes early so the handover is smooth.\n- If you can\'t make a show, find a fill-in and let us know ahead of time.\n- Every show is recorded, and the recording is emailed to you afterward. Download it within 7 days.',
  signoff: 'See you on the air,\n{me_name}\nKSCU 103.3 FM, Web Director',
};

function getEmailSettings() {
  const saved = JSON.parse(PROPS.getProperty('EMAIL_SETTINGS') || '{}');
  return Object.assign({}, EMAIL_DEFAULTS, saved);
}

function saveEmailSettings(settings) {
  const keep = getEmailSettings();
  Object.keys(EMAIL_DEFAULTS).forEach(k => { if (settings && settings[k] !== undefined) keep[k] = String(settings[k]).slice(0, 5000); });
  PROPS.setProperty('EMAIL_SETTINGS', JSON.stringify(keep));
  return getEmailSettings();
}

/** Puts the subject, message and sign-off back to the original wording. Keeps the name and week. */
function resetEmailText() {
  return saveEmailSettings({ subject: EMAIL_DEFAULTS.subject, message: EMAIL_DEFAULTS.message, signoff: EMAIL_DEFAULTS.signoff });
}

/**
 * The show list for previews and tests, kept for 5 minutes so the preview can follow your
 * typing without rereading the sheet each time. Sending to everyone always rereads it.
 */
function cachedShows(fresh) {
  const cache = CacheService.getScriptCache();
  const key = 'SHOWS_' + PROPS.getProperty('SHEET_ID');
  const hit = !fresh && cache.get(key);
  if (hit) return JSON.parse(hit);
  const shows = showsForEmail();
  try { cache.put(key, JSON.stringify(shows), 300); } catch (e) { /* too big to cache: fine, just slower */ }
  return shows;
}

const DAY_ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

function prettySlot(timeslot) {
  return String(timeslot).replace(/\s*-\s*/, '\u2013');
}

/**
 * One email per show, to all of its hosts. Uses the rows the station server cleaned up
 * (fill-ins and Blocked rows dropped, DJ names filled in, past-midnight shows split), so
 * the emails match what kscu.org shows. A show on more than one slot gets one email
 * listing every slot, and a past-midnight show is joined back into one slot.
 */
function showsForEmail() {
  const data = readRows();
  const report = callServer(data.rows, data.source, true);
  const shows = {};
  report.rows.forEach((r, n) => {
    const key = r.show_title.toLowerCase();
    const s = shows[key] = shows[key] || { title: r.show_title, slots: [], hosts: [], description: '', n: n };
    if (!s.slots.some(x => x.day === r.day && x.timeslot === r.timeslot)) s.slots.push({ day: r.day, timeslot: r.timeslot });
    if (r.email && !s.hosts.some(h => h.email === r.email)) s.hosts.push({ email: r.email, name: r.name, dj: r.dj_name });
    if (!s.description && r.description) s.description = r.description;
  });
  return Object.keys(shows).map(k => shows[k]).filter(s => s.hosts.length).map(s => {
    s.slots.sort((a, b) => DAY_ORDER.indexOf(a.day.toLowerCase()) - DAY_ORDER.indexOf(b.day.toLowerCase()));
    // join "Sat 11 PM-12 AM" + "Sun 12 AM-1 AM" back into "Saturdays 11:00 PM-1:00 AM"
    for (let i = 0; i < s.slots.length; i++) {
      const a = s.slots[i];
      const nextDay = DAY_ORDER[(DAY_ORDER.indexOf(a.day.toLowerCase()) + 1) % 7];
      const b = s.slots.find(x => x.day.toLowerCase() === nextDay && /^12:00 AM-/.test(x.timeslot));
      if (b && /-12:00 AM$/.test(a.timeslot)) {
        a.timeslot = a.timeslot.replace(/-12:00 AM$/, b.timeslot.replace(/^12:00 AM/, ''));
        s.slots.splice(s.slots.indexOf(b), 1);
      }
    }
    s.day = s.slots[0].day;
    s.timeslot = prettySlot(s.slots[0].timeslot);
    return s;
  }).sort((a, b) => DAY_ORDER.indexOf(a.day.toLowerCase()) - DAY_ORDER.indexOf(b.day.toLowerCase()) || a.n - b.n);
}

function firstShowDate(day, firstWeek) {
  // plain calendar math (no time zones): the first <day> on or after the start date
  const m = String(firstWeek || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const target = days.map(d => d.toLowerCase()).indexOf(String(day).toLowerCase());
  if (target === -1) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  d.setUTCDate(d.getUTCDate() + ((target - d.getUTCDay() + 7) % 7));
  return days[d.getUTCDay()] + ', ' + months[d.getUTCMonth()] + ' ' + d.getUTCDate();
}

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fill(text, show, settings) {
  const first = show.hosts.map(h => (h.name || h.dj || '').split(' ')[0]).filter(Boolean);
  const vars = {
    show: show.title,
    first_names: first.length > 1 ? first.slice(0, -1).join(', ') + ' & ' + first[first.length - 1] : (first[0] || 'there'),
    day: show.day,
    time: prettySlot(show.timeslot),
    first_show: firstShowDate(show.day, settings.firstWeek) || 'the first week of the quarter',
    me_name: settings.myName || Session.getActiveUser().getEmail().split('@')[0],
  };
  return String(text).replace(/\{(\w+)\}/g, (m, k) => vars[k] !== undefined ? vars[k] : m);
}

function emailHtml(show, settings) {
  const first = firstShowDate(show.day, settings.firstWeek);
  const djs = show.hosts.map(h => esc(h.dj || h.name) + (h.dj && h.name && h.dj !== h.name ? ' <span style="color:#94a3b8">(' + esc(h.name) + ')</span>' : '')).join('<br>');
  const para = t => esc(t).split(/\n\n+/).map(p => '<p style="margin:0 0 14px">' + p.replace(/\n/g, '<br>') + '</p>').join('');
  return '' +
    '<div style="background:#eef1f5;padding:24px 12px;font-family:Roboto,Helvetica,Arial,sans-serif;color:#0f172a">' +
    '<div style="max-width:560px;margin:0 auto">' +
    '<img src="https://kscu.org/station-kit/kscu-logo-2000-transparent.png" width="96" height="43" alt="KSCU 103.3 FM" style="display:block;margin:0 0 16px 4px;border:0">' +
    // the show card
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0f172a;border-radius:16px;overflow:hidden">' +
    '<tr><td style="padding:24px 24px 4px;font-family:\'Roboto Condensed\',Roboto,Arial,sans-serif;font-size:30px;line-height:1.15;font-weight:700;color:#f8fafc">' + esc(show.title) + '</td></tr>' +
    '<tr><td style="padding:0 24px 20px;font-family:\'IBM Plex Mono\',Menlo,monospace;font-size:14px;color:#fda4af">' +
      show.slots.map(x => esc(x.day) + 's &middot; <span style="white-space:nowrap">' + esc(prettySlot(x.timeslot)) + '</span>').join('<br>') + '</td></tr>' +
    (show.description ? '<tr><td style="padding:0 24px 20px;font-size:15px;line-height:1.5;color:#cbd5e1">' + esc(show.description) + '</td></tr>' : '') +
    '<tr><td style="padding:16px 24px 24px;border-top:1px solid #1e293b;font-size:14px;line-height:1.6;color:#f8fafc">' + djs + '</td></tr>' +
    '</table>' +
    (first ? '<p style="margin:20px 0 0;font-size:14px;color:#475569">First show <b style="color:#0f172a;font-weight:500">' + esc(first) + ', <span style="white-space:nowrap">' + esc(show.timeslot) + '</span></b></p>' : '') +
    '<div style="margin-top:20px;font-size:15px;line-height:1.55">' + para(fill(settings.message, show, settings)) + para(fill(settings.signoff, show, settings)) + '</div>' +
    '<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #d8dee7;font-size:13px;color:#475569">KSCU 103.3 FM &middot; listen live at <a href="https://kscu.org" style="color:#0f172a">kscu.org</a></p>' +
    '</div></div>';
}

function emailPlain(show, settings) {
  const first = firstShowDate(show.day, settings.firstWeek);
  return [show.title, show.slots.map(x => x.day + 's, ' + prettySlot(x.timeslot)).join('\n'),
    show.hosts.map(h => h.dj ? h.dj + ' (' + h.name + ')' : h.name).join(', '),
    show.description, first ? 'First show: ' + first : '', '',
    fill(settings.message, show, settings), '', fill(settings.signoff, show, settings)].filter(x => x !== undefined).join('\n');
}

function previewEmails(settings) {
  if (settings) saveEmailSettings(settings);
  const s = getEmailSettings();
  const shows = cachedShows(true);
  return {
    count: shows.length,
    people: shows.reduce((n, x) => n + x.hosts.length, 0),
    list: shows.map((x, i) => ({ i: i, label: x.day + ' ' + x.timeslot + ': ' + x.title })),
    first: shows.length ? { subject: fill(s.subject, shows[0], s), to: shows[0].hosts.map(h => h.email), html: emailHtml(shows[0], s) } : null,
  };
}

function previewOne(i, settings) {
  const s = settings ? saveEmailSettings(settings) : getEmailSettings();
  const show = cachedShows()[i] || cachedShows(true)[0];
  return { subject: fill(s.subject, show, s), to: show.hosts.map(h => h.email), html: emailHtml(show, s) };
}

function sendTest(i) {
  const s = getEmailSettings();
  const show = cachedShows()[i || 0];
  const me = Session.getActiveUser().getEmail();
  MailApp.sendEmail({ to: me, subject: '[TEST] ' + fill(s.subject, show, s), htmlBody: emailHtml(show, s), body: emailPlain(show, s) });
  return 'Sent a test of "' + show.title + '" to ' + me + '.';
}

function sendAll(confirmCount, force) {
  const sheetId = PROPS.getProperty('SHEET_ID');
  const sentKey = 'EMAILS_SENT_AT_' + sheetId;
  if (PROPS.getProperty(sentKey) && !force) {
    throw new Error('These emails already went out on ' + PROPS.getProperty(sentKey) + '. Use "Send again" if you really mean to.');
  }
  const s = getEmailSettings();
  const shows = showsForEmail();
  if (shows.length !== confirmCount) throw new Error('The schedule changed since you previewed it. Preview again first.');
  if (MailApp.getRemainingDailyQuota() < shows.length) throw new Error('Gmail only lets you send ' + MailApp.getRemainingDailyQuota() + ' more emails today.');
  shows.forEach(show => {
    MailApp.sendEmail({
      to: show.hosts.map(h => h.email).join(','),
      subject: fill(s.subject, show, s), htmlBody: emailHtml(show, s), body: emailPlain(show, s),
      name: 'KSCU 103.3 FM',
    });
  });
  PROPS.setProperty(sentKey, Utilities.formatDate(new Date(), 'America/Los_Angeles', 'MMM d, h:mm a'));
  return 'Sent ' + shows.length + ' emails.';
}
