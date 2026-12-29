# ask-human

A shared "ask a human" service for all your AI bots. When a bot hits a decision a person should make, it calls `ask_human`. The question shows up in a Discord channel with answer buttons, and a GitHub issue is opened for it too. Anyone with the **Admin** role can answer, and the bot gets the answer back.

- **Questions never expire.** A question stays pending, in Discord and as an open GitHub issue, until a human answers it.
- **Only Admins can answer.** Clicks from anyone else are refused privately and logged.
- **Urgent questions ping the Admin role.** Normal questions post without notifying anyone.
- **First answer wins.** The Discord message updates to show who decided what, the buttons go away, and the GitHub issue gets the answer as a comment and closes.
- **Audit log.** Every question, post, refused click, answer and issue update is recorded with who did it and when.

It runs as one Cloudflare Worker with a D1 database. At this scale it fits in Cloudflare's free tier.

## How bots use it

**Claude (Claude Code, the Agent SDK, or anything that supports MCP)** connects to the MCP endpoint and gets three tools:

| Tool | What it does |
|---|---|
| `ask_human` | Posts a question (optional `options` as buttons, `context`, `urgent`, `bot_name`) and waits up to `wait_seconds` (default 30) for an answer |
| `get_answer` | Checks or waits for the answer to an earlier question; call it as often as needed |
| `send_message` | Posts a plain message, with nothing to answer: information to pass along, or text for someone to copy (for example a prompt to paste into another bot). The text goes in a code block by default so it copies exactly, and can notify one person with `mention_user_id` |
| `list_questions` | Lists pending or answered questions |

If nobody answers within the wait, the tool returns `status: "pending"` and tells the bot not to make the decision itself.

Add it to Claude Code:

```bash
claude mcp add --transport http ask-human https://ask-human.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <API_TOKEN>" \
  --header "X-Bot-Name: Claude (auto-buzz agent)"
```

Then tell the agent when to use it, for example in the project's `CLAUDE.md`:

```md
When a decision should be made by a person (deploys, spending, deleting data, anything ambiguous or hard to undo),
use the ask_human tool instead of guessing. Mark it urgent only if you are blocked on something time-sensitive.
```

**Other bots** can use the plain HTTP API with the same token:

```bash
# Ask (add "wait_seconds": 30 to wait for an answer in the same request)
curl -X POST https://ask-human.<your-subdomain>.workers.dev/api/questions \
  -H "Authorization: Bearer $API_TOKEN" -H "X-Bot-Name: GPT helper" -H "Content-Type: application/json" \
  -d '{"question":"Approve the refund for order 1182?","options":["Yes","No"],"urgent":false}'

# Check or wait for the answer (up to 60 seconds per request)
curl "https://ask-human.<your-subdomain>.workers.dev/api/questions/<id>?wait=30" -H "Authorization: Bearer $API_TOKEN"

# Send a plain message (code_block defaults to true; mention_user_id is optional)
curl -X POST https://ask-human.<your-subdomain>.workers.dev/api/messages \
  -H "Authorization: Bearer $API_TOKEN" -H "X-Bot-Name: Claude" -H "Content-Type: application/json" \
  -d '{"title":"Prompt for Dior'\''s bot","text":"Paste this into your bot...","mention_user_id":"123456789012345678"}'

# Pending questions, and the audit log
curl "https://ask-human.<your-subdomain>.workers.dev/api/questions?status=pending" -H "Authorization: Bearer $API_TOKEN"
curl "https://ask-human.<your-subdomain>.workers.dev/api/audit?question_id=<id>" -H "Authorization: Bearer $API_TOKEN"
```

## Setup

### 1. Discord

1. In the [Discord Developer Portal](https://discord.com/developers/applications), click **New Application**.
2. On **General Information**, copy the **Public Key** (used for `DISCORD_PUBLIC_KEY`).
3. On **Bot**, click **Reset Token** and copy it (used for `DISCORD_BOT_TOKEN`). No privileged intents are needed.
4. On **OAuth2 > URL Generator**, tick the `bot` scope and these permissions: View Channels, Send Messages, Embed Links, Mention @everyone, @here, and All Roles. Open the generated link to add the bot to your server.
5. In Discord, turn on **User Settings > Advanced > Developer Mode**. Then right-click your decisions channel and copy its ID, and copy the Admin role's ID from **Server Settings > Roles**.

To send plain messages to a different channel than questions, add `DISCORD_RELAY_CHANNEL_ID` under `"vars"` in `wrangler.jsonc`. To find someone's user id for `mention_user_id`, right-click their name and choose **Copy User ID**.

The "Mention All Roles" permission is what lets urgent questions ping the Admin role. If you'd rather not grant it, turn on "Allow anyone to @mention this role" for the Admin role instead.

### 2. GitHub

Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with access to only `inexactcarp/discord` and **Issues: Read and write** (used for `GITHUB_TOKEN`). To mirror issues into a different repo, change `GITHUB_REPO` in `wrangler.jsonc`.

### 3. Deploy to Cloudflare

```bash
npm install
npx wrangler login
npx wrangler d1 create ask-human              # copy the database_id into wrangler.jsonc
npm run db:migrate:remote
# put your channel id and Admin role id in wrangler.jsonc under "vars", then:
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put API_TOKEN             # any long random string, e.g. from: openssl rand -hex 32
npm run deploy
```

### 4. Connect Discord to the Worker

Back on the Developer Portal's **General Information** page, set **Interactions Endpoint URL** to
`https://ask-human.<your-subdomain>.workers.dev/discord/interactions` and save. Discord checks the URL when you save, so the Worker has to be deployed first.

## Development

```bash
npm run typecheck
npm test        # runs the Worker locally against fake Discord and GitHub APIs
```

## Layout

| File | Purpose |
|---|---|
| `src/index.ts` | Routes requests and checks the API token |
| `src/mcp.ts` | MCP server with the `ask_human`, `get_answer`, `list_questions` tools |
| `src/api.ts` | HTTP API for bots that don't use MCP |
| `src/questions.ts` | Asking, waiting, validation |
| `src/discord.ts` | Signature check, the question message, buttons, answer modal, Admin check |
| `src/relay.ts` | Plain messages (`send_message`), split to fit Discord's 2000-character limit |
| `src/github.ts` | Opens, comments on and closes issues |
| `src/db.ts` | D1 queries and the audit log |
| `migrations/` | Database schema |
