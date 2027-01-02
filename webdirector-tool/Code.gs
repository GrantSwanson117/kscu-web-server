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
const SPOTIFY_ALSO_EMAIL = 'tech@kscu.org';   // Spotify reminders go here as well as to whoever runs the tool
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
    spotify: spotifyStatus(),
    email: getEmailSettings(),
    wording: getWordingSlot(),
    format: EMAIL_FORMAT,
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

/**
 * Whether kscu.org is still signed in to the station's Spotify account (it shows the songs).
 * Since July 2026 Spotify ends every sign-in after six months, so someone has to sign in again
 * twice a year. The server counts down; this page shows a Reconnect Spotify button.
 */
function spotifyStatus() {
  const key = PROPS.getProperty('SCHEDULE_SYNC_KEY');
  if (!key) return null;
  try {
    const res = UrlFetchApp.fetch(SERVER + '/spotify/status', { headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true });
    return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : { error: res.getResponseCode() };
  } catch (e) {
    return { error: 'unreachable: ' + String(e && e.message || e).slice(0, 200) };
  }
}

/** From the 10-minute timer, a few times a day: email once two weeks out, once three days out, and once if it ran out. */
function remindSpotify() {
  const last = Number(PROPS.getProperty('SPOTIFY_CHECKED_AT') || 0);
  if (Date.now() - last < 6 * 60 * 60 * 1000) return;
  PROPS.setProperty('SPOTIFY_CHECKED_AT', String(Date.now()));
  const sp = spotifyStatus();
  if (!sp || sp.error) return;   // server unreachable: the schedule check already says so
  const stage = !sp.connected ? 'out' : sp.days_left !== null && sp.days_left <= 3 ? '3' : sp.days_left !== null && sp.days_left <= 14 ? '14' : '';
  const sent = stage + ':' + (sp.authorized_at || '');
  if (!stage || PROPS.getProperty('SPOTIFY_REMINDED') === sent) return;
  PROPS.setProperty('SPOTIFY_REMINDED', sent);
  const due = sp.expires_at ? new Date(sp.expires_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : '';
  MailApp.sendEmail({
    to: Session.getEffectiveUser().getEmail() + ',' + SPOTIFY_ALSO_EMAIL,
    subject: stage === 'out' ? 'KSCU: kscu.org lost its Spotify sign-in' : 'KSCU: sign in to Spotify again by ' + due,
    body: (stage === 'out'
      ? 'kscu.org can\'t show what\'s playing until someone signs in to the station\'s Spotify account again. Spotify ends every sign-in after six months.'
      : 'Spotify ends every sign-in after six months, and kscu.org\'s runs out on ' + due + '. After that the site stops showing what\'s playing.') +
      '\n\nTo fix it (about a minute): open the Web Director tool, click Reconnect Spotify, and sign in with the station\'s Spotify account' +
      (sp.account ? ' (' + sp.account + ')' : '') + '.\n\n' + ScriptApp.getService().getUrl(),
  });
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
  try { remindSpotify(); } catch (e) { console.error(e); }   // never let this stop the schedule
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

// The words are yours to change on the page; the look (letterhead, colours, type, the show card,
// the two section headings and the sign-off) is fixed here. Text may use **bold**, and the two
// lists are one bullet per line. {fields} are filled in for each show.
const EMAIL_DEFAULTS = {
  myName: '',
  role: 'Web Director',
  sigEmail: '',
  phone: '',
  firstWeek: '',
  weeks: '10',
  subject: 'Your KSCU show: {show}, {day}s {time}',
  preheader: 'You\'re on the {quarter} schedule. Here\'s your time and what happens before your first show.',
  intro: 'Hi {first_names},\n\nCongratulations, you made the {quarter} schedule! We can\'t wait to hear you on 103.3.\n\nHere\'s your show:',
  firstShow: [
    'You\'ll do a **training session in the studio** before you go on air. Someone from the station walks you through the board, the mics and logging your playlist, and it\'s a lot more fun than it sounds. We\'ll email you to set up a time.',
    'Watch your inbox over the next week for **studio card access**. If you weren\'t a DJ last quarter, your card has to be set up again.',
    'New DJs sign the **Volunteer Agreement** at training, so there\'s nothing to do ahead of time.',
    'Please **make every show in your first three weeks**. There\'s a waitlist of people hoping for a slot, so those early shows count.',
  ].join('\n'),
  reminders: [
    'Try to get to the studio **about five minutes early** so the handover from the show before yours goes smoothly.',
    'If you can\'t make it one week, **find someone to fill in** and give us a heads-up before the show.',
    'We record every show and email you the file afterward. It\'s only up for **7 days**, so download it if you want to keep it.',
  ].join('\n'),
  closing: 'Honestly, the station only works because DJs like you show up every week, so thank you for being part of it. If your time slot doesn\'t work or anything here looks off, just reply to this email and we\'ll figure it out.',
};
const EMAIL_TEXT_KEYS = ['subject', 'preheader', 'intro', 'firstShow', 'reminders', 'closing'];

function getEmailSettings() {
  const saved = JSON.parse(PROPS.getProperty('EMAIL_SETTINGS') || '{}');
  const s = {};
  // settings saved by the old one-box email (message, signoff) are left behind
  Object.keys(EMAIL_DEFAULTS).forEach(k => { s[k] = saved[k] !== undefined ? saved[k] : EMAIL_DEFAULTS[k]; });
  return s;
}

function saveEmailSettings(settings) {
  const keep = getEmailSettings();
  Object.keys(EMAIL_DEFAULTS).forEach(k => { if (settings && settings[k] !== undefined) keep[k] = String(settings[k]).slice(0, 5000); });
  PROPS.setProperty('EMAIL_SETTINGS', JSON.stringify(keep));
  return getEmailSettings();
}

/** Puts the words back to the original wording. Keeps the dates and the signature. */
function resetEmailText() {
  const back = {};
  EMAIL_TEXT_KEYS.forEach(k => { back[k] = EMAIL_DEFAULTS[k]; });
  return saveEmailSettings(back);
}

/**
 * One saved copy of the wording. What you type is the draft, kept as you go.
 * "Save wording" copies the draft into this slot (replacing what was there),
 * and "Go back to saved" copies the slot back over the draft.
 * Until the first save the slot holds the wording as it was when the slot was made.
 */
function getWordingSlot() {
  let saved = JSON.parse(PROPS.getProperty('EMAIL_WORDING_SLOT') || 'null');
  if (!saved) { // first time: the wording as it is now becomes the saved copy
    const s = getEmailSettings();
    saved = { savedAt: null };
    EMAIL_TEXT_KEYS.forEach(k => { saved[k] = s[k]; });
    PROPS.setProperty('EMAIL_WORDING_SLOT', JSON.stringify(saved));
  }
  const text = {};
  EMAIL_TEXT_KEYS.forEach(k => { text[k] = saved && saved[k] !== undefined ? saved[k] : EMAIL_DEFAULTS[k]; });
  return { text: text, savedAt: saved ? saved.savedAt || null : null };
}
function saveWordingSlot(settings) {
  const s = saveEmailSettings(settings);
  const slot = { savedAt: Utilities.formatDate(new Date(), 'America/Los_Angeles', 'MMM d, h:mm a') };
  EMAIL_TEXT_KEYS.forEach(k => { slot[k] = s[k]; });
  PROPS.setProperty('EMAIL_WORDING_SLOT', JSON.stringify(slot));
  return getWordingSlot();
}
function restoreWordingSlot() {
  return saveEmailSettings(getWordingSlot().text);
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
 * Two slots are the same show only if both the title and the hosts match, so two
 * different shows that happen to share a name ("After Hours") each get their own email.
 */
function showsForEmail() {
  const data = readRows();
  const report = callServer(data.rows, data.source, true);
  // first each slot with its hosts, then slots with the same title and the same hosts become one show
  const slots = {};
  report.rows.forEach((r, n) => {
    const key = [r.show_title.toLowerCase(), r.day, r.timeslot].join('|');
    const x = slots[key] = slots[key] || { title: r.show_title, day: r.day, timeslot: r.timeslot, hosts: [], description: '', n: n };
    if (r.email && !x.hosts.some(h => h.email === r.email)) x.hosts.push({ email: r.email, name: r.name, dj: r.dj_name });
    if (!x.description && r.description) x.description = r.description;
  });
  const shows = {};
  Object.keys(slots).map(k => slots[k]).forEach(x => {
    const key = x.title.toLowerCase() + '|' + x.hosts.map(h => h.email.toLowerCase()).sort().join(',');
    const s = shows[key] = shows[key] || { title: x.title, slots: [], hosts: x.hosts, description: '', n: x.n };
    s.slots.push({ day: x.day, timeslot: x.timeslot });
    if (!s.description && x.description) s.description = x.description;
    s.n = Math.min(s.n, x.n);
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

/** "Winter 2027" from the first week of shows (SCU's quarters start in Jan, late Mar, Jun and Sep). */
function quarterName(firstWeek) {
  const m = String(firstWeek || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const mo = +m[2];
  return (mo <= 2 ? 'Winter' : mo <= 5 ? 'Spring' : mo <= 8 ? 'Summer' : 'Fall') + ' ' + m[1];
}

function weeksOf(settings) {
  const n = parseInt(settings.weeks, 10);
  return n >= 1 && n <= 12 ? n : 10;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fill(text, show, settings) {
  const first = show.hosts.map(h => (h.name || h.dj || '').split(' ')[0]).filter(Boolean);
  const vars = {
    show: show.title,
    first_names: first.length > 1 ? first.slice(0, -1).join(', ') + ' & ' + first[first.length - 1] : (first[0] || 'there'),
    day: show.day,
    time: prettySlot(show.timeslot),
    first_show: firstShowDate(show.day, settings.firstWeek) || 'the first week of the quarter',
    quarter: quarterName(settings.firstWeek) || 'KSCU',
    me_name: settings.myName || Session.getActiveUser().getEmail().split('@')[0],
  };
  return String(text).replace(/\{(\w+)\}/g, (m, k) => vars[k] !== undefined ? vars[k] : m);
}

// ---------- the welcome email's design ----------

const FONT = {
  display: "'Roboto Condensed','Arial Narrow','Helvetica Neue',Arial,sans-serif",
  body: "Roboto,'Helvetica Neue',Helvetica,Arial,sans-serif",
  mono: "'IBM Plex Mono',Menlo,Consolas,'Courier New',monospace",
};
// kscu.org's own colours
const C = { paper: '#EDE8E0', cream: '#FFF9EF', ink: '#111827', text: '#1F2937', muted: '#5F5A53', line: '#D9D2C7', brick: '#BF514D' };
const EMAIL_ASSETS = 'https://kscu.org/station-kit/email/';

/** Escapes the text, then turns **this** into bold. */
/**
 * Styles the editor's toolbar can put on words. The editor saves them as
 * [[b i f=georgia s=lg c=brick]]words[[/]] (any mix, never nested), and
 * **two stars** still mean bold. Keys, not raw CSS, so nothing else gets in.
 */
const EMAIL_FORMAT = {
  fonts: [
    ['roboto', 'Roboto', FONT.body, 'KSCU'],
    ['condensed', 'Roboto Condensed', FONT.display, 'KSCU'],
    ['mono', 'IBM Plex Mono', FONT.mono, 'KSCU'],
    ['arial', 'Arial', 'Arial,Helvetica,sans-serif'],
    ['verdana', 'Verdana', 'Verdana,Geneva,sans-serif'],
    ['trebuchet', 'Trebuchet MS', "'Trebuchet MS',Helvetica,sans-serif"],
    ['georgia', 'Georgia', "Georgia,'Times New Roman',serif"],
    ['times', 'Times New Roman', "'Times New Roman',Times,serif"],
    ['courier', 'Courier New', "'Courier New',Courier,monospace"],
  ],
  sizes: [['sm', 'Small', 14], ['lg', 'Large', 19], ['xl', 'Larger', 24], ['xxl', 'Huge', 32]],
  colors: [
    ['brick', 'KSCU brick', C.brick], ['gray', 'Gray', C.muted], ['red', 'Red', '#B42318'], ['gold', 'Gold', '#A15C07'],
    ['green', 'Green', '#2F6B3A'], ['blue', 'Blue', '#1D4ED8'], ['purple', 'Purple', '#6D28D9'],
  ],
};
const FORMAT_RE = /\[\[([a-z0-9 =]{1,60})\]\]([^\n]*?)\[\[\/\]\]/g;
function formatStyle(spec) {
  const pick = (list, key) => list.find(x => x[0] === key);
  const css = [];
  String(spec).split(' ').forEach(part => {
    const [k, v] = part.split('=');
    if (k === 'b') css.push('font-weight:700;color:' + C.ink);
    else if (k === 'i') css.push('font-style:italic');
    else if (k === 'f' && pick(EMAIL_FORMAT.fonts, v)) css.push('font-family:' + pick(EMAIL_FORMAT.fonts, v)[2]);
    else if (k === 's' && pick(EMAIL_FORMAT.sizes, v)) css.push('font-size:' + pick(EMAIL_FORMAT.sizes, v)[2] + 'px;line-height:1.35');
    else if (k === 'c' && pick(EMAIL_FORMAT.colors, v)) css.push('color:' + pick(EMAIL_FORMAT.colors, v)[2]);
  });
  // a colour picked on bold words wins over bold's ink
  return css.join(';').replace(/color:[^;]+;(.*color:)/, '$1');
}
function rich(text) {
  return esc(text)
    .replace(FORMAT_RE, (m, spec, inner) => { const css = formatStyle(spec); return css ? '<span style="' + css + '">' + inner + '</span>' : inner; })
    .replace(/\*\*(.+?)\*\*/g, '<b style="font-weight:600;color:' + C.ink + '">$1</b>');
}
// the same words with styles taken off, for the plain-text copy and the inbox preview line
function plainText(text) {
  return String(text).replace(FORMAT_RE, '$2').replace(/\*\*(.+?)\*\*/g, '$1');
}
function paras(text) {
  return rich(text).split(/\n\s*\n+/).filter(p => p.trim()).map(p => '<p style="margin:0 0 16px;font:400 16px/1.65 ' + FONT.body + ';color:' + C.text + '">' +
    p.replace(/\n/g, '<br>') + '</p>').join('');
}
function heading(text) {
  return '<p style="margin:36px 0 12px;font:600 18px/1.3 ' + FONT.body + ';color:' + C.ink + '">' + esc(text) + '</p>';
}
/** One bullet per line; a leading "-" or "•" someone typed is dropped. */
function bulletLines(text) {
  return String(text || '').split('\n').map(l => l.replace(/^\s*(?:[-*\u2022]\s+)?/, '').trim()).filter(Boolean);
}
function bullets(items) {
  return '<ul style="margin:0 0 8px;padding:0 0 0 20px">' + items.map(r =>
    '<li style="margin:0 0 10px;font:400 16px/1.6 ' + FONT.body + ';color:' + C.text + '">' + rich(r) + '</li>').join('') + '</ul>';
}

// ---------- calendar links: a weekly event that starts 5 minutes before the show ----------

const EARLY_MIN = 5;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** "10:00 PM" -> 1320. The sheet writes "7:00-8:00 PM", so a start without AM/PM takes the end's. */
function clockMinutes(t, meridiem) {
  const m = String(t).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m || !(m[3] || meridiem)) return null;
  return (+m[1] % 12 + (/pm/i.test(m[3] || meridiem) ? 12 : 0)) * 60 + +m[2];
}
/** Start and end of one weekly slot, as wall-clock times in California. */
function slotTimes(slot, startISO, weeks) {
  const parts = String(slot.time).split(/\s*[\u2013-]\s*/);
  const endM = String(parts[1] || '').match(/(AM|PM)\s*$/i);
  const from = clockMinutes(parts[0], endM && endM[1]), to = clockMinutes(parts[1]);
  const m = String(startISO || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const dow = WEEKDAYS.indexOf(String(slot.day).toLowerCase());
  if (from == null || to == null || !m || dow < 0) return null;
  const first = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  first.setUTCDate(first.getUTCDate() + (dow - first.getUTCDay() + 7) % 7);
  const at = mins => new Date(first.getTime() + mins * 60000).toISOString().slice(0, 16).replace(/[-:]/g, '') + '00';
  const last = new Date(first.getTime() + (weeks - 1) * 7 * 86400000);
  return { start: at(from - EARLY_MIN), end: at(to > from ? to : to + 1440), until: last.toISOString().slice(0, 10).replace(/-/g, '') + 'T235959' };
}
/** Google Calendar "add event" link for one slot, repeating weekly through the quarter. */
function googleCalendarUrl(show, slot, settings) {
  const t = slotTimes(slot, settings.firstWeek, weeksOf(settings));
  if (!t) return '';
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
    '&text=' + encodeURIComponent(show.title + ' on KSCU 103.3') +
    '&dates=' + t.start + '/' + t.end + '&ctz=America/Los_Angeles' +
    '&recur=' + encodeURIComponent('RRULE:FREQ=WEEKLY;UNTIL=' + t.until) +
    '&location=' + encodeURIComponent('KSCU 103.3 FM studio, Santa Clara University') +
    '&details=' + encodeURIComponent('Your KSCU show, ' + slot.day + 's ' + slot.time + '. This starts ' + EARLY_MIN +
      ' minutes early so you have time to get to the studio for the handover.\nhttps://kscu.org/schedule/');
}
/** Apple Calendar (and Outlook): a .ics the station server builds from the published schedule. */
function appleCalendarUrl(show, settings) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(settings.firstWeek || '')) return '';
  // days, so a show that shares its title with another one only gets its own slots
  const days = show.slots.map(s => String(s.day).toLowerCase()).filter((d, i, a) => a.indexOf(d) === i).join(',');
  return 'https://kscuapi.org/calendar.ics?show=' + encodeURIComponent(show.title) + '&from=' + settings.firstWeek + '&weeks=' + weeksOf(settings) +
    (days ? '&days=' + days : '');
}
function calendarLinks(show, settings) {
  const google = show.slots.map(s => [googleCalendarUrl(show, s, settings), 'Add to Google Calendar' + (show.slots.length > 1 ? ' (' + s.day + 's)' : '')]).filter(b => b[0]);
  const apple = appleCalendarUrl(show, settings);
  return apple ? google.concat([[apple, 'Add to Apple Calendar']]) : google;
}

/** The show as the email shows it: days capitalized, times with an en dash. */
function emailShow(show) {
  const cap = d => String(d).charAt(0).toUpperCase() + String(d).slice(1).toLowerCase();
  return { title: show.title, description: show.description, hosts: show.hosts,
    slots: show.slots.map(x => ({ day: cap(x.day), time: prettySlot(x.timeslot) })) };
}

/** The show, drawn like a cell on kscu.org/schedule with a brick outline, plus its calendar buttons. */
function showCard(show, settings) {
  const cell = 'padding-left:20px;padding-right:20px';
  const firstShow = firstShowDate(show.slots[0].day, settings.firstWeek);
  const times = show.slots.map(s => esc(s.day) + 's, ' + esc(s.time)).join('<br>');
  const hosts = show.hosts.map(h => esc(h.dj || h.name) +
    (h.dj && h.name && h.dj !== h.name ? ' <span style="color:' + C.muted + '">(' + esc(h.name) + ')</span>' : '')).join('<br>');
  const btn = b => '<a href="' + esc(b[0]) + '" style="display:inline-block;margin:0 8px 8px 0;padding:10px 16px;background:' + C.ink +
    ';color:' + C.cream + ';font:500 15px/1.2 ' + FONT.body + ';text-decoration:none">' + esc(b[1]) + '</a>';
  const links = calendarLinks(show, settings);
  const footer = (firstShow ? '<div style="font:500 14px/1.5 ' + FONT.mono + ';color:' + C.ink + ';margin-bottom:12px">First show: ' + esc(firstShow) + '</div>' : '') +
    (links.length ? links.map(btn).join('') + '<div style="margin-top:4px;font:400 13px/1.5 ' + FONT.body + ';color:' + C.muted + '">' +
      (links.length > 1 ? 'Both start ' + EARLY_MIN + ' minutes before your show and repeat' : 'It starts ' + EARLY_MIN + ' minutes before your show and repeats') + ' every week this quarter.' +
      (links.some(b => /Apple/.test(b[1])) ? ' The Apple one works in Outlook too.' : '') + '</div>' : '');
  return '' +
  '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:2px solid ' + C.brick + ';background:' + C.cream + ';margin:8px 0 8px">' +
  '<tr><td style="' + cell + ';padding-top:12px;padding-bottom:12px;border-bottom:1px solid ' + C.brick + ';font:500 14px/1.5 ' + FONT.mono + ';color:' + C.ink + '">' + times + '</td></tr>' +
  '<tr><td style="' + cell + ';padding-top:20px;font:700 32px/1.1 ' + FONT.display + ';color:' + C.ink + '">' + esc(show.title) + '</td></tr>' +
  (show.description ? '<tr><td style="' + cell + ';padding-top:8px;font:400 15px/1.5 ' + FONT.body + ';color:' + C.muted + '">' + esc(show.description) + '</td></tr>' : '') +
  '<tr><td style="' + cell + ';padding-top:16px;padding-bottom:20px;font:500 15px/1.6 ' + FONT.body + ';color:' + C.ink + '">' + hosts + '</td></tr>' +
  (footer ? '<tr><td style="' + cell + ';padding-top:12px;padding-bottom:16px;border-top:1px solid ' + C.brick + '">' + footer + '</td></tr>' : '') +
  '</table>';
}

function signatureOf(settings) {
  return { name: settings.myName || Session.getActiveUser().getEmail().split('@')[0], role: settings.role || '',
    email: settings.sigEmail || Session.getActiveUser().getEmail(), phone: settings.phone || '' };
}

function emailHtml(raw, s) {
  const show = emailShow(raw), sig = signatureOf(s), f = t => fill(t, raw, s);
  const before = bulletLines(f(s.firstShow)), weekly = bulletLines(f(s.reminders));
  const contact =
    '<p style="margin:0;font:700 24px/1.15 ' + FONT.display + ';color:' + C.ink + '">' + esc(sig.name) + '</p>' +
    '<p style="margin:6px 0 0;font:400 15px/1.6 ' + FONT.body + ';color:' + C.ink + '">' + (sig.role ? esc(sig.role) + ', ' : '') + 'KSCU 103.3 FM' +
      (sig.email ? '<br><a href="mailto:' + esc(sig.email) + '" style="color:' + C.ink + '">' + esc(sig.email) + '</a>' : '') +
      (sig.phone ? '<br>' + esc(sig.phone) : '') + '</p>';
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">' +
  '<title>' + esc(f(s.subject)) + '</title>' +
  '<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;700&family=Roboto+Condensed:wght@400;700&family=Roboto:ital,wght@0,400;0,500;0,600;0,700;1,400;1,700&display=swap" rel="stylesheet">' +
  '<style>@media (max-width:620px){.wrap{width:100%!important}.px{padding-left:20px!important;padding-right:20px!important}.ug{font-size:36px!important}.logo{width:88px!important}.logo img{width:80px!important}}</style>' +
  '</head><body style="margin:0;padding:0;background:' + C.paper + '">' +
  '<div style="display:none;max-height:0;overflow:hidden">' + esc(plainText(f(s.preheader))) + '</div>' +
  '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:' + C.paper + '"><tr><td align="center" style="padding:32px 12px">' +
  '<table role="presentation" class="wrap" width="600" cellspacing="0" cellpadding="0" style="width:600px;max-width:600px;border:1px solid ' + C.line + ';background:' + C.cream + '">' +
  // letterhead
  '<tr><td style="border-bottom:1px solid ' + C.line + ';font-size:0;line-height:0">' +
  '<img src="' + EMAIL_ASSETS + 'kscu-welcome-confetti.gif" width="598" height="179" alt="KSCU 103.3 FM" style="display:block;width:100%;height:auto;border:0"></td></tr>' +
  // the letter
  '<tr><td class="px" style="padding:36px 36px 28px">' +
  paras(f(s.intro)) +
  '<div style="height:4px;font-size:0;line-height:0">&nbsp;</div>' + showCard(show, s) +
  (before.length ? heading('Before your first show') + bullets(before) : '') +
  (weekly.length ? heading('Every week') + bullets(weekly) : '') +
  '<div style="height:16px;font-size:0;line-height:0">&nbsp;</div>' +
  paras(f(s.closing)) +
  '</td></tr>' +
  // the sign-off: the station's line, big, then a rule and the signature
  '<tr><td class="px" style="padding:12px 36px 40px">' +
  '<p class="ug" style="margin:0;font:700 46px/1.02 ' + FONT.display + ';color:' + C.ink + '">Welcome to<br>The Underground Sound.</p>' +
  '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:28px;border-top:1px solid ' + C.ink + '"><tr>' +
  '<td class="logo" width="124" valign="middle" style="width:124px;padding:24px 20px 0 0">' +
  '<img src="' + EMAIL_ASSETS + 'kscu-logo-ink.png" width="104" height="47" alt="KSCU" style="display:block;width:104px;height:auto;border:0"></td>' +
  '<td valign="middle" style="padding-top:24px">' + contact + '</td>' +
  '</tr></table>' +
  '</td></tr></table>' +
  // footer, outside the sheet
  '<table role="presentation" class="wrap" width="600" cellspacing="0" cellpadding="0" style="width:600px;max-width:600px"><tr>' +
  '<td style="padding:16px 4px 0;font:400 13px/1.6 ' + FONT.body + ';color:' + C.muted + '">' +
  'KSCU 103.3 FM, Santa Clara University. Your show is on the schedule at ' +
  '<a href="https://kscu.org/schedule/" style="color:' + C.ink + '">kscu.org/schedule</a>.</td></tr></table>' +
  '</td></tr></table></body></html>';
}

function emailPlain(raw, s) {
  const show = emailShow(raw), sig = signatureOf(s), f = t => plainText(fill(t, raw, s));
  const first = firstShowDate(show.slots[0].day, s.firstWeek);
  const list = t => bulletLines(f(t)).map(l => '- ' + l).join('\n');
  return [f(s.intro), '',
    show.title, show.slots.map(x => x.day + 's, ' + x.time).join('\n'),
    show.hosts.map(h => h.dj && h.name && h.dj !== h.name ? h.dj + ' (' + h.name + ')' : (h.dj || h.name)).join(', '),
    show.description || '', first ? 'First show: ' + first : '',
    calendarLinks(show, s).map(b => b[1] + ': ' + b[0]).join('\n'), '',
    'Before your first show', list(s.firstShow), '',
    'Every week', list(s.reminders), '',
    f(s.closing), '',
    'Welcome to The Underground Sound.', '',
    sig.name, (sig.role ? sig.role + ', ' : '') + 'KSCU 103.3 FM', sig.email, sig.phone,
  ].filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n').replace(/\n{3,}/g, '\n\n').trim();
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
  MailApp.sendEmail({ to: me, subject: '[TEST] ' + fill(s.subject, show, s), htmlBody: emailHtml(show, s), body: emailPlain(show, s), name: 'KSCU 103.3 FM' });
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
