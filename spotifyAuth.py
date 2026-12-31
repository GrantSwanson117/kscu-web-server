"""Keeps kscu.org signed in to the station's Spotify account.

Since July 2026 Spotify ends every sign-in six months after it was made, and refreshing the
token doesn't extend it (developer.spotify.com/blog/2026-06-18-refresh-token-expiration).
Someone has to sign in again twice a year, so this makes that one click instead of a script:

  GET  /spotify/status    (Bearer SCHEDULE_SYNC_KEY) when the sign-in runs out, plus a sign-in
                          link. The Web Director tool shows it and emails a reminder.
  GET  /spotify/start     opens Spotify's sign-in. Needs the signed link from /spotify/status.
  GET  /spotify/callback  Spotify sends the browser back here. The new token is saved and used
                          right away, without a restart.

Only the station's own Spotify account is accepted: the account kscu.org already uses is
remembered, and signing in as anyone else is refused.

The token is kept in data/spotify.json (data/ is a Docker volume, so it survives rebuilds).
SPOTIFY_REFRESH_TOKEN in .env is only the fallback until the first sign-in here.
spotifyGetRefreshToken.py still works too.
"""
import hashlib, hmac, html, json, os, tempfile, time
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Header, Request
from fastapi.responses import HTMLResponse, RedirectResponse

from scheduleSync import DATA_DIR, requireKey

STATE_FILE = os.path.join(DATA_DIR, "spotify.json")
LIFETIME = timedelta(days=180)        # Spotify says six months; count from the safe end
LINK_SECONDS = 12 * 60 * 60           # a sign-in link from /spotify/status works for 12 hours
STATE_SECONDS = 15 * 60               # time to finish signing in at Spotify
SCOPES = "user-read-currently-playing user-read-recently-played"
PUBLIC_URL = "https://kscuapi.org"


def now() -> datetime:
    return datetime.now(timezone.utc)


def readState() -> dict:
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return {}


def writeState(**changes) -> dict:
    state = {**readState(), **changes}
    os.makedirs(DATA_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="spotify.", suffix=".json", dir=DATA_DIR)
    with os.fdopen(fd, "w") as f:
        json.dump(state, f, indent=2)
    os.chmod(tmp, 0o600)
    os.replace(tmp, STATE_FILE)
    return state


def envToken() -> str:
    return (os.getenv("SPOTIFY_REFRESH_TOKEN") or "").strip()


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest() if token else ""


def usingSaved(state: dict | None = None) -> bool:
    """Use the token saved here, unless .env got a different one since (spotifyGetRefreshToken.py, the backup way)."""
    state = readState() if state is None else state
    return bool(state.get("refresh_token")) and (not envToken() or digest(envToken()) == state.get("env_hash"))


def refreshToken() -> str:
    """The token to use: the last sign-in made here, else the one in .env."""
    state = readState()
    return state["refresh_token"] if usingSaved(state) else envToken() or state.get("refresh_token", "")


def isDead(token: str) -> bool:
    """Spotify already said this token is finished, so don't keep asking (Spotify asks apps not to retry)."""
    state = readState()
    return bool(token) and state.get("dead_token_hash") == digest(token)


def markDead(token: str, error: str):
    print(f"SYSTEM: Spotify sign-in has run out ({error}). Reconnect it from the Web Director tool.")
    writeState(dead_token_hash=digest(token), dead_since=now().isoformat(), last_error=error[:300])


def saveRotated(oldToken: str, newToken: str):
    """Spotify can hand back a new refresh token when refreshing. Keep it; the six-month clock doesn't change."""
    if newToken and newToken != oldToken:
        changes = {"refresh_token": newToken, "env_hash": digest(envToken())}
        if not usingSaved():
            changes["authorized_at"] = None   # a token from .env: when it was made isn't known
        writeState(**changes)


# ---------- signed links (no server-side storage, so any worker can check them) ----------

def sign(purpose: str, expires: int) -> str:
    key = (os.getenv("SCHEDULE_SYNC_KEY") or "").strip()
    if not key:
        return ""
    mac = hmac.new(key.encode(), f"{purpose}:{expires}".encode(), hashlib.sha256).hexdigest()
    return f"{expires}.{mac}"


def checkSigned(purpose: str, token: str | None) -> bool:
    try:
        expires = int((token or "").split(".", 1)[0])
    except ValueError:
        return False
    expected = sign(purpose, expires)
    return bool(expected) and expires > time.time() and hmac.compare_digest(expected, token or "")


def env(name: str) -> str:
    return (os.getenv(name) or "").strip()


def redirectUri() -> str:
    return env("SPOTIFY_WEB_REDIRECT_URI") or PUBLIC_URL + "/spotify/callback"


def page(title: str, body: str, status: int = 200) -> HTMLResponse:
    return HTMLResponse(status_code=status, content=f"""<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>{html.escape(title)}</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#1e293b">
<h1 style="font-size:1.4rem">{html.escape(title)}</h1>{body}</body>""")


# ---------- routes ----------

router = APIRouter()


@router.get("/spotify/status")
async def status(request: Request, authorization: str | None = Header(None)):
    requireKey(authorization, "SCHEDULE_SYNC_KEY")
    state = readState()
    token = refreshToken()
    authorized = state.get("authorized_at") if usingSaved(state) else None
    expires = (datetime.fromisoformat(authorized) + LIFETIME) if authorized else None
    dead = isDead(token)
    if not dead and token and not state.get("account_id"):
        await rememberAccount(token)   # learn which account kscu.org uses, so only it can sign in later
        state = readState()
    return {
        "connected": bool(token) and not dead and not (expires and expires <= now()),
        "authorized_at": authorized,
        "expires_at": expires.isoformat() if expires else None,
        "days_left": max(0, (expires - now()).days) if expires else None,
        "account": state.get("account_name"),
        "error": state.get("last_error") if dead else None,
        "sign_in_url": f"{PUBLIC_URL}/spotify/start?t={sign('start', int(time.time()) + LINK_SECONDS)}",
        "redirect_uri": redirectUri(),
    }


async def rememberAccount(token: str):
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            res = await client.post(env("TOKEN_URL") or "https://accounts.spotify.com/api/token", data={
                "grant_type": "refresh_token", "refresh_token": token,
                "client_id": env("CLIENT_ID"), "client_secret": env("CLIENT_SECRET")})
            if res.status_code != 200:
                return
            saveRotated(token, res.json().get("refresh_token"))
            me = await client.get("https://api.spotify.com/v1/me", headers={"Authorization": f"Bearer {res.json()['access_token']}"})
            if me.status_code == 200:
                writeState(account_id=me.json().get("id"), account_name=me.json().get("display_name") or me.json().get("id"))
    except Exception as e:
        print(f"SYSTEM: Couldn't check which Spotify account is connected: {e}")


@router.get("/spotify/start")
def start(t: str | None = None):
    if not checkSigned("start", t):
        return page("This sign-in link has run out",
                    "<p>Open the Web Director tool and click <b>Reconnect Spotify</b> again for a fresh link.</p>", 403)
    query = urlencode({"client_id": env("CLIENT_ID"), "response_type": "code", "redirect_uri": redirectUri(),
                       "scope": SCOPES, "state": sign("callback", int(time.time()) + STATE_SECONDS), "show_dialog": "true"})
    return RedirectResponse(f"https://accounts.spotify.com/authorize?{query}")


@router.get("/spotify/callback")
async def callback(code: str | None = None, state: str | None = None, error: str | None = None):
    if not checkSigned("callback", state):
        return page("That didn't work", "<p>The sign-in took too long or the link was wrong. Start again from the Web Director tool.</p>", 403)
    if error or not code:
        return page("Spotify didn't connect", f"<p>Spotify said: {html.escape(error or 'no code')}. Nothing changed. Start again from the Web Director tool.</p>", 400)
    async with httpx.AsyncClient(timeout=15) as client:
        res = await client.post(env("TOKEN_URL") or "https://accounts.spotify.com/api/token", data={
            "grant_type": "authorization_code", "code": code, "redirect_uri": redirectUri(),
            "client_id": env("CLIENT_ID"), "client_secret": env("CLIENT_SECRET")})
        data = res.json() if res.headers.get("content-type", "").startswith("application/json") else {}
        if res.status_code != 200 or not data.get("refresh_token"):
            return page("Spotify didn't connect", f"<p>Nothing changed. Spotify said: {html.escape(str(data or res.text)[:300])}</p>", 502)
        me = await client.get("https://api.spotify.com/v1/me", headers={"Authorization": f"Bearer {data['access_token']}"})
    account = me.json() if me.status_code == 200 else {}
    accountId, name = account.get("id"), account.get("display_name") or account.get("id")
    known = env("SPOTIFY_ACCOUNT_ID") or readState().get("account_id")
    if not accountId or (known and accountId != known):
        return page("That's not the station's Spotify account",
                    f"<p>You signed in as <b>{html.escape(name or 'an unknown account')}</b>, so nothing changed. "
                    "Log out at <a href='https://www.spotify.com/logout/'>spotify.com/logout</a>, then try again "
                    "and sign in with the account that plays on air.</p>", 403)
    signedIn = now()
    writeState(refresh_token=data["refresh_token"], env_hash=digest(envToken()), authorized_at=signedIn.isoformat(), account_id=accountId,
               account_name=name, dead_token_hash=None, dead_since=None, last_error=None)
    print(f"SYSTEM: Spotify reconnected as {name}.")
    due = (signedIn + LIFETIME).strftime("%B %-d, %Y")
    return page("Spotify is connected",
                f"<p>kscu.org is signed in as <b>{html.escape(name)}</b> again and shows songs within a minute.</p>"
                f"<p>Spotify will ask again in six months. The Web Director tool emails you two weeks before "
                f"<b>{due}</b>. You can close this tab.</p>")
