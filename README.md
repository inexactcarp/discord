# ask-human

A shared "ask a human" service for all your AI bots. When a bot hits a decision a person should make, it asks here. The question appears in your Discord server with answer buttons, a GitHub issue is opened for it, and the first Admin to answer decides. The bot gets the answer and carries on.

Bots can also post plain messages, such as a prompt for someone to paste into another bot.

It runs as one Cloudflare Worker with a D1 database. At this scale it fits in Cloudflare's free tier.

## How it works

```mermaid
sequenceDiagram
    participant Bot as AI bot
    participant W as ask-human (Cloudflare)
    participant D as Discord #decisions
    participant G as GitHub issue
    participant A as Admin

    Bot->>W: ask_human("Deploy tonight?", options, urgent)
    W->>G: open issue (label: decision: pending)
    W->>D: post question with buttons (pings @Admin if urgent)
    W-->>Bot: waits up to 60 s, then "pending"
    A->>D: clicks "Wait until Monday"
    D->>W: button click
    W->>D: message turns green, buttons removed
    W->>G: comment with the answer, close issue
    Bot->>W: get_answer(id)
    W-->>Bot: answered: "Wait until Monday" (by Admin)
```

### A question, start to finish

1. **A bot asks.** It sends the question, plus optionally a few answer choices, a line of context, and whether it's urgent.
2. **It's posted in two places.** Your decisions channel gets a message with one button per choice and an **Other answer…** button for typing something else. A GitHub issue with the same details is opened, labeled `decision: pending`.
3. **Urgent questions ping the Admin role.** Everyone with the role gets a notification. Normal questions post without notifying anyone.
4. **An Admin answers.** Only members with the Admin role can answer. Anyone else who clicks gets a private "only Admins can answer" message, and the attempt is logged. The first answer wins: the Discord message turns green and shows who decided, the buttons disappear, and the GitHub issue gets the answer as a comment and closes.
5. **The bot gets the answer.**

### Waiting: questions never expire

A question stays pending, both in Discord and as an open GitHub issue, until a human answers it. Nothing times out.

A single request can't stay open forever, though, so each call waits at most 60 seconds (30 by default). If nobody has answered by then, the bot gets `status: "pending"` along with an instruction not to make the decision itself. It can do other work and check back with `get_answer` as often as it needs.

### Plain messages

`send_message` posts text with nothing to answer: an update, or text for someone to copy. The text goes in a code block so it copies exactly, without Discord changing the formatting. You can name one person to notify, and nothing inside the text can ping anyone else. Text longer than Discord's 2,000-character limit is split over several messages.

### Audit log

Every question, Discord post, refused click, answer, GitHub change and plain message is recorded with who did it and when. You can read it with `GET /api/audit` (see [Using it from bots](#using-it-from-bots)).

## Setup

Plan on about 20 minutes. The steps are in order, because each one needs something from the one before.

### What you need

- A Discord server where you can manage roles and channels
- A [Cloudflare account](https://dash.cloudflare.com/sign-up) (the free plan is enough)
- [Node.js](https://nodejs.org) 20 or newer on your computer
- This repo cloned to your computer: `git clone https://github.com/inexactcarp/discord`, then `cd discord`

### Values you'll collect

You'll gather these along the way. Keep them in a scratch note until step 6, and delete the note afterwards: the tokens are passwords.

| Value | Where it comes from | Where it goes |
|---|---|---|
| Channel ID | Step 1 | `DISCORD_CHANNEL_ID` in `wrangler.jsonc` |
| Admin role ID | Step 1 | `DISCORD_ADMIN_ROLE_ID` in `wrangler.jsonc` |
| Public key | Step 2 | secret `DISCORD_PUBLIC_KEY` |
| Bot token 🔒 | Step 2 | secret `DISCORD_BOT_TOKEN` |
| GitHub token 🔒 | Step 4 | secret `GITHUB_TOKEN` |
| API token 🔒 | You make it up (step 6) | secret `API_TOKEN`, and in each bot's settings |

### 1. Prepare your Discord server

1. Turn on Developer Mode so you can copy IDs: **User Settings → Advanced → Developer Mode**.
2. Create the role that can answer, if you don't have one. Name it something like `Admin` (**Server Settings → Roles → Create Role**) and give it to the people who should make decisions.
3. Create a channel for decisions, for example `#decisions`.
4. Right-click the channel → **Copy Channel ID**. Then go to **Server Settings → Roles**, right-click the Admin role → **Copy Role ID**.

### 2. Create the Discord bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Name it, for example "Ask Human".
2. On **General Information**, copy the **Public Key**.
3. On **Bot**, click **Reset Token** and copy the token. Discord only shows it once. You don't need to turn on any of the "Privileged Gateway Intents".

### 3. Add the bot to your server

1. In the Developer Portal, open **OAuth2 → URL Generator**.
2. Under **Scopes**, tick `bot`.
3. Under **Bot Permissions**, tick **View Channels**, **Send Messages**, **Embed Links** and **Mention @everyone, @here, and All Roles**.
4. Open the generated URL at the bottom, choose your server and click **Authorize**.

The mention permission is what lets urgent questions ping the Admin role. If you'd rather not grant it, untick it here and instead turn on **Allow anyone to @mention this role** in the Admin role's settings.

If `#decisions` is private, also add the bot to the channel: channel settings → **Permissions** → add the bot → allow View Channel and Send Messages.

### 4. Create the GitHub token

1. Open [new fine-grained token](https://github.com/settings/personal-access-tokens/new).
2. Name it "ask-human" and pick an expiration date. When it expires, issues stop being created until you replace it (see [Changing things later](#changing-things-later)).
3. Under **Repository access**, choose **Only select repositories** → `inexactcarp/discord`.
4. Under **Permissions → Repository permissions**, set **Issues** to **Read and write**.
5. Click **Generate token** and copy it.

To put the issues in a different repo, choose that repo here and change `GITHUB_REPO` in `wrangler.jsonc`. GitHub mirroring is optional: without a `GITHUB_TOKEN`, everything else still works.

### 5. Fill in `wrangler.jsonc`

Install the project, sign in to Cloudflare and create the database:

```bash
npm install
npx wrangler login
npx wrangler d1 create ask-human
```

The last command prints a `database_id`. Open `wrangler.jsonc` and:

- replace `00000000-0000-0000-0000-000000000000` with that `database_id`
- set `DISCORD_CHANNEL_ID` to the channel ID from step 1
- set `DISCORD_ADMIN_ROLE_ID` to the role ID from step 1
- optionally, set `DISCORD_RELAY_CHANNEL_ID` to send plain messages to a separate channel (leave it empty to use the decisions channel)

Then create the tables:

```bash
npm run db:migrate:remote
```

### 6. Add the secrets and deploy

First make up the API token, a long random string your bots will use as a password:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Then add each secret. Each command asks you to paste the value, and nothing shows as you paste:

```bash
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put API_TOKEN
```

Deploy:

```bash
npm run deploy
```

It ends by printing your Worker's address, like `https://ask-human.<your-subdomain>.workers.dev`. That's your **service URL** for the rest of this guide.

### 7. Connect Discord to the Worker

1. Back in the Developer Portal, open **General Information**.
2. Set **Interactions Endpoint URL** to your service URL followed by `/discord/interactions`, for example `https://ask-human.<your-subdomain>.workers.dev/discord/interactions`.
3. Click **Save Changes**.

When you save, Discord checks that the URL really is your bot. If it refuses, see [Troubleshooting](#troubleshooting).

### 8. Try it

Ask a test question. Replace the URL and token with yours.

macOS or Linux:

```bash
curl -X POST https://ask-human.<your-subdomain>.workers.dev/api/questions \
  -H "Authorization: Bearer <API_TOKEN>" -H "Content-Type: application/json" \
  -d '{"question":"Test: is the setup working?","options":["Yes","No"],"bot_name":"Setup test"}'
```

Windows (PowerShell):

```powershell
Invoke-RestMethod -Method Post -Uri "https://ask-human.<your-subdomain>.workers.dev/api/questions" `
  -Headers @{ Authorization = "Bearer <API_TOKEN>" } -ContentType "application/json" `
  -Body '{"question":"Test: is the setup working?","options":["Yes","No"],"bot_name":"Setup test"}'
```

You should see:

- a "❓ Decision needed" message in `#decisions` with **Yes** and **No** buttons
- a new issue in the GitHub repo, labeled `decision: pending`

Click **Yes** with your Admin account. The message should turn green, and the issue should close with your answer. Then ask someone without the Admin role to click a button on another test question: they should get a private "only Admins can answer" message.

Repeat with `"urgent":true` added to check that the Admin role gets pinged.

### 9. Connect your bots

See [Using it from bots](#using-it-from-bots) below.

## Using it from bots

Every bot uses the same service URL and API token. Give each one a name with the `X-Bot-Name` header, or the `bot_name` field, so you can tell in Discord who's asking.

### Claude (Claude Code, the Agent SDK, or anything that supports MCP)

Add the service as an MCP server. In Claude Code:

```bash
claude mcp add --transport http ask-human https://ask-human.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <API_TOKEN>" \
  --header "X-Bot-Name: Claude (auto-buzz agent)"
```

Claude then has these tools:

| Tool | What it does |
|---|---|
| `ask_human` | Posts a question (`question`, plus optional `options`, `context`, `urgent`, `bot_name`) and waits up to `wait_seconds` (default 30, max 60) for an answer |
| `get_answer` | Checks on an earlier question, optionally waiting up to `wait_seconds`; call it as often as needed |
| `send_message` | Posts a plain message (`text`, plus optional `title`, `mention_user_id`, `code_block`) with nothing to answer |
| `list_questions` | Lists `pending`, `answered` or `all` questions |

Then tell Claude when to use them, for example in the project's `CLAUDE.md`:

```md
When a decision should be made by a person (deploys, spending, deleting data, anything ambiguous or hard to undo),
use the ask_human tool instead of guessing. Mark it urgent only if you are blocked on something time-sensitive.
If the answer is still pending, keep working on anything that doesn't depend on it and check back with get_answer.
```

### Other bots (HTTP API)

```bash
# Ask a question (add "wait_seconds": 30 to wait for the answer in the same request)
curl -X POST https://ask-human.<your-subdomain>.workers.dev/api/questions \
  -H "Authorization: Bearer $API_TOKEN" -H "X-Bot-Name: GPT helper" -H "Content-Type: application/json" \
  -d '{"question":"Approve the refund for order 1182?","options":["Yes","No"],"urgent":false}'

# Check on it, waiting up to 30 seconds for an answer (max 60)
curl "https://ask-human.<your-subdomain>.workers.dev/api/questions/<id>?wait=30" -H "Authorization: Bearer $API_TOKEN"

# Send a plain message (code_block defaults to true; title and mention_user_id are optional)
curl -X POST https://ask-human.<your-subdomain>.workers.dev/api/messages \
  -H "Authorization: Bearer $API_TOKEN" -H "X-Bot-Name: Claude" -H "Content-Type: application/json" \
  -d '{"title":"Prompt for Dior'\''s bot","text":"Paste this into your bot...","mention_user_id":"123456789012345678"}'

# List pending questions (or status=answered, status=all)
curl "https://ask-human.<your-subdomain>.workers.dev/api/questions?status=pending" -H "Authorization: Bearer $API_TOKEN"

# Audit log: one question's history, or the latest events overall
curl "https://ask-human.<your-subdomain>.workers.dev/api/audit?question_id=<id>" -H "Authorization: Bearer $API_TOKEN"
curl "https://ask-human.<your-subdomain>.workers.dev/api/audit?limit=50" -H "Authorization: Bearer $API_TOKEN"
```

A question's reply looks like this:

```json
{
  "id": "qx7k2m9pa",
  "status": "answered",
  "question": "Approve the refund for order 1182?",
  "options": ["Yes", "No"],
  "urgent": false,
  "asked_by": "GPT helper",
  "answer": "Yes",
  "answered_by": "Sam",
  "answered_at": "2026-12-29T20:14:03.112Z",
  "github_issue_url": "https://github.com/inexactcarp/discord/issues/12"
}
```

To notify someone with `mention_user_id`, right-click their name in Discord → **Copy User ID**.

## Troubleshooting

| Problem | Likely cause and fix |
|---|---|
| Discord won't save the Interactions Endpoint URL | The Worker isn't deployed, the URL doesn't end in `/discord/interactions`, or `DISCORD_PUBLIC_KEY` is wrong. Re-run `npx wrangler secret put DISCORD_PUBLIC_KEY`, then `npm run deploy`, and save again. |
| Clicking a button says "This interaction failed" | The Interactions Endpoint URL isn't set or points to an old address. Check step 7. |
| No message appears in Discord | The bot isn't in the server, can't see the channel, or `DISCORD_CHANNEL_ID` is wrong. The reply's `warnings` and the audit log show the error Discord returned. |
| Urgent questions don't ping anyone | The bot lacks the "Mention All Roles" permission and the role isn't mentionable (step 3), or `DISCORD_ADMIN_ROLE_ID` is wrong. |
| An Admin is told they can't answer | They don't have the role whose ID is in `DISCORD_ADMIN_ROLE_ID`. Discord's built-in Administrator permission doesn't count, only that role. |
| No GitHub issue | The token is missing, expired, or lacks Issues: Read and write on that repo. The audit log shows GitHub's error. |
| `401 unauthorized` | The `Authorization: Bearer ...` header is missing or doesn't match `API_TOKEN`. |

To watch requests live while you test, run `npx wrangler tail`.

## Changing things later

- **Replace a token** (for example when the GitHub token expires): run `npx wrangler secret put GITHUB_TOKEN` and paste the new one. Secrets take effect right away, with no redeploy needed.
- **Change who can answer**: give or remove the Admin role in Discord, or point `DISCORD_ADMIN_ROLE_ID` at another role and run `npm run deploy`.
- **Change the channel or repo**: edit `wrangler.jsonc` and run `npm run deploy`. Questions already posted stay in the old place, but can still be answered there.
- **Cut off all bots** (if the API token leaks): set a new `API_TOKEN` and update the bots you still use.

## Development

```bash
npm run typecheck
npm test        # runs the Worker locally against fake Discord and GitHub APIs
```

## Layout

| File | Purpose |
|---|---|
| `src/index.ts` | Routes requests and checks the API token |
| `src/mcp.ts` | MCP server with the `ask_human`, `get_answer`, `send_message` and `list_questions` tools |
| `src/api.ts` | HTTP API for bots that don't use MCP |
| `src/questions.ts` | Asking, waiting, validation |
| `src/discord.ts` | Signature check, the question message, buttons, answer box, Admin check |
| `src/relay.ts` | Plain messages (`send_message`), split to fit Discord's 2,000-character limit |
| `src/github.ts` | Opens, comments on and closes issues |
| `src/db.ts` | D1 queries and the audit log |
| `migrations/` | Database schema |
