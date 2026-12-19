@echo off
setlocal
set "NODE_EXE=node"
where node >nul 2>nul || set "NODE_EXE=%APPDATA%\fnm\aliases\default\node.exe"
if /i "%~1"=="acp" set "AXET_ACP_GOOSE_COMPAT=1"
"%NODE_EXE%" "%~dp0bin\axt-acp.mjs" %*
