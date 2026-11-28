@echo off
REM Double-click to start the lighting controller on Windows.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get the LTS version from https://nodejs.org & pause & exit /b 1)
if not exist node_modules (echo Installing for the first time... & call npm install || (pause & exit /b 1))
start "" http://localhost:3000
node src\server.js
echo.
echo The controller has stopped. Check the logs folder for details.
pause
