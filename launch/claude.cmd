@echo off
rem AI Office terminal AI (Claude) - Windows. Double-click it or use the dashboard "Terminal AI" button.
rem Runs claude in the program folder (the parent of this file). Keep this file ASCII-only: cmd reads it in the console code page.
cd /d "%~dp0.."
where claude >nul 2>nul
if errorlevel 1 (
  echo [AI Office] claude not found. Install it and register PATH as in GUIDE.html section 3, then open this again.
) else (
  call claude
)
rem Keep the window open in this folder after claude exits.
cmd /k
