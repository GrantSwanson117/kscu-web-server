# KSCU Web Director tool

One page for the quarterly schedule chores. It replaces copying the schedule sheet, running
the Colab notebook cell by cell, and the old DJ Email Script.

- **Connect** the Programming Director's schedule sheet once a quarter. No copy needed: the
  tool only reads it.
- **kscu.org follows the sheet by itself.** Every 10 minutes the tool reads the
  "Detailed schedule" tab. If anything changed, it sends the schedule to the station server,
  which checks it and swaps it in without a restart, so no recording gets cut off.
- **Common sheet mistakes are fixed automatically** (see below) and listed under
  **Fixed automatically**, so you can check them.
- **Real problems stop it from publishing.** Two different shows in one slot, a time that
  can't be read, or a day that isn't a day keep the last good schedule live. You get one
  email listing what to fix, and once the sheet is fixed it publishes by itself on the next
  pass.
- **It tells you when it's stuck.** If it loses access to the sheet, the key stops working
  or the server can't be reached, you get one email, and the page shows a red note.
  If the 10-minute timer stops running, the page says so too.
- **Spotify sign-in reminders.** kscu.org shows what's playing through the station's Spotify
  account, and since July 2026 Spotify ends that sign-in every six months. The page shows when
  it runs out, emails you and tech@kscu.org two weeks and three days before (and if it ever does run out), and
  has a **Reconnect Spotify** button. See [Spotify, twice a year](#spotify-twice-a-year).
- **Welcome emails:** one email per show, to all of its hosts, on KSCU letterhead. It has a
  show card (show name, day and time, description from the application, DJ names, the first
  show's date) with **Add to Google Calendar** and **Add to Apple Calendar** buttons. Both add
  a weekly event that starts 5 minutes before the show; the Apple one is a `.ics` file the
  station server builds from the published schedule (`/calendar.ics`). Preview any show, send
  yourself a test, then send them all. The images come from `kscu.org/station-kit/email/`.

Only these columns ever leave the sheet: day, time slot, show title, DJ name, email, name,
and the show description from the application. Card numbers, student IDs and contractor
numbers are never read.

## What gets fixed automatically

Before checking, the station server cleans up the rows it's sent. These fixes go into what
kscu.org shows and into the welcome emails. **The Programming Director's sheet is never
changed.** The tool only has read access to it, which keeps their sheet theirs and means
the tool can't damage it. The page lists every fix so you can tell them if one is wrong.

| On the sheet | What goes live |
|---|---|
| `7:00–8:00 PM` (en or em dash), `7 to 8 p.m.`, `19:00-20:00`, `noon-1pm` | the same time, read correctly |
| `Mon`, `Tues`, `Wednesdays` | Monday, Tuesday, Wednesday |
| `11:00 PM–1:00 AM` (past midnight) | two rows: 11 PM to 12 AM, then 12 to 1 AM the next day. The email shows it as one slot |
| `Static Hour (might change it)` | `Static Hour` (notes like TBD or "might change" dropped) |
| DJ name `DJ Rowan / Rowan` | `DJ Rowan` |
| No DJ name | the DJ name from that host's other show, or else their first name (never their full name, since DJ names are public) |
| Cohosts typed as `porch light` and `Porch Light!` | one show |
| The same host listed twice for a show | listed once |
| `Mailto:Name@SCU.edu ` | `name@scu.edu` |
| HTML in any name or description | taken out, since kscu.org shows these as plain text |
| A title ending in `(fill-in)`, or `Blocked` | left off: fill-ins aren't weekly hosts, and Blocked slots stay on autoplay |

What can't be fixed automatically, because it needs a person to decide: two different
shows in the same slot, a show with no host at all, and times or days that can't be read.

## The secret key

There is **one** secret: `SCHEDULE_SYNC_KEY`. It's how the station server knows a schedule
really came from the web director's tool. It lives in exactly two places:

1. the station server's `.env` file (in the `kscu-web-server` folder on the server)
2. this tool's **Script properties** in Apps Script

Never put it in the sheet, in code, on GitHub, in Slack or in an email. Anyone who can edit
the Apps Script project can read its Script properties, so **never share the project** with
anyone. If the key ever leaks, make a new one, replace it in both places, and restart the
server.

(`EMIT_KEY` is a second, optional key. Leave it unset: that keeps `/emit`, which pushes
messages to everyone on kscu.org, switched off. Nothing uses it today.)

## One-time setup

### 1. Station server

After this code is merged into `main`:

1. Connect to the server (terminal or EC2 Instance Connect, as in the Web Director Guide).
2. Make a key and copy it somewhere safe for the next few minutes:
   ```
   openssl rand -hex 32
   ```
3. Add it to the server's settings file:
   ```
   cd kscu-web-server
   nano .env
   ```
   Add this line at the bottom, then save with Ctrl+O, Enter, Ctrl+X:
   ```
   SCHEDULE_SYNC_KEY=paste-the-key-here
   ```
4. Restart **just after the top of an hour**, so no show's recording is cut short:
   ```
   ./restart.sh
   ```
   The server takes in the schedule it already has, so the site keeps showing it until you
   publish the new one.
5. Check it's on (from any computer):
   ```
   curl -s -o /dev/null -w "%{http_code}\n" -X POST https://kscuapi.org/schedule/sync -H "Content-Type: application/json" -d '{"rows":[]}'
   ```
   `401` means it's on and waiting for the key. `503` means the server didn't pick up
   `SCHEDULE_SYNC_KEY`: check the `.env` line and restart again.

### 2. The tool (Apps Script)

1. Go to [script.google.com](https://script.google.com) and click **New project**. Name it
   `KSCU Web Director`.
2. Replace the contents of `Code.gs` with [`Code.gs`](Code.gs) from this folder.
3. Click **+** next to Files, choose **HTML**, name it `Index` (Apps Script adds the `.html`),
   and paste in [`Index.html`](Index.html).
4. Open **Project Settings** (the gear), tick **Show "appsscript.json" manifest file in
   editor**, then go back to the editor and replace that file's contents with
   [`appsscript.json`](appsscript.json).
5. Still in **Project Settings**, under **Script properties**, click **Add script property**:
   - Property: `SCHEDULE_SYNC_KEY`
   - Value: the same key you put on the server
   
   Then click **Save script properties**.
6. Click **Deploy**, then **New deployment**. Choose the type **Web app**, with **Execute as:
   Me** and **Who has access: Only myself**. Click **Deploy** and allow the permissions it
   asks for. It needs to read sheets, send email as you, run every 10 minutes, and reach
   kscuapi.org. Google's prompt says the tool can "see, edit, create and delete" your
   spreadsheets: Google won't let a script open a sheet from its link with view-only
   access. The tool only ever reads the schedule columns and never changes the sheet.
7. Copy the **Web app URL** and bookmark it. That's the tool.

## Every quarter

New to the page? Click the **i** next to "Web Director" for a short how-to. It opens by
itself the first time.

1. Open the tool, paste the Programming Director's schedule link, and click **Connect**.
2. Read the check. Anything under **Needs fixing in the sheet** goes back to the
   Programming Director. **Good to fix** items, like a show with no host, don't block
   anything.
3. Click **Update kscu.org now**, or just wait: it updates by itself within 10 minutes.
   Then check [kscu.org/schedule](https://kscu.org/schedule/).
4. Under **Email the DJs their show**:
   1. Set the first week of shows, how many weeks of shows there are, and your signature.
      Then edit the words: subject, preview line, opening, the two bullet lists (Enter starts
      a new bullet) and the closing note. The bar above them styles the selected words: bold,
      italic, font (the KSCU fonts Roboto, Roboto Condensed and IBM Plex Mono, or a few basic
      ones), size and colour. The subject and preview line stay plain text, since that's how
      inboxes show them. The orange blocks (show name, DJ first names, show time, quarter and
      so on) change for each show: click one to add it, or drag it in. The letterhead, show
      card, headings and the "Welcome to The Underground Sound." sign-off are fixed.

      Your draft saves by itself as you type. Separately, there's one saved copy of the
      wording: once your draft differs from it, a bar shows **Save wording** (replaces the
      saved copy with what you have now) and **Go back** (throws away the edits since).
      **Start over from KSCU's original wording** puts the built-in text back; the saved
      copy stays until you save again.
   2. Look through a few shows in the preview next to the editor. It follows your edits.
   3. Click **Send me a test**, then **Send to all**.
5. Leave it. Swaps and fill-ins the Programming Director makes during the quarter go live by
   themselves. Use **Pause updates** if a change shouldn't go out yet.

## Spotify, twice a year

Spotify ends every sign-in six months after it's made, and refreshing it doesn't help
([Spotify's announcement](https://developer.spotify.com/blog/2026-06-18-refresh-token-expiration)).
Someone has to sign in again, so the server and this page make it one click:

1. The page shows **Spotify signed in as … until (date)**. Two weeks and three days before
   that date you and tech@kscu.org get an email, and the line turns yellow. To change that
   second address, edit `SPOTIFY_ALSO_EMAIL` at the top of `Code.gs`.
2. Click **Reconnect Spotify** and sign in with the station's Spotify account. That's it: the
   server saves the new sign-in in `data/spotify.json` and uses it right away, with no restart.

Only the account kscu.org already uses is accepted. If you're signed in to Spotify as yourself,
the page says so and changes nothing; log out at spotify.com/logout and try again.

The reminders come from the 10-minute timer, so they only arrive while a schedule sheet is
connected. `spotifyGetRefreshToken.py` still works as a backup.

**One-time setup** (already done if the button works): in the
[Spotify developer dashboard](https://developer.spotify.com/dashboard), open the KSCU app, click
**Edit settings**, add `https://kscuapi.org/spotify/callback` under **Redirect URIs**, and save.
Then click **Reconnect Spotify** once, so the page knows when the six months started.

## Handing over to the next web director

The tool runs from the outgoing web director's Google account, so it has to move when they
leave, or it stops when their account is closed.

1. **Outgoing:** open the tool and click **Use a different sheet** to disconnect it. That stops the
   10-minute timer, so two copies never sync at once.
2. **Incoming:** set the tool up fresh from this folder, as in **One-time setup, step 2**.
   That way you always get the latest code from GitHub.
3. **Make a new key** (`openssl rand -hex 32`), put it in your Script properties, replace
   the line in the server's `.env`, and restart the server just after the top of an hour.
   The old director's key then stops working.
4. Connect the sheet. The page shows which sheet kscu.org was last updated from, so you can
   confirm it's yours.

If the outgoing director forgot step 1, nothing breaks: both copies send the same schedule
and the server ignores the repeat. Step 3 locks the old copy out, and its owner gets one
email saying the key was rejected. Once their account is closed, their copy stops for good.

## Safety

- **The page is yours alone.** It runs as you and only you can open it (**Only myself**).
- **The station server trusts only the key.** Without it, `/schedule/sync` answers `401`
  and changes nothing. Keys are compared in constant time, and the server caps how much
  a request can send.
- **Nothing is published blind.** Every schedule is checked first, and the last good one
  stays live if anything is wrong. The previous schedule is always kept for undo.
- **Least data.** From the application tabs the tool reads only the email and show
  description columns, never card numbers, student IDs or contractor numbers. Full names
  and emails go to the station server but never into kscu.org's public data: public
  endpoints return only the show title, DJ name, times and description.
- **No HTML from the sheet reaches kscu.org.** The server strips it, and the schedule page
  also shows names as plain text.
- **Emails go out only when you click Send.** Send yourself a test first. Sending twice is
  blocked unless you confirm, and sending stops if the schedule changed since your preview.
- **`/emit`** (a message banner to everyone on kscu.org) is off unless `EMIT_KEY` is set.

## If something goes wrong

- **A red note on the page, or a "stuck" email:** it says what failed in plain words, and
  after **Details:** it adds Google's or the server's own message. Copy that part when you
  ask for help. Common ones:
  - "Google needs your OK for this tool's permissions": open the Apps Script project, pick
    `askForPermissions` in the bar at the top, click **Run**, then **Review permissions**, and
    allow everything it lists. This happens after the tool's code gains a new permission:
    Google won't ask for it again by itself.
  - The sheet moved or your access changed: ask the Programming Director to share it again.
  - The key was rejected: check `SCHEDULE_SYNC_KEY` matches on both sides.
  - The station server couldn't be reached: it may be restarting. kscu.org keeps its
    schedule, and the next run tries again.
  - The timer stopped: click **Resume updates**.

- **Fallback:** the Colab notebook still works. A `schedule.db` uploaded next to the code
  is picked up on the next restart.
- **Undo:** the previous schedule is kept on the server at `data/schedule.prev.db`. To put
  it back: `cp data/schedule.prev.db data/schedule.db`. The server uses it right away.
