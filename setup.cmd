@echo off
rem The one set-up command for Windows, from the repository root:  setup.cmd  [--check] [--yes] [--install-only]
rem   --check         look only: installs nothing; exit code 0 = ready, 1 = not ready
rem   (no flag)       list what is missing, ask ONCE for the list, then start the tool
rem   --yes           install what is missing without asking
rem Node, the packages and the Salesforce CLI go into this folder; the test browser into Playwright's cache
rem in your user folder.
rem Prepared, not yet verified on a Windows machine. The work is in scripts\setup.ps1 and scripts\setup.mjs.
call "%~dp0scripts\setup.cmd" %*
exit /b %ERRORLEVEL%
