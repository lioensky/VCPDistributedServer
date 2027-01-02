@echo off
rem HealthQuery - Google Health API authorization (replaces the legacy Fitbit flow).
rem Opens the Google consent page in the browser and waits for the localhost:8129 callback.
cd /d "%~dp0"
echo Starting Google Health authorization...
echo Sign in with the Google account that owns the Fitbit data and allow all requested scopes.
python google_health_manager.py authorize
echo.
pause
