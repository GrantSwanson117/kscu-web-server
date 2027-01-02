"""Run with: uv run --with pytest --with httpx pytest tests/"""
import os, sqlite3, sys

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import calendarFeed, scheduleSync


@pytest.fixture
def client(tmp_path, monkeypatch):
    db = tmp_path / "schedule.db"
    with sqlite3.connect(db) as conn:
        conn.execute('CREATE TABLE shows (day TEXT, show_title TEXT, dj_name TEXT, start_time INTEGER, end_time INTEGER)')
        conn.executemany('INSERT INTO shows VALUES (?, ?, ?, ?, ?)', [
            ("thursday", "Late Night Static", "Moth", 1320, 0),        # 10 PM to midnight
            ("thursday", "Late Night Static", "DJ Nightjar", 1320, 0), # a row per host
            ("friday", "Late Night Static", "DJ Nightjar", 0, 60),
            ("friday", "Late Night Static", "Moth", 0, 60),            # and on to 1 AM
            ("monday", "Prosperidad", "DJ Piedra", 420, 480),
            ("wednesday", "Prosperidad", "DJ Piedra", 420, 480),
            ("wednesday", "After Hours", "DJ Skye", 1260, 1320),      # two shows, one title
            ("saturday", "After Hours", "cbee", 1380, 0),
            ("sunday", "After Hours", "cbee", 0, 60),
        ])
    monkeypatch.setattr(scheduleSync, "LIVE_DB", str(db))
    app = FastAPI()
    app.include_router(calendarFeed.router)
    return TestClient(app)


def events(text):
    return text.count("BEGIN:VEVENT")


def test_past_midnight_is_one_event_starting_early(client):
    r = client.get("/calendar.ics", params={"show": "Late Night Static", "from": "2027-01-04", "weeks": 10})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/calendar")
    assert events(r.text) == 1
    assert "DTSTART;TZID=America/Los_Angeles:20270107T215500" in r.text   # 9:55 PM, first Thursday
    assert "DTEND;TZID=America/Los_Angeles:20270108T010000" in r.text     # 1 AM Friday
    assert "RRULE:FREQ=WEEKLY;UNTIL=20270312T075959Z" in r.text          # tenth Thursday, end of day in California
    assert "\r\n" in r.text


def test_two_slots_two_events(client):
    r = client.get("/calendar.ics", params={"show": "Prosperidad", "from": "2027-01-04"})
    assert events(r.text) == 2
    assert "DTSTART;TZID=America/Los_Angeles:20270104T065500" in r.text
    assert "DTSTART;TZID=America/Los_Angeles:20270106T065500" in r.text


def test_only_real_shows(client):
    assert client.get("/calendar.ics", params={"show": "Not A Show", "from": "2027-01-04"}).status_code == 404
    assert client.get("/calendar.ics", params={"show": "Prosperidad", "from": "soon"}).status_code == 422
    assert client.get("/calendar.ics", params={"show": "Prosperidad", "from": "2027-01-04", "weeks": 99}).status_code == 422


def test_days_keeps_one_show_of_a_shared_title(client):
    base = {"show": "After Hours", "from": "2027-01-04", "weeks": 10}
    assert events(client.get("/calendar.ics", params=base).text) == 2
    wed = client.get("/calendar.ics", params={**base, "days": "wednesday"}).text
    assert events(wed) == 1 and "20270106T205500" in wed
    sat = client.get("/calendar.ics", params={**base, "days": "Saturday"}).text
    assert events(sat) == 1 and "DTEND;TZID=America/Los_Angeles:20270110T010000" in sat   # still joined past midnight
