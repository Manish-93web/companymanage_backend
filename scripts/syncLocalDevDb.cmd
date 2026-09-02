@echo off
echo ==== %date% %time% ==== >> "%~dp0sync-log.txt"
"C:\Program Files\nodejs\node.exe" "%~dp0syncLocalDevDb.js" >> "%~dp0sync-log.txt" 2>&1
echo. >> "%~dp0sync-log.txt"
