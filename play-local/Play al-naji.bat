@echo off
cd /d "%~dp0"
node play.js
if errorlevel 1 (
  echo.
  echo Node.js is required: https://nodejs.org
  pause
)
