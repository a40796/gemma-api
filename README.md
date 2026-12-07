# 言の葉 · kotonoha

用 Gemma 的 AI 聊天服務與 API，需要時會自動上網查資料再回答。

🔗 **[Live demo](https://ai.kansoapp.org)** · [API 文件](https://ai.kansoapp.org/docs) · [OpenAPI](https://ai.kansoapp.org/openapi.json)

> 註冊需要邀請碼。

把 Ollama 上的 Gemma 模型包成有登入驗證的 HTTP API：

- 聊天介面：`/`（和紙風格、Markdown、來源引用、串流回答）
- API 文件：`/docs`（OpenAPI：`/openapi.json`）
- 網路搜尋：模型自己判斷何時要查（Tavily 或維基百科）

## 安裝與啟動

```powershell
cd C:\dev\gemma-api
npm install
copy .env.example .env   # 第一次：複製後填入自己的值
npm start
```

需要 Ollama 在執行中（`ollama list` 看得到 `gemma4:latest`）。

## .env 設定

| 變數 | 說明 |
|---|---|
| `PORT` | 預設 3000 |
| `JWT_SECRET` | JWT 簽章金鑰，至少 32 字元 |
| `API_USERNAME` / `API_PASSWORD` | 管理員帳密（改這裡就能換密碼，改完重啟） |
| `REGISTRATION` | 註冊模式：`open`（任何人）、`invite`（需邀請碼，預設）、`closed`（關閉） |
| `INVITE_CODE` | `invite` 模式的邀請碼，把它給你想邀請的人 |
| `OLLAMA_MODEL` | 預設模型，`gemma4:latest` |
| `ALLOWED_MODELS` | 允許呼叫的模型，逗號分隔 |
| `OLLAMA_URL` | 預設 `http://127.0.0.1:11434` |
| `JWT_EXPIRES_IN` | token 有效時間，預設 `1h` |
| `WEB_SEARCH` | 設成 `off` 可關閉網路搜尋，預設開啟 |
| `TAVILY_API_KEY` | 選填，[Tavily](https://app.tavily.com) 搜尋 API key（免費方案每月 1000 次）。沒設定時改用維基百科 |
| `ASSISTANT_NAME` | 助理的名字，預設 `言の葉 Kotonoha` |
| `OLLAMA_KEEP_ALIVE` | 模型留在記憶體多久，預設 `-1`（一直留著，回答比較快） |
| `TZ_NAME` | 告訴模型「現在時間」用的時區，預設 `Asia/Taipei` |
| `CORS_ORIGIN` | 選填，允許跨網域呼叫的網站，如 `https://kansoapp.org` |

伺服器只聽 `127.0.0.1`，外部流量只能從 Cloudflare Tunnel 進來；Ollama 的 11434 埠不對外。

## 端點

| 方法 | 路徑 | 驗證 | 說明 |
|---|---|---|---|
| POST | `/api/register` | 否 | 註冊新帳號 |
| GET | `/api/auth/config` | 否 | 目前註冊模式 |
| POST | `/api/login` | 否 | 帳密換 JWT |
| GET | `/api/me` | 是 | 目前使用者 |
| POST | `/api/chat` | 是 | 對話（`prompt` 或 `messages`，可 `stream: true`） |
| GET | `/api/models` | 是 | 可用模型 |
| GET | `/api/health` | 否 | 健康檢查 |

詳細請看 `/docs`。

## 使用者

註冊的使用者存在 `data/users.json`，密碼用 scrypt 雜湊，不存明碼。要停用某人，在他那筆加上 `"disabled": true`；要刪除就把那筆拿掉，然後重啟伺服器。這個檔案請不要分享出去。

## Cloudflare Tunnel

設定檔在 `%USERPROFILE%\.cloudflared\config.yml`，tunnel 名稱 `gemma-api`，把 `ai.kansoapp.org` 轉到 `http://localhost:3000`。

```powershell
cloudflared tunnel run gemma-api   # 手動執行
```
