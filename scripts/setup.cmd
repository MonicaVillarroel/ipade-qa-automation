@echo off
rem ONE command for Windows, from the project folder:  scripts\setup.cmd  [--check] [--yes]
rem It runs setup.ps1 with the execution policy bypassed for THIS process only, so no machine-wide
rem PowerShell setting has to change first. Everything else is in setup.ps1 and setup.mjs.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
exit /b %ERRORLEVEL%
