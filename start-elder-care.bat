@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem -- find node -------------------------------------------
rem NOTE: this file must stay pure ASCII. cmd.exe truncates batch
rem lines containing multi-byte characters under chcp 65001, so all
rem Chinese messages are printed by node instead of echo.
set "NODE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
if not defined NODE if exist "D:\New Folder\node.exe" set "NODE=D:\New Folder\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE (
  echo [ERROR] Node.js not found.
  echo Install Node.js 24.9 or later from https://nodejs.org/
  echo [%date% %time%] node not found>> start.log
  echo.
  pause
  exit /b 1
)

rem banner.mjs prints the Chinese messages; keep this file ASCII-only.
"%NODE%" scripts\banner.mjs
echo.

rem -- first run: install dependencies ----------------------
if not exist node_modules\@deepseek-ai\dsh (
  echo First run: installing dependencies, this takes a few minutes...
  call npm install --no-fund --no-audit
  if errorlevel 1 goto :fail
  "%NODE%" scripts\dsh.mjs plugin --profile web install
  if errorlevel 1 goto :fail
)

echo Starting service. The browser will open automatically.
echo If it does not, copy the URL printed below into your browser.
echo ------------------------------------------------------------
echo.

"%NODE%" scripts\dsh.mjs web
set "CODE=%ERRORLEVEL%"

echo.
echo ------------------------------------------------------------
if not "%CODE%"=="0" (
  echo [ERROR] service exited with code %CODE%
  echo Send me the lines above, or check start.log
)
echo [%date% %time%] service exited, code %CODE%>> start.log
goto :end

:fail
echo.
echo [ERROR] setup failed. Check the messages above.

:end
echo.
pause
