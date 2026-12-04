@echo off
rem Starts Jack. Close this window (the X) to stop him: he leaves the call and saves what he learned.
title Jack
cd /d "%~dp0"
node --disable-warning=ExperimentalWarning src/index.js
if errorlevel 1 pause
