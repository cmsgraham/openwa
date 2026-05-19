// OpenWA -> Local PC command bridge
// Receives WhatsApp messages via OpenWA webhook, runs whitelisted commands, replies.
// Non-command messages are routed to OpenAI for a conversational AI response.

import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import OpenAI from 'openai';

const execP = promisify(exec);

const {
  OPENWA_BASE_URL,
  OPENWA_API_KEY,
  OPENWA_SESSION_ID,
  WEBHOOK_SECRET,
  BRIDGE_PORT = '4000',
  ALLOWED_SENDERS = '',
  COMMAND_PREFIX = '/',
  OPENAI_API_KEY,
  OPENAI_MODEL = 'gpt-4o-mini',
  AI_HISTORY_LIMIT = '20',
  DAD_JOKE_SENDERS = '',
} = process.env;

if (!OPENWA_BASE_URL || !OPENWA_API_KEY || !OPENWA_SESSION_ID || !WEBHOOK_SECRET) {
  console.error('Missing required env vars. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const allowList = new Set(
  ALLOWED_SENDERS.split(',').map((s) => s.trim()).filter(Boolean),
);
if (allowList.size === 0) {
  console.error('SECURITY: ALLOWED_SENDERS is empty. Refusing to start.');
  process.exit(1);
}

// Numbers (digit part only) that always get a dad joke reply
const dadJokeSenders = new Set(
  DAD_JOKE_SENDERS.split(',').map((s) => s.trim().split('@')[0]).filter(Boolean),
);

// ---------- OpenAI setup ----------
let openai = null;
if (OPENAI_API_KEY && !OPENAI_API_KEY.startsWith('sk-replace')) {
  openai = new OpenAI({ apiKey: OPENAI_API_KEY });
  console.log(`OpenAI enabled (model: ${OPENAI_MODEL})`);
} else {
  console.warn('OpenAI disabled — set OPENAI_API_KEY in .env to enable AI responses.');
}

// Conversation history per chatId: Map<chatId, Array<{role, content}>>
const conversations = new Map();
const historyLimit = parseInt(AI_HISTORY_LIMIT, 10) * 2; // pairs

const SYSTEM_PROMPT = `You are a helpful AI assistant embedded in WhatsApp on the user's personal PC.
You have access to a set of PC automation commands the user can invoke with a / prefix.
Available commands: /help, /ping, /sys, /ip, /ps [name], /kill <pid|name>, /open <app>, /url <https://...>, /say <text>, /vol <0-100|mute>, /lock, /sleep, /shutdown [min], /screenshot, /shell <powershell>.
When relevant, suggest these commands to the user. Keep replies concise and conversational.
Today's date: ${new Date().toDateString()}. Running on host: ${os.hostname()} (${os.platform()}).`;

// ---------- OpenWA REST helpers ----------
async function sendText(chatId, text) {
  const url = `${OPENWA_BASE_URL}/sessions/${OPENWA_SESSION_ID}/messages/send-text`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': OPENWA_API_KEY },
    body: JSON.stringify({ chatId, text }),
  });
  if (!res.ok) {
    console.error('sendText failed', res.status, await res.text());
  }
}

async function sendImage(chatId, filePath, caption = '') {
  const data = await fs.readFile(filePath);
  const url = `${OPENWA_BASE_URL}/sessions/${OPENWA_SESSION_ID}/messages/send-image`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': OPENWA_API_KEY },
    body: JSON.stringify({
      chatId,
      media: { mimetype: 'image/png', data: data.toString('base64'), filename: path.basename(filePath) },
      caption,
    }),
  });
  if (!res.ok) console.error('sendImage failed', res.status, await res.text());
}

// ---------- Command handlers ----------
const handlers = {
  help: async (_args, ctx) => {
    await sendText(
      ctx.chatId,
      [
        'Available commands:',
        '/help               - this message',
        '/ping               - reply pong',
        '/sys                - system info',
        '/ip                 - public + local IP',
        '/ps [name]          - list processes (optional filter)',
        '/kill <pid|name>    - kill a process',
        '/open <app>         - open an app (notepad, calc, chrome, ...)',
        '/url <https://...>  - open a URL in default browser',
        '/say <text>         - speak text via Windows TTS',
        '/vol <0-100|mute>   - set volume / mute',
        '/lock               - lock workstation',
        '/sleep              - put PC to sleep',
        '/shutdown [min]     - schedule shutdown (default 1 min, /shutdown cancel)',
        '/screenshot         - capture & send primary monitor',
        '/shell <command>    - run PowerShell (DANGEROUS, allow-list only)',
        '/clear              - clear AI conversation memory',
        '',
        'Any other message is answered by AI 🤖',
      ].join('\n'),
    );
  },

  ping: async (_a, ctx) => sendText(ctx.chatId, 'pong'),

  sys: async (_a, ctx) => {
    const mem = `${Math.round((os.totalmem() - os.freemem()) / 1e9 * 10) / 10}/${Math.round(os.totalmem() / 1e9 * 10) / 10} GB`;
    const up = Math.round(os.uptime() / 60);
    await sendText(
      ctx.chatId,
      `Host: ${os.hostname()}\nOS: ${os.platform()} ${os.release()}\nCPU: ${os.cpus()[0].model}\nMem: ${mem}\nUptime: ${up} min`,
    );
  },

  ip: async (_a, ctx) => {
    let pub = 'n/a';
    try {
      pub = (await (await fetch('https://api.ipify.org')).text()).trim();
    } catch {}
    const ifs = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => `${i.address}`);
    await sendText(ctx.chatId, `Public: ${pub}\nLocal: ${ifs.join(', ') || 'n/a'}`);
  },

  ps: async (args, ctx) => {
    const filter = args.join(' ');
    const ps = filter
      ? `Get-Process | Where-Object { $_.ProcessName -like '*${filter.replace(/'/g, "''")}*' } | Select-Object -First 20 Id,ProcessName,@{n='MB';e={[int]($_.WorkingSet/1MB)}}`
      : `Get-Process | Sort-Object WS -Descending | Select-Object -First 15 Id,ProcessName,@{n='MB';e={[int]($_.WorkingSet/1MB)}}`;
    const out = await runPS(`${ps} | Format-Table -AutoSize | Out-String`);
    await sendText(ctx.chatId, '```\n' + out.slice(0, 3500) + '\n```');
  },

  kill: async (args, ctx) => {
    const target = args[0];
    if (!target) return sendText(ctx.chatId, 'Usage: /kill <pid|name>');
    const cmd = /^\d+$/.test(target)
      ? `Stop-Process -Id ${target} -Force`
      : `Stop-Process -Name '${target.replace(/'/g, "''")}' -Force`;
    try {
      await runPS(cmd);
      await sendText(ctx.chatId, `Killed: ${target}`);
    } catch (e) {
      await sendText(ctx.chatId, `Failed: ${e.message}`);
    }
  },

  open: async (args, ctx) => {
    const app = args.join(' ');
    if (!app) return sendText(ctx.chatId, 'Usage: /open <app>');
    spawn('cmd', ['/c', 'start', '', app], { detached: true, stdio: 'ignore' }).unref();
    await sendText(ctx.chatId, `Opened: ${app}`);
  },

  url: async (args, ctx) => {
    const u = args[0];
    if (!u || !/^https?:\/\//i.test(u)) return sendText(ctx.chatId, 'Usage: /url <https://...>');
    spawn('cmd', ['/c', 'start', '', u], { detached: true, stdio: 'ignore' }).unref();
    await sendText(ctx.chatId, `Opened: ${u}`);
  },

  say: async (args, ctx) => {
    const text = args.join(' ').replace(/"/g, '');
    if (!text) return sendText(ctx.chatId, 'Usage: /say <text>');
    await runPS(`Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak("${text}")`);
    await sendText(ctx.chatId, 'Spoken.');
  },

  vol: async (args, ctx) => {
    const v = args[0];
    if (v === 'mute') {
      await runPS(`(New-Object -ComObject WScript.Shell).SendKeys([char]173)`);
      return sendText(ctx.chatId, 'Toggled mute.');
    }
    const n = parseInt(v, 10);
    if (Number.isNaN(n) || n < 0 || n > 100) return sendText(ctx.chatId, 'Usage: /vol <0-100|mute>');
    // Each VolumeDown SendKey = 2 steps. Reset to 0 then step up.
    await runPS(
      `$w = New-Object -ComObject WScript.Shell; 1..50 | ForEach-Object { $w.SendKeys([char]174) }; 1..${Math.round(
        n / 2,
      )} | ForEach-Object { $w.SendKeys([char]175) }`,
    );
    await sendText(ctx.chatId, `Volume ~${n}%`);
  },

  lock: async (_a, ctx) => {
    await runPS('rundll32.exe user32.dll,LockWorkStation');
    await sendText(ctx.chatId, 'Locked.');
  },

  sleep: async (_a, ctx) => {
    await sendText(ctx.chatId, 'Sleeping...');
    spawn('cmd', ['/c', 'rundll32.exe', 'powrprof.dll,SetSuspendState', '0,1,0'], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  },

  shutdown: async (args, ctx) => {
    if (args[0] === 'cancel') {
      await runPS('shutdown /a');
      return sendText(ctx.chatId, 'Shutdown cancelled.');
    }
    const min = parseInt(args[0] || '1', 10);
    const sec = Math.max(1, min * 60);
    await runPS(`shutdown /s /t ${sec}`);
    await sendText(ctx.chatId, `Shutdown in ${min} min. Send "/shutdown cancel" to abort.`);
  },

  screenshot: async (_a, ctx) => {
    const file = path.join(os.tmpdir(), `owa-shot-${Date.now()}.png`);
    const ps = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing;
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;
$bmp = New-Object Drawing.Bitmap $b.Width,$b.Height;
$g = [Drawing.Graphics]::FromImage($bmp);
$g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size);
$bmp.Save('${file.replace(/\\/g, '\\\\')}',[Drawing.Imaging.ImageFormat]::Png);`;
    await runPS(ps);
    await sendImage(ctx.chatId, file, 'screenshot');
    fs.unlink(file).catch(() => {});
  },

  shell: async (args, ctx) => {
    const cmd = args.join(' ');
    if (!cmd) return sendText(ctx.chatId, 'Usage: /shell <powershell command>');
    try {
      const out = await runPS(cmd, 15000);
      await sendText(ctx.chatId, '```\n' + (out.slice(0, 3500) || '(no output)') + '\n```');
    } catch (e) {
      await sendText(ctx.chatId, `Error: ${e.message.slice(0, 1500)}`);
    }
  },

  clear: async (_a, ctx) => {
    conversations.delete(ctx.chatId);
    await sendText(ctx.chatId, 'Conversation memory cleared.');
  },
};

async function runPS(script, timeout = 10000) {
  const { stdout, stderr } = await execP(
    `powershell -NoProfile -NonInteractive -Command "${script.replace(/"/g, '\\"')}"`,
    { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
  );
  return (stdout || stderr || '').toString();
}

// ---------- Dad joke handler ----------
async function getDadJoke() {
  const res = await fetch('https://icanhazdadjoke.com/', {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Dad joke API error: ${res.status}`);
  const json = await res.json();
  return json.joke;
}

// ---------- AI handler ----------
async function handleAI(chatId, userText) {
  if (!openai) {
    return 'AI is not configured. Ask the owner to set OPENAI_API_KEY in the bridge .env file.';
  }

  // Build / update conversation history for this chat
  if (!conversations.has(chatId)) {
    conversations.set(chatId, []);
  }
  const history = conversations.get(chatId);
  history.push({ role: 'user', content: userText });

  // Trim oldest pairs if over limit
  while (history.length > historyLimit) {
    history.splice(0, 2);
  }

  try {
    const completion = await openai.chat.completions.create({
      model: OPENAI_MODEL,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...history],
      max_tokens: 1024,
      temperature: 0.7,
    });

    const reply = completion.choices[0]?.message?.content?.trim() ?? '(no response)';
    history.push({ role: 'assistant', content: reply });
    return reply;
  } catch (e) {
    console.error('OpenAI error:', e.message);
    return `AI error: ${e.message.slice(0, 200)}`;
  }
}

// ---------- Webhook receiver ----------
const app = express();

// We need the raw body for signature verification.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
    limit: '20mb',
  }),
);

function verifySignature(req) {
  if (!WEBHOOK_SECRET) return true;
  const sig = req.header('X-OpenWA-Signature');
  if (!sig) return false;
  // OpenWA sends "sha256=<hex>" — strip the prefix before comparing.
  const sigHex = sig.startsWith('sha256=') ? sig.slice(7) : sig;
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(req.rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sigHex, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

app.post('/webhook', async (req, res) => {
  if (!verifySignature(req)) {
    console.warn('Bad signature from', req.ip);
    return res.status(401).send('bad signature');
  }
  // Ack fast — webhooks retry on non-2xx.
  res.status(200).send('ok');

  const { event, data } = req.body || {};
  if (event !== 'message.received') return;
  if (!data || data.fromMe) return;

  const from = data.from;
  const chatId = data.chatId || from;
  const body = (data.body || '').trim();

  if (!allowList.has(from)) {
    // Also check by stripping suffix (@c.us / @lid) — same number, different JID format
    const fromNum = from.split('@')[0];
    const matchedByNum = [...allowList].some(entry => entry.split('@')[0] === fromNum);
    if (!matchedByNum) {
      console.log(`Ignored message from non-allowlisted ${from}: ${body.slice(0, 60)}`);
      return;
    }
  }
  if (!body.startsWith(COMMAND_PREFIX)) {
    const fromNum = from.split('@')[0];
    if (dadJokeSenders.has(fromNum)) {
      // Special sender — always reply with a dad joke
      console.log(`[dadjoke] ${from} -> ${body.slice(0, 60)}`);
      try {
        const joke = await getDadJoke();
        await sendText(chatId, joke);
      } catch (e) {
        console.error('Dad joke error', e);
        await sendText(chatId, "Why don't scientists trust atoms? Because they make up everything! 😄");
      }
      return;
    }
    // Not a command — route to AI
    console.log(`[ai] ${from} -> ${body.slice(0, 80)}`);
    const reply = await handleAI(chatId, body);
    await sendText(chatId, reply);
    return;
  }

  const [cmd, ...args] = body.slice(COMMAND_PREFIX.length).split(/\s+/);
  const handler = handlers[cmd.toLowerCase()];
  console.log(`[cmd] ${from} -> ${cmd} ${args.join(' ')}`);
  if (!handler) {
    await sendText(chatId, `Unknown command: ${cmd}. Try /help`);
    return;
  }
  try {
    await handler(args, { chatId, from, raw: data });
  } catch (e) {
    console.error('handler error', e);
    await sendText(chatId, `Error: ${e.message}`.slice(0, 1500));
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(parseInt(BRIDGE_PORT, 10), () => {
  console.log(`Command bridge listening on http://localhost:${BRIDGE_PORT}/webhook`);
  console.log(`Allow-list: ${[...allowList].join(', ')}`);
});
