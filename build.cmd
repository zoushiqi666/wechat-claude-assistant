@echo off
cd /d "%~dp0"
if exist dist rmdir /s /q dist
mkdir dist\app\payload
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /out:dist\app\payload\claude-wechat.exe src\launcher.cs || exit /b 1
copy /y src\bot.js dist\app\payload\ >nul
copy /y src\formats.js dist\app\payload\ >nul
copy /y src\ui.html dist\app\payload\ >nul
copy /y src\frames.ps1 dist\app\payload\ >nul
copy /y src\manifest.json dist\app\ >nul
C:\Windows\System32\tar.exe -a -c -f dist\claude-wechat.zip -C dist\app manifest.json payload || exit /b 1
echo OK dist\claude-wechat.zip
