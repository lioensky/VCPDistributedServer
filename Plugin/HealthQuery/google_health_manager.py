# -*- coding: utf-8 -*-
"""
Google Health API backend for HealthQuery (replaces the legacy Fitbit Web API,
which Google shut down in late 2026).

The public methods mirror FitbitManager and return dictionaries shaped like the
old Fitbit JSON so that handlers/fitbit_handlers.py keeps its filtering logic.

API: https://health.googleapis.com/v4 (users.dataTypes.dataPoints list / dailyRollUp / rollUp)
OAuth: Google OAuth 2.0 installed-app flow with PKCE and a loopback redirect.
"""
import base64
import hashlib
import json
import os
import secrets
import sys
import threading
import time
import tempfile
import urllib.parse
import webbrowser
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from health_timezone import vcp_timezone

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
API_ROOT = 'https://health.googleapis.com/v4'
AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
TOKEN_URL = 'https://oauth2.googleapis.com/token'
SCOPES = [
    'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
    'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
    'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
    'https://www.googleapis.com/auth/googlehealth.profile.readonly',
]
ZONE_NAMES = {'LIGHT': 'Light', 'MODERATE': 'Moderate', 'VIGOROUS': 'Vigorous', 'PEAK': 'Peak'}
STAGE_KEYS = {'DEEP': 'deep', 'LIGHT': 'light', 'REM': 'rem', 'AWAKE': 'wake', 'ASLEEP': 'asleep', 'RESTLESS': 'restless'}


def _env(key, default=None):
    value = os.environ.get(key)
    return value if value not in (None, '') else default


def _timeout():
    try:
        return float(_env('GOOGLE_HEALTH_REQUEST_TIMEOUT_SECONDS', _env('FITBIT_REQUEST_TIMEOUT_SECONDS', '20')))
    except ValueError:
        return 20.0


def health_tz():
    """User civil timezone used for 'today' and day boundaries (default Asia/Shanghai)."""
    return vcp_timezone('HEALTH_TIMEZONE')


def today_str():
    return datetime.now(health_tz()).strftime('%Y-%m-%d')


def _num(value, cast=float):
    if value in (None, ''):
        return None
    try:
        return cast(value)
    except (TypeError, ValueError):
        try:
            return cast(float(value))
        except (TypeError, ValueError):
            return None


def _civil_date(date_str):
    d = datetime.strptime(date_str, '%Y-%m-%d')
    return {'year': d.year, 'month': d.month, 'day': d.day}


def _next_day(date_str):
    return (datetime.strptime(date_str, '%Y-%m-%d') + timedelta(days=1)).strftime('%Y-%m-%d')


def _civil_to_str(civil):
    if not isinstance(civil, dict) or not civil.get('date'):
        return None
    d = civil['date']
    t = civil.get('time') or {}
    return '%04d-%02d-%02dT%02d:%02d:%02d' % (
        d.get('year', 0), d.get('month', 0), d.get('day', 0),
        t.get('hours', 0), t.get('minutes', 0), t.get('seconds', 0))


def _parse_rfc3339(value):
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        # Trim fractional seconds longer than microseconds.
        head, _, tail = value.partition('.')
        zone = ''
        for sep in ('Z', '+', '-'):
            if sep in tail:
                idx = tail.index(sep)
                zone = tail[idx:]
                break
        try:
            return datetime.fromisoformat((head + zone).replace('Z', '+00:00'))
        except ValueError:
            return None


def _duration_minutes(value):
    """Google duration strings look like '3600s' or '12.5s'."""
    if not value:
        return 0
    try:
        return int(round(float(str(value).rstrip('s')) / 60.0))
    except ValueError:
        return 0


class _CallbackHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if 'code' in query or 'error' in query:
            self.server.result = {k: v[0] for k, v in query.items()}
            ok = 'code' in query
            self.send_response(200 if ok else 400)
            self.send_header('Content-type', 'text/html; charset=utf-8')
            self.end_headers()
            msg = 'Authorization successful. You can close this window and return to VCP.' if ok \
                else 'Authorization failed: %s' % query.get('error', ['unknown'])[0]
            self.wfile.write(('<html><body><h2>%s</h2></body></html>' % msg).encode('utf-8'))
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, *args):
        return


class GoogleHealthManager:
    backend = 'google_health'

    def __init__(self):
        self.client_id, self.client_secret = self._load_client()
        self.redirect_uri = _env('GOOGLE_HEALTH_REDIRECT_URI', 'http://localhost:8129/')
        token_file = _env('GOOGLE_HEALTH_TOKEN_FILE', 'google_health_tokens.json')
        self.token_file = token_file if os.path.isabs(token_file) else os.path.join(PLUGIN_DIR, token_file)
        self.tokens = self._load_tokens()
        self.errors = []

    # ---------- credentials and tokens ----------
    def _load_client(self):
        cid, secret = _env('GOOGLE_HEALTH_CLIENT_ID'), _env('GOOGLE_HEALTH_CLIENT_SECRET')
        if cid and secret:
            return cid, secret
        path = _env('GOOGLE_HEALTH_CLIENT_SECRET_FILE')
        if path and os.path.exists(path):
            try:
                with open(path, 'r', encoding='utf-8') as fh:
                    data = json.load(fh)
                inner = data.get('installed') or data.get('web') or {}
                return inner.get('client_id'), inner.get('client_secret')
            except (OSError, ValueError):
                pass
        return None, None

    def _load_tokens(self):
        if os.path.exists(self.token_file):
            try:
                with open(self.token_file, 'r', encoding='utf-8') as fh:
                    return json.load(fh)
            except (OSError, ValueError) as exc:
                print('[GoogleHealth] cannot read token file: %s' % exc, file=sys.stderr)
        return None

    def _save_tokens(self, tokens, *, refreshing=False):
        if refreshing and self.tokens:
            for key in ('refresh_token', 'scope'):
                if not tokens.get(key) and self.tokens.get(key):
                    tokens[key] = self.tokens[key]
        tokens['obtained_at'] = time.time()
        directory = os.path.dirname(os.path.abspath(self.token_file))
        with tempfile.NamedTemporaryFile(
                mode='w', encoding='utf-8', dir=directory,
                prefix='.health-oauth-', suffix='.tmp', delete=False) as fh:
            temporary_path = fh.name
            try:
                json.dump(tokens, fh, indent=2)
            except Exception:
                fh.close()
                os.unlink(temporary_path)
                raise
        try:
            os.replace(temporary_path, self.token_file)
        finally:
            if os.path.exists(temporary_path):
                os.unlink(temporary_path)
        self.tokens = tokens

    def is_authenticated(self):
        return bool(self.tokens and self.tokens.get('refresh_token'))

    def _require_client(self):
        if not self.client_id or not self.client_secret:
            raise Exception('Google OAuth client is not configured: set GOOGLE_HEALTH_CLIENT_SECRET_FILE '
                            '(Desktop OAuth client JSON) or GOOGLE_HEALTH_CLIENT_ID/SECRET in HealthQuery config.env.')

    # ---------- OAuth flow ----------
    def build_auth_request(self):
        self._require_client()
        verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).decode('ascii').rstrip('=')
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode('ascii')).digest()).decode('ascii').rstrip('=')
        state = secrets.token_urlsafe(16)
        params = {
            'client_id': self.client_id,
            'redirect_uri': self.redirect_uri,
            'response_type': 'code',
            'scope': ' '.join(SCOPES),
            'access_type': 'offline',
            'prompt': 'consent',
            'include_granted_scopes': 'false',
            'state': state,
            'code_challenge': challenge,
            'code_challenge_method': 'S256',
        }
        return AUTH_URL + '?' + urllib.parse.urlencode(params), verifier, state

    def authorize(self, open_browser=True, timeout_seconds=None):
        url, verifier, state = self.build_auth_request()
        timeout_seconds = timeout_seconds or int(_env('GOOGLE_HEALTH_AUTH_TIMEOUT_SECONDS', '600'))
        port = urllib.parse.urlparse(self.redirect_uri).port or 80
        server = HTTPServer(('localhost', port), _CallbackHandler)
        server.result = None
        server.timeout = 1
        print('[GoogleHealth] Open this URL to authorize (copy it if the browser does not open):', file=sys.stderr)
        print(url, file=sys.stderr)
        sys.stderr.flush()
        if open_browser:
            threading.Timer(0.5, lambda: webbrowser.open(url)).start()
        deadline = time.time() + timeout_seconds
        try:
            while server.result is None and time.time() < deadline:
                server.handle_request()
        finally:
            server.server_close()
        result = server.result or {}
        if not result:
            raise Exception('Authorization timed out after %s seconds.' % timeout_seconds)
        if result.get('error'):
            raise Exception('Authorization denied: %s' % result['error'])
        if result.get('state') != state:
            raise Exception('Authorization failed: state mismatch.')
        return self._exchange(result['code'], verifier)

    def exchange_code_manually(self, code, verifier=None):
        return self._exchange(code, verifier)

    def _exchange(self, code, verifier):
        self._require_client()
        data = {
            'code': code,
            'client_id': self.client_id,
            'client_secret': self.client_secret,
            'redirect_uri': self.redirect_uri,
            'grant_type': 'authorization_code',
        }
        if verifier:
            data['code_verifier'] = verifier
        resp = requests.post(TOKEN_URL, data=data, timeout=_timeout())
        if resp.status_code != 200:
            raise Exception('Token exchange failed (%s): %s' % (resp.status_code, resp.text[:300]))
        tokens = resp.json()
        if set((tokens.get('scope') or '').split()) != set(SCOPES):
            raise ValueError('Grant exactly the four requested Google Health read-only scopes, then authorize again.')
        if not tokens.get('refresh_token'):
            raise ValueError('Google did not issue an offline refresh token. Authorize again with consent.')
        self._save_tokens(tokens)
        return True

    def _refresh(self):
        self._require_client()
        if not self.is_authenticated():
            raise Exception('Not authorized for Google Health. Run authorize_google_health.bat (or trigger_auth).')
        resp = requests.post(TOKEN_URL, data={
            'client_id': self.client_id,
            'client_secret': self.client_secret,
            'refresh_token': self.tokens['refresh_token'],
            'grant_type': 'refresh_token',
        }, timeout=_timeout())
        if resp.status_code != 200:
            hint = ''
            if 'invalid_grant' in resp.text:
                hint = (' The refresh token was revoked or expired (OAuth apps in "Testing" status expire it after 7 days).'
                        ' Re-run authorize_google_health.bat; publish the OAuth app to "In production" to stop weekly expiry.')
            raise Exception('Google token refresh failed (%s).%s' % (resp.status_code, hint))
        self._save_tokens(resp.json(), refreshing=True)

    def _access_token(self):
        if not self.is_authenticated():
            raise Exception('Not authorized for Google Health. Run authorize_google_health.bat (or trigger_auth).')
        expires_in = float(self.tokens.get('expires_in', 0) or 0)
        if time.time() > float(self.tokens.get('obtained_at', 0)) + expires_in - 120:
            self._refresh()
        return self.tokens['access_token']

    # ---------- HTTP ----------
    def _call(self, method, path, params=None, body=None, retry=True):
        headers = {'Authorization': 'Bearer %s' % self._access_token()}
        url = '%s/%s' % (API_ROOT, path.lstrip('/'))
        resp = requests.request(method, url, headers=headers, params=params, json=body, timeout=_timeout())
        if resp.status_code == 401 and retry:
            self._refresh()
            return self._call(method, path, params, body, retry=False)
        if resp.status_code != 200:
            text = resp.text[:400]
            if resp.status_code == 403 and ('SERVICE_DISABLED' in text or 'has not been used' in text):
                raise Exception('Google Health API is not enabled for the OAuth client project. Enable '
                                'health.googleapis.com in Google Cloud Console, wait a minute, then retry.')
            if resp.status_code == 403 and ('DISALLOWED_OAUTH_SCOPES' in text or 'disallowed OAuth scope' in text):
                raise Exception('Google Health rejected OAuth scopes (403). In Data Access save the four Health scopes, then authorize again without incremental scopes.')
            raise Exception('Google Health API %s %s failed (HTTP %s).' % (method, path, resp.status_code))
        return resp.json() if resp.content else {}

    def _try(self, label, fn):
        try:
            return fn()
        except Exception as exc:
            self.errors.append('%s: %s' % (label, exc))
            return None

    def _daily_rollup(self, data_type, date_str):
        body = {'range': {'start': {'date': _civil_date(date_str)}, 'end': {'date': _civil_date(_next_day(date_str))}},
                'windowSizeDays': 1}
        res = self._call('POST', 'users/me/dataTypes/%s/dataPoints:dailyRollUp' % data_type, body=body)
        points = res.get('rollupDataPoints') or []
        return points[0] if points else {}

    def _list(self, data_type, flt, page_size=None):
        params = {'filter': flt}
        if page_size:
            params['pageSize'] = page_size
        res = self._call('GET', 'users/me/dataTypes/%s/dataPoints' % data_type, params=params)
        return res.get('dataPoints') or []

    def _day_bounds_utc(self, date_str):
        tz = health_tz()
        start = datetime.strptime(date_str, '%Y-%m-%d').replace(tzinfo=tz)
        end = start + timedelta(days=1)
        fmt = lambda d: d.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        return fmt(start), fmt(end)

    def _resting_hr(self, date_str):
        flt = 'daily_resting_heart_rate.date >= "%s" AND daily_resting_heart_rate.date < "%s"' % (date_str, _next_day(date_str))
        points = self._list('daily-resting-heart-rate', flt)
        for p in points:
            bpm = _num((p.get('dailyRestingHeartRate') or {}).get('beatsPerMinute'), int)
            if bpm:
                return bpm
        return None

    def _finish(self, payload, required_any):
        payload['_backend'] = self.backend
        if self.errors:
            payload['_errors'] = list(self.errors)
        if not any(required_any):
            raise Exception('Google Health returned no data. ' + ('; '.join(self.errors) if self.errors else
                            'The account may have no synced data for this date yet.'))
        return payload

    # ---------- public data methods (Fitbit-shaped) ----------
    def get_profile(self):
        return self._call('GET', 'users/me/profile')

    def get_daily_activity_summary(self, date_str):
        self.errors = []
        steps = self._try('steps', lambda: _num((self._daily_rollup('steps', date_str).get('steps') or {}).get('countSum'), int))
        dist_mm = self._try('distance', lambda: _num((self._daily_rollup('distance', date_str).get('distance') or {}).get('millimetersSum')))
        floors = self._try('floors', lambda: _num((self._daily_rollup('floors', date_str).get('floors') or {}).get('countSum'), int))
        kcal = self._try('total-calories', lambda: _num((self._daily_rollup('total-calories', date_str).get('totalCalories') or {}).get('kcalSum')))
        active = self._try('active-minutes', lambda: (self._daily_rollup('active-minutes', date_str).get('activeMinutes') or {})
                           .get('activeMinutesRollupByActivityLevel') or [])
        rhr = self._try('daily-resting-heart-rate', lambda: self._resting_hr(date_str))
        levels = {}
        for item in active or []:
            levels[item.get('activityLevel')] = _num(item.get('activeMinutesSum'), int) or 0
        summary = {
            'steps': steps or 0,
            'caloriesOut': int(round(kcal)) if kcal else 0,
            'distances': [{'activity': 'total', 'distance': round(dist_mm / 1e6, 2) if dist_mm else 0}],
            'floors': floors or 0,
            'veryActiveMinutes': levels.get('VIGOROUS', 0),
            'fairlyActiveMinutes': levels.get('MODERATE', 0),
            'lightlyActiveMinutes': levels.get('LIGHT', 0),
            'sedentaryMinutes': 0,
        }
        if rhr:
            summary['restingHeartRate'] = rhr
        return self._finish({'summary': summary, 'goals': {}, 'distance_unit': 'km'},
                            [steps, dist_mm, floors, kcal, active, rhr])

    def get_heart_rate_intraday(self, date_str, detail_level='1h'):
        self.errors = []
        rhr = self._try('daily-resting-heart-rate', lambda: self._resting_hr(date_str))
        flt = 'daily_heart_rate_zones.date >= "%s" AND daily_heart_rate_zones.date < "%s"' % (date_str, _next_day(date_str))
        zone_points = self._try('daily-heart-rate-zones', lambda: self._list('daily-heart-rate-zones', flt)) or []
        tiz = self._try('time-in-heart-rate-zone', lambda: (self._daily_rollup('time-in-heart-rate-zone', date_str)
                        .get('timeInHeartRateZone') or {}).get('timeInHeartRateZones') or [])
        minutes_by_zone = {z.get('heartRateZone'): _duration_minutes(z.get('duration')) for z in (tiz or [])}
        zones = []
        thresholds = (zone_points[0].get('dailyHeartRateZones') or {}).get('heartRateZones', []) if zone_points else []
        for z in thresholds:
            ztype = z.get('heartRateZoneType')
            zones.append({'name': ZONE_NAMES.get(ztype, ztype), 'min': _num(z.get('minBeatsPerMinute'), int),
                          'max': _num(z.get('maxBeatsPerMinute'), int), 'minutes': minutes_by_zone.pop(ztype, 0)})
        for ztype, mins in minutes_by_zone.items():
            zones.append({'name': ZONE_NAMES.get(ztype, ztype), 'minutes': mins})
        start, end = self._day_bounds_utc(date_str)
        hourly = self._try('heart-rate', lambda: self._call('POST', 'users/me/dataTypes/heart-rate/dataPoints:rollUp', body={
            'range': {'startTime': start, 'endTime': end}, 'windowSize': '3600s', 'pageSize': 48}).get('rollupDataPoints') or [])
        dataset, mins, maxs, avgs = [], [], [], []
        tz = health_tz()
        for b in hourly or []:
            hr = b.get('heartRate') or {}
            avg = _num(hr.get('beatsPerMinuteAvg'))
            if avg is None:
                continue
            ts = _parse_rfc3339(b.get('startTime'))
            dataset.append({'time': ts.astimezone(tz).strftime('%H:%M:%S') if ts else b.get('startTime'),
                            'value': int(round(avg)),
                            'min': _num(hr.get('beatsPerMinuteMin'), int), 'max': _num(hr.get('beatsPerMinuteMax'), int)})
            avgs.append(avg)
            if hr.get('beatsPerMinuteMin') is not None:
                mins.append(float(hr['beatsPerMinuteMin']))
            if hr.get('beatsPerMinuteMax') is not None:
                maxs.append(float(hr['beatsPerMinuteMax']))
        dataset.sort(key=lambda x: str(x['time']))
        value = {'heartRateZones': zones}
        if rhr:
            value['restingHeartRate'] = rhr
        stats = None
        if avgs:
            stats = {'min': int(min(mins)) if mins else int(min(avgs)), 'max': int(max(maxs)) if maxs else int(max(avgs)),
                     'avg': int(round(sum(avgs) / len(avgs))), 'sample_count': len(avgs), 'sample_unit': 'hour'}
        payload = {'activities-heart': [{'dateTime': date_str, 'value': value}],
                   'activities-heart-intraday': {'dataset': dataset, 'datasetInterval': 60, 'datasetType': 'hour'},
                   '_stats': stats}
        return self._finish(payload, [rhr, zones, avgs])

    def get_sleep_log(self, date_str):
        self.errors = []
        flt = 'sleep.interval.civil_end_time >= "%s" AND sleep.interval.civil_end_time < "%s"' % (date_str, _next_day(date_str))
        points = self._try('sleep', lambda: self._list('sleep', flt, page_size=25))
        logs, total_asleep, total_bed = [], 0, 0
        for p in points or []:
            s = p.get('sleep') or {}
            interval = s.get('interval') or {}
            summ = s.get('summary') or {}
            meta = s.get('metadata') or {}
            st, en = _parse_rfc3339(interval.get('startTime')), _parse_rfc3339(interval.get('endTime'))
            duration_ms = int((en - st).total_seconds() * 1000) if st and en else None
            asleep = _num(summ.get('minutesAsleep'), int)
            in_period = _num(summ.get('minutesInSleepPeriod'), int)
            if in_period is None and duration_ms:
                in_period = int(duration_ms / 60000)
            levels = {}
            for stage in summ.get('stagesSummary') or []:
                key = STAGE_KEYS.get(stage.get('type'))
                if key:
                    levels[key] = {'minutes': _num(stage.get('minutes'), int) or 0, 'count': _num(stage.get('count'), int) or 0}
            logs.append({
                'logId': p.get('name'),
                'dateOfSleep': date_str,
                'startTime': _civil_to_str(interval.get('civilStartTime')) or interval.get('startTime'),
                'endTime': _civil_to_str(interval.get('civilEndTime')) or interval.get('endTime'),
                'duration': duration_ms,
                'minutesAsleep': asleep,
                'timeInBed': in_period,
                'efficiency': int(round(100.0 * asleep / in_period)) if asleep and in_period else None,
                'isMainSleep': bool(meta.get('mainSleep')),
                'type': s.get('type'),
                'levels': {'summary': levels},
            })
            total_asleep += asleep or 0
            total_bed += in_period or 0
        payload = {'sleep': logs, 'summary': {'totalMinutesAsleep': total_asleep or None,
                                              'totalTimeInBed': total_bed or None, 'totalSleepRecords': len(logs)}}
        return self._finish(payload, [logs or (points is not None and not self.errors)])


if __name__ == '__main__':
    # python google_health_manager.py authorize   -> interactive browser authorization
    # python google_health_manager.py status      -> token and profile check
    sys.path.insert(0, PLUGIN_DIR)
    cfg = os.path.join(PLUGIN_DIR, 'config.env')
    if os.path.exists(cfg):
        with open(cfg, 'r', encoding='utf-8-sig') as fh:
            for line in fh:
                line = line.strip()
                if line and not line.startswith('#') and '=' in line:
                    k, v = line.split('=', 1)
                    os.environ[k.strip()] = v.strip()
    mgr = GoogleHealthManager()
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'status'
    if cmd == 'authorize':
        mgr.authorize()
        print('Authorization successful. Tokens saved to %s' % os.path.basename(mgr.token_file))
        cmd = 'status'
    if cmd == 'status':
        try:
            print(json.dumps({'authenticated': mgr.is_authenticated(), 'profile_ok': bool(mgr.get_profile())}))
        except Exception as exc:
            print(json.dumps({'authenticated': mgr.is_authenticated(), 'error': str(exc)}))
