@echo off
setlocal
set "REPO_ROOT=%~dp0"
if "%REPO_ROOT:~-1%"=="\" set "REPO_ROOT=%REPO_ROOT:~0,-1%"
if not defined DSH_HOME set "DSH_HOME=%REPO_ROOT%\.dsh"
set "DSH_BIN=%REPO_ROOT%\node_modules\.bin\dsh.cmd"
if not exist "%DSH_BIN%" if defined DSH_ROOT set "DSH_BIN=%DSH_ROOT%\node_modules\.bin\dsh.cmd"
call "%DSH_BIN%" --profile headless --patch "%REPO_ROOT%\spec2rtl-dsh-hooks\cordis.multiagent.patch.yml" %*
