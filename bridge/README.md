# OpenWA Command Bridge

A Node.js bridge that connects **OpenWA** (self-hosted WhatsApp API) to your Windows PC.
Send WhatsApp messages to control your computer remotely, chat with an AI assistant, or trigger custom per-sender behaviors.

---

## Architecture

```
Your Phone (WhatsApp)
        │  sends message
        ▼
OpenWA API Gateway  (Docker, port 2785)
        │  HTTP POST  X-OpenWA-Signature header (HMAC-SHA256)
        ▼
Command Bridge      (Node.js, port 4000)   ← this project
        │
        ├─ /command  → runs PowerShell on the PC
        ├─ AI text   → OpenAI GPT → replies in WhatsApp
        └─ dad joke  → icanhazdadjoke.com → replies in WhatsApp
```

---

## Prerequisites

| Requirement | Notes |
|---|---|
| Windows 10/11 | PC automation uses PowerShell and Windows APIs |
| Docker Desktop | Runs OpenWA containers |
| Node.js 18+ | For the bridge (installed on Windows) |
| OpenAI API key | Optional — needed for AI chat responses |
| A WhatsApp account | Linked to OpenWA via QR code |

---

## First-Time Setup

### 1. Start OpenWA with Docker

```powershell
cd C:\Users\crist\openwa
docker compose -f docker-compose.dev.yml up -d
```

Two containers start:
- `openwa-api` → REST API on **http://localhost:2785**
- `openwa-dashboard` → Web UI on **http://localhost:2886**

### 2. Link your WhatsApp

1. Open **http://localhost:2886** in your browser
2. Log in with the admin key (`dev-admin-key` in dev mode)
3. Create a session and scan the QR code with your phone

### 3. Configure the bridge

Copy `.env.example` to `.env` (if starting fresh) and fill in all values:

```bash
cp .env.example .env
```

See [Environment Variables](#environment-variables) below for what each field means.

### 4. Install dependencies

```powershell
cd C:\Users\crist\openwa\bridge
npm install
```

### 5. Register the webhook (one-time)

```powershell
node register-webhook.js
```

This tells OpenWA to POST to `http://host.docker.internal:4000/webhook` for every incoming WhatsApp message.

### 6. Start the bridge

> **Important:** Run the bridge as a **Windows process** (not inside WSL), otherwise Docker cannot reach it via `host.docker.internal`.

```powershell
cd C:\Users\crist\openwa\bridge
node server.js
```

---

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `OPENWA_BASE_URL` | ✅ | OpenWA API base URL. Usually `http://localhost:2785/api` |
| `OPENWA_API_KEY` | ✅ | API key created in the OpenWA dashboard (operator role is enough) |
| `OPENWA_SESSION_ID` | ✅ | UUID of the WhatsApp session (shown in the dashboard) |
| `WEBHOOK_SECRET` | ✅ | Random secret shared between OpenWA and the bridge for HMAC verification |
| `BRIDGE_PORT` | ✅ | Port the bridge listens on. Default `4000` |
| `ALLOWED_SENDERS` | ✅ | Comma-separated JIDs allowed to trigger the bot. Format: `number@c.us` or `number@lid`. The bridge also matches by phone number prefix so both `@c.us` and `@lid` variants of the same number are accepted automatically |
| `COMMAND_PREFIX` | ✅ | Prefix character for commands. Default `/` |
| `OPENAI_API_KEY` | Optional | OpenAI API key. Leave blank to disable AI responses |
| `OPENAI_MODEL` | Optional | Model to use. Default `gpt-4o-mini` |
| `AI_HISTORY_LIMIT` | Optional | Max conversation exchanges remembered per chat. Default `20` |
| `DAD_JOKE_SENDERS` | Optional | Comma-separated phone numbers (digits only, no `@c.us`) that always receive a random dad joke instead of AI |

### Example `.env`

```env
OPENWA_BASE_URL=http://localhost:2785/api
OPENWA_API_KEY=owa_k1_xxxxx
OPENWA_SESSION_ID=4be33a0f-xxxx-xxxx-xxxx-xxxxxxxxxxxx
WEBHOOK_SECRET=your-random-secret-here
BRIDGE_PORT=4000
ALLOWED_SENDERS=15551234567@c.us,15559876543@c.us
COMMAND_PREFIX=/
OPENAI_API_KEY=sk-proj-...
OPENAI_MODEL=gpt-4o-mini
AI_HISTORY_LIMIT=20
DAD_JOKE_SENDERS=15559876543
```

---

## How Messages Are Routed

```
Incoming message
      │
      ├─ Signature invalid?        → 401, ignored
      ├─ fromMe = true?            → ignored (your own outgoing messages)
      ├─ Sender not in allow-list? → ignored
      │
      ├─ Starts with "/"?          → Command handler
      ├─ Sender in DAD_JOKE_SENDERS? → Random dad joke reply
      └─ Everything else           → OpenAI GPT reply
```

---

## Commands Reference

| Command | Description |
|---|---|
| `/help` | Lists all commands |
| `/ping` | Replies `pong` — confirms the bridge is alive |
| `/sys` | Shows hostname, OS, CPU, memory, uptime |
| `/ip` | Shows public IP and local network IPs |
| `/ps [name]` | Lists running processes. Optional name filter |
| `/kill <pid\|name>` | Kills a process by PID or name |
| `/open <app>` | Opens an app (e.g. `notepad`, `calc`, `chrome`) |
| `/url <https://...>` | Opens a URL in the default browser |
| `/say <text>` | Speaks text aloud using Windows TTS |
| `/vol <0-100\|mute>` | Sets system volume or toggles mute |
| `/lock` | Locks the Windows workstation |
| `/sleep` | Puts the PC to sleep |
| `/shutdown [min]` | Schedules shutdown (default 1 min). `/shutdown cancel` aborts |
| `/screenshot` | Captures the primary monitor and sends it as an image |
| `/shell <cmd>` | Runs an arbitrary PowerShell command and returns the output |
| `/clear` | Clears the AI conversation memory for this chat |

---

## AI Chat

Any message that doesn't start with `/` (and isn't from a dad-joke sender) is forwarded to OpenAI and the reply is sent back in WhatsApp.

- **Model:** configurable via `OPENAI_MODEL` (default `gpt-4o-mini`)
- **Memory:** the last `AI_HISTORY_LIMIT` exchanges are remembered per chat
- **Context:** the AI knows your hostname, OS, today's date, and all available commands
- **Reset memory:** send `/clear`

---

## Custom Per-Sender Behaviors

### Dad Jokes

Any number listed in `DAD_JOKE_SENDERS` will receive a random dad joke (from [icanhazdadjoke.com](https://icanhazdadjoke.com)) in response to every message, regardless of content.

To add a number:
1. Add the phone number (digits only) to `DAD_JOKE_SENDERS` in `.env`
2. Add `number@c.us` to `ALLOWED_SENDERS` as well
3. Restart the bridge

---

## Security Notes

- **HMAC signature verification** — every webhook payload is verified with `HMAC-SHA256` using `WEBHOOK_SECRET`. Requests with missing or invalid signatures are rejected with `401`.
- **Allow-list** — only JIDs in `ALLOWED_SENDERS` can trigger any action. The bridge refuses to start if the list is empty.
- **`/shell` command** — executes arbitrary PowerShell. Only allow trusted numbers in `ALLOWED_SENDERS`.
- **`WEBHOOK_SECRET`** — use a long random hex string. Generate one with:
  ```powershell
  node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
  ```

---

## Troubleshooting

### `Bad signature` errors in the console
OpenWA signs payloads as `sha256=<hex>`. Make sure `WEBHOOK_SECRET` in `.env` matches the secret registered with the webhook in OpenWA. Re-run `register-webhook.js` if unsure.

### Messages arrive but are ignored (`non-allowlisted`)
WhatsApp sometimes uses `@lid` JIDs instead of `@c.us`. The bridge matches by phone number prefix automatically, but you can also explicitly add the `@lid` JID shown in the console to `ALLOWED_SENDERS`.

### `EADDRINUSE: address already in use :::4000`
Another process is holding port 4000. Kill it:
```powershell
Get-NetTCPConnection -LocalPort 4000 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

### Webhook not firing (`lastTriggeredAt` stays null)
- The bridge must run as a **Windows process**, not inside WSL — Docker's `host.docker.internal` resolves to the Windows host, not WSL.
- Verify the webhook is registered: `GET http://localhost:2785/api/webhooks` with your API key.
- Verify the session is `ready`: `GET http://localhost:2785/api/sessions/<sessionId>` with your API key.

### AI replies not working
- Check that `OPENAI_API_KEY` is set correctly in `.env` (not the placeholder).
- The bridge logs `OpenAI enabled (model: ...)` on startup if the key is loaded.

---

## Restarting After a Reboot

OpenWA containers need to be started manually after a Windows restart:

```powershell
cd C:\Users\crist\openwa
docker compose -f docker-compose.dev.yml up -d
```

Then start the bridge:

```powershell
cd C:\Users\crist\openwa\bridge
node server.js
```

The webhook registration persists in the OpenWA SQLite database and does **not** need to be re-run unless you wipe the database.

## Setup

1. **Start OpenWA**
   ```powershell
   cd ..
   docker compose -f docker-compose.dev.yml up -d
   ```
   - Dashboard: http://localhost:2886
   - API: http://localhost:2785/api

2. **In the dashboard**
   - Create a session, scan the QR code with WhatsApp on your phone.
   - Note the **session ID**.
   - Create an **API key** with the OPERATOR role. Copy it.

3. **Configure this bridge**
   ```powershell
   cd bridge
   copy .env.example .env
   notepad .env
   ```
   Fill in:
   - `OPENWA_SESSION_ID`, `OPENWA_API_KEY`
   - `WEBHOOK_SECRET` = a long random string
   - `ALLOWED_SENDERS` = your own number, e.g. `14155551234@c.us` (no `+`)

4. **Install + run**
   ```powershell
   npm install
   npm start
   ```

5. **Register the webhook** (in another terminal):
   ```powershell
   npm run register
   ```
   Because OpenWA runs in Docker, the URL uses `host.docker.internal` so the container can reach your host. That's the default in `register-webhook.js`.

## Try it
On WhatsApp, send yourself:
- `/ping` -> `pong`
- `/help` -> command list
- `/screenshot`, `/sys`, `/open notepad`, `/say hello world`

## Security notes
- The bridge ignores any sender not in `ALLOWED_SENDERS`. Keep that list tight.
- Webhook requests are HMAC-verified via `X-OpenWA-Signature`.
- `/shell` runs arbitrary PowerShell. Remove that handler from `server.js` if you don't want it.
- Never expose port 4000 to the public internet without auth.
