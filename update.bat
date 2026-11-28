@echo off
REM Double-click to download the latest version from GitHub.
REM Your patch, scenes and settings (data folder) and logs are kept.
cd /d "%~dp0"
where git >nul 2>nul || (echo Git is not installed. Get it from https://git-scm.com/download/win & pause & exit /b 1)
echo Getting the latest version...
git pull || (echo. & echo Update failed. See the message above. & pause & exit /b 1)
echo Installing any new dependencies...
call npm install --no-audit --no-fund || (pause & exit /b 1)
echo.
echo Update complete. Double-click start.bat to run.
pause
