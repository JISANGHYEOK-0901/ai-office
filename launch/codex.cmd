@echo off
rem AI Office terminal AI (Codex) - Windows. Double-click it or use the dashboard "Terminal AI" button.
rem Runs codex in the program folder (the parent of this file). Keep this file ASCII-only: cmd reads it in the console code page.
cd /d "%~dp0.."
where codex >nul 2>nul
if errorlevel 1 (
  echo [AI Office] codex not found. Install it and register PATH as in GUIDE.html section 3, then open this again.
) else (
  call codex
)
rem Keep the window open in this folder after codex exits.
cmd /k
