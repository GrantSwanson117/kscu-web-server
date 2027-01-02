"""
GET /calendar.ics?show=<title>&from=YYYY-MM-DD&weeks=10[&days=wednesday,sunday]

A calendar file for one show, for Apple Calendar and Outlook. The DJ welcome email links here
("Add to Apple Calendar"). Days and times come from the published schedule, not from the link,
so the link can only ever describe a show that is really on the air.

Each weekly slot becomes one repeating event that starts a few minutes before the show, so the
DJ has time to get to the studio for the handover. A show that runs past midnight is stored as
two rows (to 12:00 AM, then from 12:00 AM the next day) and comes out as one event.

Two different shows can share a title (Wednesday "After Hours" and Sunday "After Hours" by other
DJs). The welcome email adds `days` with the days of its own show, so each DJ only gets their slots.
Links without `days` still get every slot with that title.
"""
import re
import sqlite3
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response

import scheduleSync

EARLY_MIN = 5
DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
TZ = "America/Los_Angeles"
VTIMEZONE = [
    "BEGIN:VTIMEZONE", f"TZID:{TZ}",
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:-0800", "TZOFFSETTO:-0700", "TZNAME:PDT",
    "DTSTART:19700308T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:-0700", "TZOFFSETTO:-0800", "TZNAME:PST",
    "DTSTART:19701101T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "END:STANDARD",
    "END:VTIMEZONE",
]

router = APIRouter()


def showSlots(dbPath: str, title: str, days=None):
    """[(day, start, end)] in minutes for one show; end may pass 1440 when it runs past midnight.
    `days` keeps only slots that start on those days (after joining past-midnight halves)."""
    with sqlite3.connect(dbPath) as conn:
        rows = conn.execute('SELECT "day", "start_time", "end_time" FROM shows WHERE "show_title" = ?', (title,)).fetchall()
    slots = []
    for day, start, end in rows:
        day = str(day or "").strip().lower()
        if day not in DAYS or start in (None, "") or end in (None, ""):
            continue
        start, end = int(start), int(end)
        slots.append([DAYS.index(day), start, end if end > start else end + 1440])
    slots = sorted(map(list, {tuple(s) for s in slots}))   # one row per host, one event per slot
    merged = []
    for slot in slots:
        nextDay = [s for s in merged if s[2] == 1440 and (s[0] + 1) % 7 == slot[0] and slot[1] == 0]
        if nextDay:
            nextDay[0][2] = 1440 + slot[2]      # 10 PM-12 AM Thursday + 12-1 AM Friday
        else:
            merged.append(slot)
    return [(DAYS[d], s, e) for d, s, e in merged if not days or DAYS[d] in days]


def escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def clock(minutes: int) -> str:
    h, m = divmod(minutes % 1440, 60)
    return f"{(h % 12) or 12}:{m:02d} {'AM' if h < 12 else 'PM'}"


def buildCalendar(title: str, slots, first: date, weeks: int) -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//KSCU 103.3 FM//Show calendar//EN",
             "CALSCALE:GREGORIAN", "METHOD:PUBLISH", f"X-WR-CALNAME:{escape(title)} on KSCU", *VTIMEZONE]
    for day, start, end in slots:
        firstDay = first + timedelta(days=(DAYS.index(day) - first.weekday()) % 7)
        base = datetime(firstDay.year, firstDay.month, firstDay.day)
        begins, ends = base + timedelta(minutes=start - EARLY_MIN), base + timedelta(minutes=end)
        lastDay = firstDay + timedelta(weeks=weeks - 1)
        # 11:59:59 PM in California on the last show day, written in UTC as the standard asks
        until = datetime(lastDay.year, lastDay.month, lastDay.day) + timedelta(days=1, hours=7, minutes=59, seconds=59)
        slug = re.sub(r"\W+", "", title).lower() or "show"
        note = (f"Your KSCU show, {day.capitalize()}s {clock(start)} to {clock(end)}. This starts {EARLY_MIN} minutes "
                f"early so you have time to get to the studio for the handover.\nhttps://kscu.org/schedule/")
        lines += ["BEGIN:VEVENT", f"UID:{slug}-{day}-{start}-{first.isoformat()}@kscu.org", f"DTSTAMP:{stamp}",
                  f"DTSTART;TZID={TZ}:{begins:%Y%m%dT%H%M%S}", f"DTEND;TZID={TZ}:{ends:%Y%m%dT%H%M%S}",
                  f"RRULE:FREQ=WEEKLY;UNTIL={until:%Y%m%dT%H%M%S}Z",
                  f"SUMMARY:{escape(title)} on KSCU 103.3",
                  "LOCATION:KSCU 103.3 FM studio\\, Santa Clara University",
                  f"DESCRIPTION:{escape(note)}", "URL:https://kscu.org/schedule/",
                  "BEGIN:VALARM", "ACTION:DISPLAY", f"DESCRIPTION:{escape(title)} starts soon",
                  "TRIGGER:-PT30M", "END:VALARM", "END:VEVENT"]
    lines.append("END:VCALENDAR")
    return "\r\n".join(lines) + "\r\n"


@router.get("/calendar.ics")
def showCalendar(show: str = Query(..., min_length=1, max_length=200),
                 start: date = Query(..., alias="from"),
                 weeks: int = Query(10, ge=1, le=12),
                 days: str = Query("", max_length=100)):
    wanted = {d.strip().lower() for d in days.split(",") if d.strip()} & set(DAYS)
    slots = showSlots(scheduleSync.LIVE_DB, show.strip(), wanted)
    if not slots:
        raise HTTPException(404, f'"{show}" is not on the current schedule.')
    name = re.sub(r"[^A-Za-z0-9]+", "-", show).strip("-").lower() or "kscu-show"
    return Response(buildCalendar(show.strip(), slots, start, weeks), media_type="text/calendar; charset=utf-8",
                    headers={"Content-Disposition": f'inline; filename="{name}.ics"', "Cache-Control": "no-store"})
