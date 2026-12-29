"""Run with: uv run --with pytest --with httpx pytest tests/  (no Spotify or AWS settings needed)"""
import os, sqlite3, sys

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import formatDB, scheduleSync

KEY = "test-key-" + "x" * 40


def row(day, slot, title, dj="DJ", email="host@scu.edu", name="Host Name", **extra):
    return {"day": day, "timeslot": slot, "show_title": title, "dj_name": dj, "email": email, "name": name, **extra}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SCHEDULE_SYNC_KEY", KEY)
    app = FastAPI()
    app.include_router(scheduleSync.router)
    return TestClient(app)


def post(client, rows, dry_run=False, key=KEY):
    return client.post("/schedule/sync", json={"rows": rows, "dry_run": dry_run, "source": "test"},
                       headers={"Authorization": f"Bearer {key}"})


@pytest.mark.parametrize("slot,expected", [
    ("7:00-8:00 AM", (420, 480)),
    ("7:00–8:00 AM", (420, 480)),        # en dash, as Google Sheets writes it
    ("7:00 — 8:00 AM", (420, 480)),      # em dash with spaces
    ("12:00–1:00 AM", (0, 60)),
    ("11:00 PM–12:00 AM", (1380, 0)),
    ("11:00 AM–12:00 PM", (660, 720)),
    ("9:00 AM–1:00 PM", (540, 780)),
    ("8:00–10:00 AM", (480, 600)),
    ("9-10pm", (1260, 1320)),
    ("6:00-7:00 PM (cohost)", (1080, 1140)),
])
def test_times(slot, expected):
    assert formatDB.normalizeTime(slot.replace(" ", "")) == expected


@pytest.mark.parametrize("slot", ["", "noon", "7:00 PM", "25:00-26:00 PM", "a-b pm"])
def test_bad_times_dont_crash(slot):
    assert formatDB.normalizeTime(slot, quiet=True) is None


def test_needs_the_key(client):
    rows = [row("Monday", "7:00-8:00 PM", "Show")]
    assert post(client, rows, key="wrong").status_code == 401
    assert client.post("/schedule/sync", json={"rows": rows}).status_code == 401
    assert client.get("/schedule/sync").status_code == 401


def test_off_without_a_key(client, monkeypatch):
    monkeypatch.delenv("SCHEDULE_SYNC_KEY")
    assert post(client, [row("Monday", "7:00-8:00 PM", "Show")]).status_code == 503


def test_publishes_and_server_reads_it(client):
    rows = [
        row("Monday", "7:00–8:00 PM", "Evening Show", dj="DJ A", email="A@scu.edu"),
        row("Monday", "7:00–8:00 PM", "Evening Show", dj="DJ B", email="b@scu.edu"),
        row("Sunday", "11:00 PM–12:00 AM", "Late Show"),
        row("Tuesday", "8:00–9:00 AM", ""),  # empty slot
    ]
    r = post(client, rows).json()
    assert r["published"] and r["errors"] == [] and r["shows"] == 3 and r["hosts"] == 3
    conn = sqlite3.connect(scheduleSync.LIVE_DB)
    got = conn.execute("SELECT day_id, start_time, end_time, email FROM shows ORDER BY day_id, email").fetchall()
    assert got == [(0, 1140, 1200, "a@scu.edu"), (0, 1140, 1200, "b@scu.edu"), (6, 1380, 0, "host@scu.edu")]
    assert client.get("/schedule/sync", headers={"Authorization": f"Bearer {KEY}"}).json()["shows"] == 3
    # sending the same schedule again changes nothing
    again = post(client, rows).json()
    assert again["unchanged"] and not again["published"]


def test_dry_run_publishes_nothing(client):
    r = post(client, [row("Monday", "7:00-8:00 PM", "Show")], dry_run=True).json()
    assert not r["published"] and not os.path.exists(scheduleSync.LIVE_DB)


def test_problems_block_publishing_and_keep_the_old_schedule(client):
    assert post(client, [row("Monday", "7:00-8:00 PM", "Good Show")]).json()["published"]
    bad = [
        row("Sunday", "9:00 AM–1:00 PM", "Blues Hour"),
        row("Sunday", "12:00–1:00 PM", "Lunch Show"),        # overlaps Blues Hour
        row("Funday", "7:00-8:00 PM", "Show"),
        row("Monday", "sometime", "Show"),
    ]
    r = post(client, bad).json()
    assert not r["published"] and len(r["errors"]) == 3
    assert any("overlaps" in e for e in r["errors"])
    conn = sqlite3.connect(scheduleSync.LIVE_DB)
    assert conn.execute("SELECT show_title FROM shows").fetchall() == [("Good Show",)]


def test_blocked_and_fill_in_rows_are_left_off(client):
    rows = [
        row("Sunday", "9:00 AM–1:00 PM", "Sunday Blues", email="a@x.com"),
        row("Sunday", "9:00 AM–1:00 PM", "Sunday Blues (fill-in)", email="b@x.com"),
        row("Sunday", "1:00–4:00 PM", "Blocked", dj="", email="", name=""),
    ]
    r = post(client, rows).json()
    assert r["published"] and r["shows"] == 1 and len(r["skipped"]) == 2 and r["errors"] == []


def test_warnings_dont_block(client):
    rows = [row("Thursday", "8:00–9:00 PM", "News", dj="", email="", name=""),
            row("Friday", "8:00–9:00 PM", "Show", email="not-an-email"),
            row("Saturday", "8:00–9:00 PM", "Working Title TBD")]
    r = post(client, rows).json()
    assert r["published"] and len(r["warnings"]) == 3 and any("unfinished" in w for w in r["warnings"])
    assert any("no host listed" in w for w in r["warnings"])


def test_sheet_mistakes_are_fixed(client):
    rows = [
        row("Mon", "7 to 8 p.m.", "Static Hour (might change it)", dj="DJ Rowan / Rowan", email=" Mailto:RW@SCU.edu "),
        row("Tues", "8:00–10:00 AM", "Tape Deck", dj="DJ Reel", email="td@scu.edu"),
        row("Wednesdays", "8:00–9:00 PM", "Night Mass", dj="", email="TD@scu.edu"),  # DJ name from their other show
        row("Thursday", "12:00–1:00 AM", "Low Signal", dj="", email="jv@scu.edu", name="Juniper Vale"),
        row("Friday", "1:00–2:00 PM", "porch light", dj="kk", email="a@scu.edu"),
        row("Friday", "1:00–2:00 PM", "Porch Light!", dj="kb", email="b@scu.edu"),  # same show, other spelling
        row("Friday", "1:00–2:00 PM", "porch light", dj="kk", email="a@scu.edu"),   # repeated row
        row("Saturday", "11:00 PM–1:00 AM", "Night Owls", email="n@scu.edu"),      # past midnight
    ]
    r = post(client, rows).json()
    assert r["published"] and r["errors"] == [] and len(r["fixed"]) >= 8, r
    conn = sqlite3.connect(scheduleSync.LIVE_DB)
    got = conn.execute("SELECT day, REPLACE(timeslot, ' ', ''), show_title, dj_name, email FROM shows ORDER BY day_id, start_time, email").fetchall()
    assert got == [
        ("monday", "7-8PM", "Static Hour", "DJ Rowan", "rw@scu.edu"),
        ("tuesday", "8:00-10:00AM", "Tape Deck", "DJ Reel", "td@scu.edu"),
        ("wednesday", "8:00-9:00PM", "Night Mass", "DJ Reel", "td@scu.edu"),
        ("thursday", "12:00-1:00AM", "Low Signal", "Juniper", "jv@scu.edu"),
        ("friday", "1:00-2:00PM", "porch light", "kk", "a@scu.edu"),
        ("friday", "1:00-2:00PM", "porch light", "kb", "b@scu.edu"),
        ("saturday", "11:00PM-12:00AM", "Night Owls", "DJ", "n@scu.edu"),
        ("sunday", "12:00AM-1:00AM", "Night Owls", "DJ", "n@scu.edu"),
    ]
    times = conn.execute("SELECT start_time, end_time FROM shows WHERE show_title = 'Night Owls' ORDER BY day_id").fetchall()
    assert times == [(1380, 0), (0, 60)]
    # the cleaned rows come back so the tool can email the right names
    assert {x["dj_name"] for x in r["rows"]} >= {"DJ Rowan", "Juniper"}


def test_no_html_reaches_the_site():
    report = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row(
        "Friday", "6:00–7:00 PM", 'Rock <img src=x onerror="alert(1)">Hour', dj="<b>DJ</b> X",
        description="Songs <script>steal()</script> & more <3"))])
    s = report["shows"][0]
    assert "<" not in s["show_title"] + s["dj_name"] + s["description"] and ">" not in s["show_title"] + s["description"]
    assert s["show_title"] == "Rock Hour" and s["dj_name"] == "DJ X"
    assert any("HTML" in f for f in report["fixed"])


def test_cleanup_leaves_real_names_alone():
    report = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row(
        "Friday", "6:00–7:00 PM", "Rock (and Roll)", dj="Sam / Alex", email="s@scu.edu"))])
    s = report["shows"][0]
    assert (s["show_title"], s["dj_name"], s["timeslot"]) == ("Rock (and Roll)", "Sam / Alex", "6:00-7:00 PM")
    assert report["fixed"] == []


def test_colab_upload_still_taken_in(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    scheduleSync.buildDB([{**row("Monday", "7:00-8:00 PM", "From Colab"), "description": ""}], "schedule.db")
    assert scheduleSync.prepareLiveDB() == scheduleSync.LIVE_DB
    conn = sqlite3.connect(scheduleSync.LIVE_DB)
    assert conn.execute("SELECT show_title FROM shows").fetchall() == [("From Colab",)]
    conn.close()
    # a later restart with the same upload doesn't overwrite a schedule sent since
    scheduleSync.buildDB([{**row("Monday", "7:00-8:00 PM", "From the tool"), "description": ""}], "new.db")
    os.replace("new.db", scheduleSync.LIVE_DB)
    scheduleSync.prepareLiveDB()
    conn = sqlite3.connect(scheduleSync.LIVE_DB)
    assert conn.execute("SELECT show_title FROM shows").fetchall() == [("From the tool",)]


# ---------- edge cases ----------

@pytest.mark.parametrize("slot,expected", [
    ("19:00-20:00", (1140, 1200)),      # 24-hour clock
    ("13-14", (780, 840)),
    ("noon-1pm", (720, 780)),
    ("7:00PM - 8:00PM", (1140, 1200)),
    ("7.00-8.00 PM", (1140, 1200)),
    ("7 to 8 p.m.", (1140, 1200)),
    ("12:00-1:00 PM", (720, 780)),     # noon, not midnight
    ("11-1 PM", (660, 780)),           # 11 AM to 1 PM
])
def test_more_time_formats(slot, expected):
    assert scheduleSync.slotMinutes(slot) == expected


@pytest.mark.parametrize("slot", ["10-11", "10:00-12:00", "7:00 PM", "sometime", "", "TBD"])
def test_ambiguous_times_are_problems_not_guesses(slot):
    r = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row("Monday", slot, "Show"))])
    assert r["shows"] == [] and len(r["errors"]) == 1 and "AM or PM" in r["errors"][0]


def test_suspiciously_long_show_is_flagged():
    r = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row("Monday", "8-7 PM", "Typo Show"))])
    assert r["errors"] == [] and any("runs 11 hours" in w for w in r["warnings"])
    r = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row("Sunday", "9:00 AM–1:00 PM", "Blues"))])
    assert not any("runs" in w for w in r["warnings"])  # 4 hours is fine


@pytest.mark.parametrize("day", ["MONDAY", "  monday ", "Mondays", "mon", "Mon.", "monday "])
def test_day_spellings(day):
    r = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row(day, "7-8 PM", "Show"))])
    assert r["errors"] == [] and r["shows"][0]["day"] == "Monday"


def test_overlap_rules():
    def errs(*rows): return scheduleSync.checkRows([scheduleSync.ScheduleRow(**x) for x in rows])["errors"]
    assert errs(row("Monday", "9-10 PM", "A"), row("Monday", "10-11 PM", "B")) == []          # back to back
    assert len(errs(row("Monday", "9-11 PM", "A"), row("Monday", "10-12 AM", "B"))) == 1     # partial overlap
    assert errs(row("Monday", "9-10 PM", "A"), row("Tuesday", "9-10 PM", "B")) == []         # other day
    assert errs(row("Monday", "11 PM-1 AM", "A"), row("Tuesday", "12:30-2 AM", "B")) != []   # across midnight


def test_row_numbers_come_from_the_sheet():
    r = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row("Funday", "7-8 PM", "Show"), row=47)])
    assert r["errors"][0].startswith("Row 47 ")


def test_limits(client):
    assert post(client, [row("Monday", "7-8 PM", "x" * 201)]).status_code == 422
    assert post(client, [row("Monday", "7-8 PM", "Show")] * 1001).status_code == 422
    r = post(client, []).json()
    assert not r["published"] and "No shows found" in r["errors"][0]
    blank = post(client, [row("", "", "", dj="", email="", name="")] * 5).json()
    assert not blank["published"]


def test_key_edge_cases(client, monkeypatch):
    rows = [row("Monday", "7-8 PM", "Show")]
    assert post(client, rows, key="").status_code == 401
    assert post(client, rows, key=KEY + "x").status_code == 401
    assert post(client, rows, key=KEY[:-1]).status_code == 401
    monkeypatch.setenv("SCHEDULE_SYNC_KEY", "  " + KEY + "\n")   # stray spaces in .env
    assert post(client, rows).status_code == 200
    monkeypatch.setenv("SCHEDULE_SYNC_KEY", "   ")
    assert post(client, rows).status_code == 503


def test_key_rotation(client, monkeypatch):
    rows = [row("Monday", "7-8 PM", "Show")]
    assert post(client, rows).json()["published"]
    monkeypatch.setenv("SCHEDULE_SYNC_KEY", "new-key-" + "y" * 40)   # handed over: new key on the server
    assert post(client, rows + [row("Tuesday", "7-8 PM", "Two")]).status_code == 401   # old copy is locked out
    r = post(client, rows + [row("Tuesday", "7-8 PM", "Two")], key="new-key-" + "y" * 40).json()
    assert r["published"] and r["shows"] == 2


def test_undo_and_colab_fallback(client, monkeypatch, tmp_path):
    post(client, [row("Monday", "7-8 PM", "First")])
    post(client, [row("Monday", "7-8 PM", "Second")])
    prev = sqlite3.connect(scheduleSync.PREVIOUS_DB).execute("SELECT show_title FROM shows").fetchall()
    assert prev == [("First",)]
    # a Colab upload next to the code wins at the next restart, once
    scheduleSync.buildDB([{**row("Monday", "7-8 PM", "From Colab"), "description": ""}], "schedule.db")
    scheduleSync.prepareLiveDB()
    assert sqlite3.connect(scheduleSync.LIVE_DB).execute("SELECT show_title FROM shows").fetchall() == [("From Colab",)]
    post(client, [row("Monday", "7-8 PM", "Third")])
    scheduleSync.prepareLiveDB()   # restart again: the same upload isn't taken in twice
    assert sqlite3.connect(scheduleSync.LIVE_DB).execute("SELECT show_title FROM shows").fetchall() == [("Third",)]


def test_unicode_and_odd_text_survive():
    r = scheduleSync.checkRows([scheduleSync.ScheduleRow(**row(
        "Friday", "6–7 PM", "Ñoño's Café ☕ & Friends", dj="DJ Zoë", description="Línea 1\nLine 2"))])
    s = r["shows"][0]
    assert (s["show_title"], s["dj_name"]) == ("Ñoño's Café ☕ & Friends", "DJ Zoë") and r["errors"] == []


def test_cohost_without_email_still_listed():
    r = scheduleSync.checkRows([scheduleSync.ScheduleRow(**x) for x in [
        row("Monday", "7-8 PM", "Duo", dj="A", email="a@scu.edu"),
        row("Monday", "7-8 PM", "Duo", dj="B", email="", name="Bee Person")]])
    assert len(r["shows"]) == 2 and r["errors"] == [] and any("no email" in w for w in r["warnings"])
