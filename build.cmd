@echo off
cd /d "%~dp0"
if not exist dist\app\payload mkdir dist\app\payload || exit /b 1
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /out:dist\app\payload\claude-wechat.exe src\launcher.cs || exit /b 1
node build-sdk.cjs || exit /b 1
copy /y src\workbench.js dist\app\payload\ >nul || exit /b 1
copy /y src\desk.js dist\app\payload\ >nul || exit /b 1
copy /y src\vault.js dist\app\payload\ >nul || exit /b 1
copy /y src\paseo.js dist\app\payload\ >nul || exit /b 1
copy /y src\bot.js dist\app\payload\ >nul || exit /b 1
copy /y src\formats.js dist\app\payload\ >nul || exit /b 1
copy /y src\ui.html dist\app\payload\ >nul || exit /b 1
copy /y src\frames.ps1 dist\app\payload\ >nul || exit /b 1
copy /y src\manifest.json dist\app\ >nul || exit /b 1
C:\Windows\System32\tar.exe -a -c -f dist\claude-wechat.zip -C dist\app manifest.json payload/claude-wechat.exe payload/bot.js payload/paseo.js payload/workbench.js payload/desk.js payload/vault.js payload/paseo-sdk.cjs payload/NOTICE.txt payload/formats.js payload/ui.html payload/frames.ps1 || exit /b 1
echo OK dist\claude-wechat.zip
