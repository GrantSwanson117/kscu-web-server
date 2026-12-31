"""Reconnecting Spotify from the Web Director tool. Run with the other tests (no Spotify account needed)."""
import os, sys, time
from urllib.parse import parse_qs, urlparse

import httpx, pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import spotifyAuth

KEY = "test-key-" + "x" * 40
AUTH = {"Authorization": f"Bearer {KEY}"}


class FakeSpotify:
    """Stands in for accounts.spotify.com and api.spotify.com."""
    def __init__(self, account="kscu-station", refresh="new-refresh"):
        self.account, self.refresh, self.calls = account, refresh, []

    def handler(self, request: httpx.Request):
        self.calls.append(str(request.url))
        if request.url.path == "/api/token":
            return httpx.Response(200, json={"access_token": "access", "refresh_token": self.refresh})
        if request.url.path == "/v1/me":
            return httpx.Response(200, json={"id": self.account, "display_name": self.account.upper()})
        return httpx.Response(404)


@pytest.fixture
def spotify(monkeypatch):
    fake = FakeSpotify()
    real = httpx.AsyncClient
    monkeypatch.setattr(spotifyAuth.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(fake.handler), **kw))
    return fake


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for name, value in {"SCHEDULE_SYNC_KEY": KEY, "CLIENT_ID": "id", "CLIENT_SECRET": "secret",
                        "TOKEN_URL": "https://accounts.spotify.com/api/token", "SPOTIFY_REFRESH_TOKEN": "env-refresh"}.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("SPOTIFY_ACCOUNT_ID", raising=False)
    app = FastAPI()
    app.include_router(spotifyAuth.router)
    return TestClient(app, follow_redirects=False)


def signIn(client):
    """Follow the status link to Spotify and come back with a code, like a browser would."""
    link = client.get("/spotify/status", headers=AUTH).json()["sign_in_url"]
    res = client.get(urlparse(link).path + "?" + urlparse(link).query)
    assert res.status_code == 307
    state = parse_qs(urlparse(res.headers["location"]).query)["state"][0]
    return client.get("/spotify/callback", params={"code": "abc", "state": state})


def test_status_needs_the_key(client):
    assert client.get("/spotify/status").status_code == 401
    assert client.get("/spotify/status", headers={"Authorization": "Bearer nope"}).status_code == 401


def test_status_before_any_sign_in_here(client, spotify):
    body = client.get("/spotify/status", headers=AUTH).json()
    assert body["connected"] is True and body["authorized_at"] is None and body["days_left"] is None
    assert body["account"] == "KSCU-STATION"          # learned from the token kscu.org already uses
    assert spotifyAuth.refreshToken() == "new-refresh"  # Spotify's rotated token was kept


def test_sign_in_saves_the_token_and_starts_the_clock(client, spotify):
    spotifyAuth.writeState(account_id="kscu-station")
    res = signIn(client)
    assert res.status_code == 200 and "Spotify is connected" in res.text
    assert spotifyAuth.refreshToken() == "new-refresh"
    body = client.get("/spotify/status", headers=AUTH).json()
    assert body["connected"] and body["days_left"] in (179, 180)


def test_wrong_account_is_refused(client, spotify):
    spotifyAuth.writeState(account_id="kscu-station")
    spotify.account = "someone-else"
    res = signIn(client)
    assert res.status_code == 403 and "not the station" in res.text
    assert spotifyAuth.refreshToken() == "env-refresh"


def test_links_must_be_signed_and_fresh(client):
    assert client.get("/spotify/start?t=123.abc").status_code == 403
    assert client.get("/spotify/start").status_code == 403
    old = spotifyAuth.sign("start", int(time.time()) - 5)
    assert client.get(f"/spotify/start?t={old}").status_code == 403
    callbackState = spotifyAuth.sign("start", int(time.time()) + 60)   # a start link isn't a callback state
    assert client.get("/spotify/callback", params={"code": "x", "state": callbackState}).status_code == 403


def test_dead_token_stops_retries_until_reconnected(client, spotify):
    spotifyAuth.markDead("env-refresh", '{"error":"invalid_grant"}')
    assert spotifyAuth.isDead(spotifyAuth.refreshToken())
    body = client.get("/spotify/status", headers=AUTH).json()
    assert body["connected"] is False and "invalid_grant" in body["error"]
    spotifyAuth.writeState(account_id="kscu-station")
    signIn(client)
    assert not spotifyAuth.isDead(spotifyAuth.refreshToken())
    assert client.get("/spotify/status", headers=AUTH).json()["connected"] is True


def test_server_refresh_uses_new_token_and_stops_on_invalid_grant(client):
    import asyncio
    from queryService import QueryService
    replies = [httpx.Response(200, json={"access_token": "a1"}),
               httpx.Response(400, text='{"error":"invalid_grant","error_description":"Refresh token revoked"}')]
    seen = []

    def handler(request):
        seen.append(parse_qs(request.content.decode())["refresh_token"][0])
        return replies.pop(0)

    qs = object.__new__(QueryService)   # skip the database setup
    qs.refreshToken, qs.tokenURL, qs.clientID, qs.clientSecret = "env-refresh", "https://accounts.spotify.com/api/token", "id", "secret"

    async def run():
        qs.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        assert await qs.getAccessToken() == "a1"
        assert await qs.getAccessToken() == "a1"            # cached, no second call
        spotifyAuth.writeState(refresh_token="reconnected", env_hash=spotifyAuth.digest("env-refresh"))  # what /spotify/callback does
        with pytest.raises(RuntimeError):
            await qs.getAccessToken()                       # new token tried at once; Spotify says it's dead
        with pytest.raises(RuntimeError, match="run out"):
            await qs.getAccessToken()                       # and it doesn't ask Spotify again
    asyncio.run(run())
    assert seen == ["env-refresh", "reconnected"]


def test_a_newer_env_token_wins(client, spotify, monkeypatch):
    spotifyAuth.writeState(account_id="kscu-station")
    signIn(client)
    assert spotifyAuth.refreshToken() == "new-refresh"
    monkeypatch.setenv("SPOTIFY_REFRESH_TOKEN", "from-the-script")   # someone used spotifyGetRefreshToken.py
    assert spotifyAuth.refreshToken() == "from-the-script"
    assert client.get("/spotify/status", headers=AUTH).json()["days_left"] is None
