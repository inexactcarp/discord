// Plain messages: text a bot (or you, through a bot) wants someone to read or copy, e.g. to paste into another bot.
import { audit } from "./db";
import { discordPost } from "./discord";
import { InputError, type Env } from "./types";

const DISCORD_LIMIT = 2000;
const MAX_TEXT = 12000;
const FENCE = 8; // "```\n" + "\n```"

export interface RelayInput {
  text: string;
  bot_name: string;
  title: string | null;
  mention_user_id: string | null;
  code_block: boolean;
}

export function validateRelay(raw: Record<string, unknown>, fallbackBotName: string | null): RelayInput {
  if (typeof raw.text !== "string" || !raw.text.trim()) throw new InputError(`"text" is required`);
  if (raw.text.length > MAX_TEXT) throw new InputError(`"text" must be at most ${MAX_TEXT} characters`);
  const opt = (v: unknown, field: string, max: number) => {
    if (v === undefined || v === null || v === "") return null;
    if (typeof v !== "string") throw new InputError(`"${field}" must be a string`);
    if (v.trim().length > max) throw new InputError(`"${field}" must be at most ${max} characters`);
    return v.trim() || null;
  };
  const mention = opt(raw.mention_user_id, "mention_user_id", 25);
  if (mention && !/^\d{15,22}$/.test(mention)) {
    throw new InputError(`"mention_user_id" must be a Discord user id (digits only)`);
  }
  if (raw.code_block !== undefined && typeof raw.code_block !== "boolean") {
    throw new InputError(`"code_block" must be true or false`);
  }
  return {
    // Keep the text exactly as given (only trailing whitespace trimmed) so it pastes cleanly.
    text: raw.text.replace(/\s+$/, ""),
    bot_name: opt(raw.bot_name, "bot_name", 100) ?? fallbackBotName ?? "Unnamed bot",
    title: opt(raw.title, "title", 200),
    mention_user_id: mention,
    code_block: raw.code_block !== false,
  };
}

/** Splits text into pieces of at most `size` characters, preferring line breaks. */
function split(text: string, firstSize: number, size: number): string[] {
  const out: string[] = [];
  let rest = text;
  let limit = firstSize;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
    limit = size;
  }
  out.push(rest);
  return out;
}

export async function sendRelay(env: Env, input: RelayInput): Promise<{ channelId: string; messageIds: string[] }> {
  const channel = env.DISCORD_RELAY_CHANNEL_ID || env.DISCORD_CHANNEL_ID;
  // A text that itself contains ``` would break the code block, so send it as-is instead.
  const fenced = input.code_block && !input.text.includes("```");

  const header =
    `📨 **Message from ${input.bot_name}**` +
    (input.mention_user_id ? ` for <@${input.mention_user_id}>` : "") +
    (input.title ? `: ${input.title}` : "") +
    (fenced ? " (copy the block below)" : "") +
    "\n";
  const extra = fenced ? FENCE : 0;
  const pieces = split(input.text, DISCORD_LIMIT - header.length - extra, DISCORD_LIMIT - extra);

  const messageIds: string[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const body = fenced ? "```\n" + pieces[i] + "\n```" : pieces[i];
    const res = await discordPost(env, channel, {
      content: (i === 0 ? header : "") + body,
      // Only the named person is notified; nothing in the text can ping anyone.
      allowed_mentions: i === 0 && input.mention_user_id ? { users: [input.mention_user_id] } : { parse: [] },
    });
    messageIds.push(res.messageId);
  }

  await audit(env.DB, null, "message_sent", `bot:${input.bot_name}`, {
    channel,
    message_ids: messageIds,
    title: input.title,
    mention_user_id: input.mention_user_id,
    text: input.text,
  });
  return { channelId: channel, messageIds };
}
