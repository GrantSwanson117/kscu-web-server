"""Schedule sync: the Web Director tool sends the "Detailed schedule" tab here, and the
server checks it and swaps it in. This replaces copying the sheet and running the Colab
notebook (which uploaded a database over SSH and restarted the server, cutting off
whatever show was being recorded).

POST /schedule/sync
    Authorization: Bearer <SCHEDULE_SYNC_KEY>
    {"rows": [{"day", "timeslot", "show_title", "dj_name", "email", "name",
               "description"?}, ...],
     "dry_run": true|false, "source": "<sheet name>"}

Before checking, common sheet mistakes are fixed automatically and listed under "fixed":
en dashes, "Mon"/"Tues" days, "7 to 8pm" times, shows that run past midnight (split in
two), capitalised emails, a missing DJ name (taken from the host's other show, or their
first name), placeholder notes like "(might change it)", "DJ X / X" name choices,
cohosts whose show title is spelled differently, and repeated rows. The Programming
Director's sheet itself is never changed: the tool only has read access to it.

Answers with that report, plus problems that stop publishing ("errors"), things worth
fixing that don't ("warnings"), rows left off the schedule on purpose ("skipped"), the
cleaned rows ("rows"), and whether the new schedule went live. Nothing is published while there are errors; the last good
schedule stays live.

The schedule lives in data/schedule.db (the data/ folder is a Docker volume, so it
survives rebuilds). The old Colab route still works as a fallback: a schedule.db copied
next to the code is picked up on the next restart.
"""

import hashlib, hmac, json, os, re, shutil, sqlite3, tempfile
from datetime import datetime

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

import formatDB

DATA_DIR = "data"
LIVE_DB = os.path.join(DATA_DIR, "schedule.db")
PREVIOUS_DB = os.path.join(DATA_DIR, "schedule.prev.db")
META_FILE = os.path.join(DATA_DIR, "schedule.meta.json")
LEGACY_DB = "schedule.db"  # where the Colab notebook put it

DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
COLUMNS = ("day", "timeslot", "show_title", "dj_name", "email", "name", "description")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
# rows that hold a slot on the sheet but aren't a weekly show
SKIP_TITLE_RE = re.compile(r"^\s*blocked\s*$", re.I)
FILL_IN_RE = re.compile(r"\(\s*fill[\s-]*in\s*\)", re.I)
UNFINISHED_RE = re.compile(r"\b(tbd|tba|might change|placeholder|not sure)\b", re.I)


class ScheduleRow(BaseModel):
    row: int | None = Field(None, ge=1, le=100000)  # the sheet's row number, for messages
    day: str = Field("", max_length=20)
    timeslot: str = Field("", max_length=60)
    show_title: str = Field("", max_length=200)
    dj_name: str = Field("", max_length=200)
    email: str = Field("", max_length=200)
    name: str = Field("", max_length=200)
    description: str = Field("", max_length=4000)


class SyncRequest(BaseModel):
    rows: list[ScheduleRow] = Field(..., max_length=1000)
    dry_run: bool = True
    source: str = Field("", max_length=300)


DAY_ALIASES = {"mon": "monday", "tue": "tuesday", "tues": "tuesday", "wed": "wednesday", "weds": "wednesday",
               "thu": "thursday", "thur": "thursday", "thurs": "thursday", "fri": "friday",
               "sat": "saturday", "sun": "sunday"}
# "(might change it)", "(TBD)" and similar notes left in a name
NOTE_RE = re.compile(r"\s*[\(\[][^\)\]]*\b(tbd|tba|might change|may change|placeholder|not sure|temp|working title)\b[^\)\]]*[\)\]]", re.I)


TEXT_FIELDS = ("show_title", "dj_name", "name", "description")
HTML_RE = re.compile(r"[<>]")


def squash(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def cleanDay(day: str):
    d = re.sub(r"[^a-z]", "", day.lower())
    if d.endswith("s") and d[:-1] in DAYS: d = d[:-1]  # "Mondays"
    return d if d in DAYS else DAY_ALIASES.get(d)


def to12h(hours: int, minutes: str) -> str:
    return f"{(hours % 12) or 12}:{minutes or '00'} {'AM' if hours % 24 < 12 else 'PM'}"


def cleanTimeslot(timeslot: str) -> str:
    """Sheets often hold en or em dashes ("7:00–8:00 AM"), "7 to 8 PM", "noon", or 24-hour
    times ("19:00-20:00"); the parser wants "7:00-8:00 PM"."""
    t = re.sub(r"\s+(to|until|till)\s+", "-", squash(timeslot), flags=re.I)
    t = re.sub(r"\bnoon\b", "12:00 PM", t, flags=re.I)
    t = re.sub(r"\bmidnight\b", "12:00 AM", t, flags=re.I)
    t = re.sub(r"(?<![a-z])([ap])\.?\s?m\.?(?![a-z])", lambda m: m.group(1).upper() + "M", t, flags=re.I)  # p.m. -> PM
    t = re.sub(r"\s*[\u2010-\u2015\u2212-]\s*", "-", t)
    # 24-hour clock, only when it's unmistakable: no AM/PM and an hour of 0 or over 12
    m = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?-(\d{1,2})(?::(\d{2}))?", t)
    if m:
        h1, h2 = int(m.group(1)), int(m.group(3))
        if h1 <= 24 and h2 <= 24 and (h1 > 12 or h2 > 12 or m.group(1).startswith("0") and h1 == 0 or h2 == 0 and m.group(4)):
            t = f"{to12h(h1, m.group(2))}-{to12h(h2, m.group(4))}"
    return t


def slotMinutes(timeslot: str):
    """(start, end) in minutes after midnight, end 0 read as midnight (1440). None if unreadable."""
    parsed = formatDB.normalizeTime(cleanTimeslot(timeslot).replace(" ", ""), quiet=True)
    if not parsed: return None
    start, end = parsed
    return start, (1440 if end == 0 else end)


def clock(minutes: int) -> str:
    h, m = divmod(minutes % 1440, 60)
    return f"{(h % 12) or 12}:{m:02d} {'AM' if h < 12 else 'PM'}"


def titleKey(title: str) -> str:
    return re.sub(r"[^a-z0-9]", "", title.lower())


def checkRows(rows: list[ScheduleRow]) -> dict:
    """Fixes what it safely can, then reports what's left.
    Returns {"shows", "fixed", "errors", "warnings", "skipped"}."""
    errors, warnings, skipped, fixed, shows = [], [], [], [], []

    for i, row in enumerate(rows):
        r = {k: squash(getattr(row, k)) for k in COLUMNS}
        r["description"] = (getattr(row, "description") or "").strip()
        # Sheet text ends up on kscu.org, so no HTML gets through (a "<script>" in a show name).
        tagged = [k for k in TEXT_FIELDS if HTML_RE.search(r[k])]
        for k in tagged:
            r[k] = squash(re.sub(r"<[^>]*>", " ", r[k]).replace("<", "").replace(">", ""))
        line = f"Row {row.row or i + 2}"  # else +2: the sheet's header row, and sheet rows count from 1
        if not r["show_title"]:
            continue  # an empty slot
        where = f'{line} ({r["day"] or "no day"} {r["timeslot"] or "no time"}, "{r["show_title"]}")'
        if tagged:
            fixed.append(f"{where}: took out HTML from the {', '.join(k.replace('_', ' ') for k in tagged)}, "
                         "since kscu.org shows these as plain text.")

        if SKIP_TITLE_RE.match(r["show_title"]):
            skipped.append(f"{where}: marked Blocked, so this slot stays on autoplay.")
            continue
        if FILL_IN_RE.search(r["show_title"]):
            skipped.append(f"{where}: a fill-in, so it isn't added as a weekly host.")
            continue

        day = cleanDay(r["day"])
        if not day:
            errors.append(f'{where}: "{r["day"]}" isn\'t a day of the week.')
            continue
        if r["day"].lower() != day:
            if r["day"].lower().rstrip("s") != day:
                fixed.append(f'{where}: read the day "{r["day"]}" as {day.capitalize()}.')
        r["day"] = day.capitalize()

        r["timeslot"] = cleanTimeslot(r["timeslot"])
        minutes = slotMinutes(r["timeslot"])
        if minutes is None:
            errors.append(f'{where}: can\'t read the time "{r["timeslot"]}". Write it like 7:00-8:00 PM, with AM or PM.')
            continue

        title = NOTE_RE.sub("", r["show_title"]).strip()
        if title and title != r["show_title"]:
            fixed.append(f'{where}: dropped the note from the show name, so it reads "{title}". Check that\'s final.')
            r["show_title"] = title
        dj = NOTE_RE.sub("", r["dj_name"]).strip()
        parts = [p.strip() for p in re.split(r"\s+/\s+", dj)]
        if len(parts) == 2 and (parts[1].lower() in parts[0].lower() or parts[0].lower() in parts[1].lower()):
            dj = max(parts, key=len)  # "DJ Rowan / Rowan" -> "DJ Rowan"
        if dj != r["dj_name"]:
            fixed.append(f'{where}: the DJ name "{r["dj_name"]}" now reads "{dj}".')
            r["dj_name"] = dj

        email = re.sub(r"^mailto:", "", r["email"], flags=re.I).strip(" <>,;.").lower()
        if email.replace(" ", "") != r["email"].lower().replace(" ", ""):
            fixed.append(f'{where}: cleaned up the email "{r["email"]}" to {email}.')
        r["email"] = email.replace(" ", "")
        bare = not (r["email"] or r["name"] or r["dj_name"])
        if bare:
            warnings.append(f"{where}: no host listed, so nobody gets the recording and the site shows it "
                            "without a DJ. Ask the Programming Director who hosts it.")
        elif not r["email"]:
            warnings.append(f"{where}: no email, so nobody gets this show's recording.")
        elif not EMAIL_RE.match(r["email"]):
            warnings.append(f'{where}: "{r["email"]}" doesn\'t look like an email address.')
        if not r["name"] and not bare:
            warnings.append(f"{where}: no host name.")
        if UNFINISHED_RE.search(r["show_title"] + " " + r["dj_name"]):
            warnings.append(f"{where}: the show or DJ name looks unfinished. Check it's final before the emails go out.")

        base = {**r, "_where": where, "_row": i, "_bare": bare}
        start, end = minutes
        length = (end - start) % 1440 or 1440
        if length > 4 * 60:
            warnings.append(f'{where}: runs {length // 60} hours{f" {length % 60} min" if length % 60 else ""}. '
                            'Check the time is right (for example "8-7 PM" reads as 8 AM to 7 PM).')
        if start >= end:  # runs past midnight: split at 12:00 AM
            nextDay = DAYS[(DAYS.index(day) + 1) % 7]
            fixed.append(f'{where}: runs past midnight, so it\'s listed as {r["day"]} {clock(start)}-12:00 AM '
                         f'and {nextDay.capitalize()} 12:00 AM-{clock(end)}.')
            shows.append({**base, "timeslot": f"{clock(start)}-12:00 AM", "_day": DAYS.index(day), "_start": start, "_end": 1440})
            if end > 0:
                shows.append({**base, "day": nextDay.capitalize(), "timeslot": f"12:00 AM-{clock(end)}",
                              "_day": DAYS.index(nextDay), "_start": 0, "_end": end})
        else:
            shows.append({**base, "_day": DAYS.index(day), "_start": start, "_end": end})

    # Missing DJ names: the same host's DJ name from another show, else their first name.
    djByEmail = {}
    for s in shows:
        if s["email"] and s["dj_name"]: djByEmail.setdefault(s["email"], s["dj_name"])
    for s in shows:
        if s["dj_name"]: continue
        guess = djByEmail.get(s["email"]) or (s["name"].split(" ")[0] if s["name"] else "")
        if guess:
            s["dj_name"] = guess
            fixed.append(f'{s["_where"]}: no DJ name, so it uses "{guess}"'
                         f'{" from their other show" if s["email"] in djByEmail else " (their first name)"}.')
        elif not s["_bare"]:
            warnings.append(f'{s["_where"]}: no DJ name, so the site shows this show without one.')

    # Cohosts whose title is spelled a little differently ("porch light" / "Porch Light!") are one show.
    for a_i, a in enumerate(shows):
        for b in shows[a_i + 1:]:
            if (a["_day"], a["_start"], a["_end"]) == (b["_day"], b["_start"], b["_end"]) \
                    and a["show_title"] != b["show_title"] and titleKey(a["show_title"]) == titleKey(b["show_title"]):
                fixed.append(f'{b["_where"]}: same show as {a["_where"]}, so both are listed as "{a["show_title"]}".')
                b["show_title"] = a["show_title"]

    # The same host listed twice for the same show: keep one.
    seen, unique = {}, []
    for s in shows:
        key = (s["_day"], s["_start"], s["_end"], s["show_title"].lower(), s["email"] or s["name"].lower())
        if key in seen:
            fixed.append(f'{s["_where"]}: a repeat of {seen[key]}, so it\'s listed once.')
            continue
        seen[key] = s["_where"]
        unique.append(s)
    shows = unique

    # Two different shows can't overlap: the live "now playing" card can only show one.
    for a_i, a in enumerate(shows):
        for b in shows[a_i + 1:]:
            if a["_day"] != b["_day"] or a["show_title"].lower() == b["show_title"].lower():
                continue
            if a["_start"] < b["_end"] and b["_start"] < a["_end"]:
                errors.append(f'{a["_where"]} overlaps {b["_where"]}. Two different shows can\'t share a time. '
                              "Ask the Programming Director which one keeps the slot.")

    return {"shows": shows, "fixed": fixed, "errors": errors, "warnings": warnings, "skipped": skipped}


def scheduleHash(shows: list[dict]) -> str:
    keep = [{k: s[k] for k in COLUMNS} for s in shows]
    return hashlib.sha256(json.dumps(keep, sort_keys=True).encode()).hexdigest()


def readMeta() -> dict:
    try:
        with open(META_FILE) as f: return json.load(f)
    except (OSError, ValueError): return {}


def writeMeta(meta: dict):
    tmp = META_FILE + ".tmp"
    with open(tmp, "w") as f: json.dump(meta, f, indent=2)
    os.replace(tmp, META_FILE)


def buildDB(shows: list[dict], path: str):
    """The same "shows" table the Colab notebook made, then the server's own formatDB pass."""
    conn = sqlite3.connect(path)
    try:
        conn.execute(f'CREATE TABLE shows ({", ".join(f"{c} TEXT" for c in COLUMNS)})')
        conn.executemany(
            f'INSERT INTO shows ({", ".join(COLUMNS)}) VALUES ({", ".join("?" for _ in COLUMNS)})',
            [tuple(s[c] for c in COLUMNS) for s in shows])
        conn.commit()
    finally:
        conn.close()
    formatDB.formatDB(path)
    conn = sqlite3.connect(path)
    try:
        missing = conn.execute("SELECT COUNT(*) FROM shows WHERE start_time IS NULL OR day_id IS NULL").fetchone()[0]
    finally:
        conn.close()
    if missing:
        raise ValueError(f"{missing} rows didn't get a start time or day")


def publish(shows: list[dict], source: str) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="schedule.", suffix=".db", dir=DATA_DIR)
    os.close(fd)
    os.remove(tmp)
    try:
        buildDB(shows, tmp)
        if os.path.exists(LIVE_DB):
            shutil.copy2(LIVE_DB, PREVIOUS_DB)
        os.replace(tmp, LIVE_DB)  # one step, so the server never reads half a schedule
    finally:
        if os.path.exists(tmp): os.remove(tmp)
    meta = readMeta()
    meta.update({"hash": scheduleHash(shows), "published_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                 "source": source, "shows": len(shows)})
    writeMeta(meta)


def fileHash(path: str) -> str:
    with open(path, "rb") as f: return hashlib.sha256(f.read()).hexdigest()


def prepareLiveDB() -> str:
    """At startup: use data/schedule.db, taking in a schedule.db the Colab route left next
    to the code if it's one we haven't taken in before. Returns the path to read."""
    os.makedirs(DATA_DIR, exist_ok=True)
    meta = readMeta()
    if os.path.exists(LEGACY_DB):
        legacy = fileHash(LEGACY_DB)
        if legacy != meta.get("legacy_hash") or not os.path.exists(LIVE_DB):
            if os.path.exists(LIVE_DB):
                shutil.copy2(LIVE_DB, PREVIOUS_DB)
            shutil.copy2(LEGACY_DB, LIVE_DB)
            meta.update({"legacy_hash": legacy, "hash": None, "source": "schedule.db (Colab upload)",
                         "published_at": datetime.now().astimezone().isoformat(timespec="seconds")})
            writeMeta(meta)
            print("SYSTEM: Took in the schedule.db uploaded next to the code.")
    return LIVE_DB


def requireKey(authorization: str | None, envName: str):
    key = os.getenv(envName, "").strip()
    if not key:
        raise HTTPException(503, f"{envName} isn't set on the server, so this is switched off.")
    given = (authorization or "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(given.encode(), key.encode()):
        raise HTTPException(401, "Wrong or missing key.")


router = APIRouter()


@router.post("/schedule/sync")
def syncSchedule(req: SyncRequest, authorization: str | None = Header(None)):
    requireKey(authorization, "SCHEDULE_SYNC_KEY")
    report = checkRows(req.rows)
    shows = report.pop("shows")
    newHash = scheduleHash(shows)
    meta = readMeta()
    result = {**report, "rows": [{k: s[k] for k in COLUMNS} for s in shows], "shows": len(shows), "hosts": len({s["email"] for s in shows if s["email"]}),
              "unchanged": newHash == meta.get("hash"), "published": False,
              "live": {k: meta.get(k) for k in ("published_at", "source", "shows")}}
    if not shows:
        result["errors"].append("No shows found. Is this the Detailed schedule tab?")
    if req.dry_run or result["errors"] or result["unchanged"]:
        return result
    try:
        publish(shows, req.source)
    except Exception as e:
        result["errors"].append(f"Couldn't save the schedule, so the old one is still live: {e}")
        return result
    meta = readMeta()
    result.update(published=True, live={k: meta.get(k) for k in ("published_at", "source", "shows")})
    print(f"SYSTEM: Schedule published from {req.source or 'the Web Director tool'}: {len(shows)} rows.")
    return result


@router.get("/schedule/sync")
def syncStatus(authorization: str | None = Header(None)):
    requireKey(authorization, "SCHEDULE_SYNC_KEY")
    meta = readMeta()
    return {k: meta.get(k) for k in ("published_at", "source", "shows")}
