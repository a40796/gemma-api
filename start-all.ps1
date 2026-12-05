# 啟動 Gemma API 與 Cloudflare Tunnel（開機登入時由排程自動執行）
$dir = 'C:\dev\gemma-api'
$cf = "$env:USERPROFILE\cloudflared\cloudflared.exe"

if (-not (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $dir -WindowStyle Hidden `
    -RedirectStandardOutput "$dir\server.log" -RedirectStandardError "$dir\server.err.log"
}

if (-not (Get-Process cloudflared -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath $cf -ArgumentList 'tunnel', '--protocol', 'http2', 'run', 'gemma-api' -WindowStyle Hidden `
    -RedirectStandardOutput "$dir\tunnel.out.log" -RedirectStandardError "$dir\tunnel.log"
}
