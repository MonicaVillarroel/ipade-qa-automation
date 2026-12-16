@echo off
rem Run a command of this project with the project's own Node and Salesforce CLI on the PATH.
rem   tool.cmd doctor                    = npm run doctor
rem   tool.cmd test:run -- example-story = npm run test:run -- example-story
rem   tool.cmd npm ci      tool.cmd node -v      tool.cmd sf org list
rem Needed only where set-up installed Node into .node-runtime (no Node of the machine's own): there a plain
rem npm is not found, and a PATH set by setup.cmd does not outlive that command. Prepared, not verified on Windows.
setlocal
cd /d "%~dp0"
rem The machine's own Node wins when it is new enough (24 or newer); otherwise the project's own goes in front.
set "RLM_NODE_OK="
for /f "tokens=1 delims=." %%v in ('node -v 2^>nul') do set "RLM_NODE_MAJOR=%%v"
if defined RLM_NODE_MAJOR set "RLM_NODE_MAJOR=%RLM_NODE_MAJOR:v=%"
if defined RLM_NODE_MAJOR if %RLM_NODE_MAJOR% GEQ 24 set "RLM_NODE_OK=1"
if not defined RLM_NODE_OK if exist "%~dp0.node-runtime\node.exe" set "PATH=%~dp0.node-runtime;%PATH%"
if exist "%~dp0.sf-cli\node_modules\.bin" set "PATH=%PATH%;%~dp0.sf-cli\node_modules\.bin"
if "%~1"=="" (
  echo usage: tool.cmd ^<npm script^> [-- args]   ^|   tool.cmd npm^|node^|npx^|sf^|git ^<args^>
  exit /b 2
)
if /i "%~1"=="npm" goto direct
if /i "%~1"=="node" goto direct
if /i "%~1"=="npx" goto direct
if /i "%~1"=="sf" goto direct
if /i "%~1"=="git" goto direct
call npm run %*
exit /b %ERRORLEVEL%
:direct
call %*
exit /b %ERRORLEVEL%
