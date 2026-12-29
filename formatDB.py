import re, sqlite3
from datetime import datetime, timedelta
from pathlib import Path

global cursor
conn = None

def addNewColumns(columnList):
    cursor.execute(f"PRAGMA table_info('shows');")
    columns = [row[1] for row in cursor.fetchall()]
    for i in columnList:
        if i not in columns:
            cursor.execute(f'ALTER TABLE shows ADD COLUMN {i} INT')
    print("SYSTEM: Database columns set.")
    

def normalizeTime(timeStr, quiet=False):
    say = (lambda msg: None) if quiet else print
    if not timeStr: return

    # sheets often turn "7:00-8:00" into "7:00–8:00" (en dash) or use an em dash
    timeStr = re.sub(r'[\u2010-\u2015\u2212]', '-', timeStr)
    if '-' not in timeStr:
        say('SYSTEM: Time formatted incorrectly. Ensure a dash sits between the times and AM/PM is specified at the end.')
        return
    
    strippedTime = timeStr.replace(" ", "").replace(".", "").replace("(cohost)", "").lower()

    ampm = strippedTime[-2:]
    if ampm not in ('am', 'pm'):
        say('SYSTEM: Time formatted incorrectly. Ensure AM/PM is specified at the end.')
        return

    strippedTime = strippedTime.replace('am', '').replace('pm', '')
    parts = strippedTime.split('-')

    if len(parts) != 2:
        say('SYSTEM: Time formatted incorrectly.')
        return

    times = []
    try:
        for part in parts:
            hours, minutes = normalizePart(part)
            times.append((hours, minutes))
        endDatetime = toDatetime(times[1], ampm)
        startDatetime = toDatetime(times[0], ampm)
    except ValueError:
        say(f'SYSTEM: Time formatted incorrectly: {timeStr}')
        return

    if startDatetime > endDatetime:
        startDatetime -= timedelta(hours=12)
    startDatetime = startDatetime.hour * 60 + startDatetime.minute
    endDatetime = endDatetime.hour * 60 + endDatetime.minute
            
    return startDatetime, endDatetime


def normalizePart(part):

    if ':' in part:
        h, m = part.split(':')
    elif len(part) <= 2:
        h, m = part, '00'
    else:
        h, m = part[:-2], part[-2:]

    return int(h), int(m)

def toDatetime(timeTuple, ampm):
    h, m = timeTuple
    
    if ampm == 'pm' and h != 12:h += 12
    if ampm == 'am' and h == 12: h = 0
    return datetime(2000, 1, 1, h, m)

def settimeslots():
    rows = cursor.execute("SELECT rowid, timeslot FROM shows;").fetchall()
    cursor.execute("UPDATE shows SET timeslot = REPLACE(timeslot, ' ', '')")


    for rowid, timeslot in rows:
        normalized = normalizeTime(timeslot)
        if normalized:
            start, end = normalized
            cursor.execute(
                'UPDATE shows SET "start_time" = ?, "end_time" = ? WHERE rowid = ?',
                (start, end, rowid)
            )
    print("SYSTEM: timeslots set.")
def setDayIDs():
    dayIDs = {
        'monday': 0,
        'tuesday': 1,
        'wednesday': 2,
        'thursday': 3,
        'friday': 4,
        'saturday': 5,
        'sunday': 6
    }
    cursor.execute("UPDATE shows SET Day = LOWER(TRIM(Day))")
    for day, id in dayIDs.items():
        cursor.execute('UPDATE shows SET "day_id" = ? WHERE "Day" = ?', (id, day))
    print("SYSTEM: Day IDs set.")

requiredColumns = ["day", "timeslot", "show_title", "dj_name"]
newColumns = ["start_time", "end_time", "day_id"]

def formatDB(filename):
    try:
        conn = sqlite3.connect(filename)
        global cursor
        cursor = conn.cursor()
        addNewColumns(newColumns)
        settimeslots()
        setDayIDs()
        conn.commit()
        conn.close()
    except Exception as e:
        print(f"SYSTEM: {e}")


