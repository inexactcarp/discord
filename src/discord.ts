import { audit, getQuestion, recordAnswer } from "./db";
import { closeIssue } from "./github";
import type { Env, Question } from "./types";

const COLOR = { pending: 0xf1c40f, urgent: 0xe74c3c, answered: 0x2ecc71 };
const EPHEMERAL = 64;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2) throw new Error("bad hex");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Returns the raw body if Discord's Ed25519 signature is valid, otherwise null. */
export async function verifyDiscordRequest(req: Request, publicKey: string): Promise<string | null> {
  const signature = req.headers.get("x-signature-ed25519");
  const timestamp = req.headers.get("x-signature-timestamp");
  const body = await req.text();
  if (!signature || !timestamp || !publicKey) return null;
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + body),
    );
    return ok ? body : null;
  } catch {
    return null;
  }
}

function buttonRows(q: Question) {
  const rows: unknown[] = [];
  for (let i = 0; i < q.options.length; i += 5) {
    rows.push({
      type: 1,
      components: q.options.slice(i, i + 5).map((label, j) => ({
        type: 2,
        style: 1,
        label: truncate(label, 80),
        custom_id: `a:${q.id}:${i + j}`,
      })),
    });
  }
  rows.push({
    type: 1,
    components: [
      { type: 2, style: 2, label: q.options.length ? "Other answer…" : "Answer…", custom_id: `o:${q.id}` },
    ],
  });
  return rows;
}

export function questionMessage(env: Env, q: Question) {
  const pending = q.status === "pending";
  const fields: { name: string; value: string; inline?: boolean }[] = [
    { name: "Asked by", value: truncate(q.bot_name, 1024), inline: true },
  ];
  if (q.github_issue_url) {
    fields.push({ name: "GitHub", value: `[Issue #${q.github_issue_number}](${q.github_issue_url})`, inline: true });
  }
  if (q.context) fields.push({ name: "Context", value: truncate(q.context, 1024) });
  if (!pending) {
    fields.push({ name: "Answer", value: truncate(q.answer ?? "", 1024) });
    fields.push({ name: "Answered by", value: `<@${q.answered_by_id}>`, inline: true });
  }

  const pingAdmins = pending && q.urgent && Boolean(env.DISCORD_ADMIN_ROLE_ID);
  return {
    content: pingAdmins ? `<@&${env.DISCORD_ADMIN_ROLE_ID}> urgent decision needed` : "",
    allowed_mentions: pingAdmins ? { roles: [env.DISCORD_ADMIN_ROLE_ID] } : { parse: [] },
    embeds: [
      {
        title: pending ? (q.urgent ? "🚨 Urgent decision needed" : "❓ Decision needed") : "✅ Decision made",
        description: truncate(q.question, 4000),
        color: pending ? (q.urgent ? COLOR.urgent : COLOR.pending) : COLOR.answered,
        fields,
        footer: { text: `${q.id} · only Admins can answer · stays open until answered` },
        timestamp: q.created_at,
      },
    ],
    components: pending ? buttonRows(q) : [],
  };
}

export async function discordPost(
  env: Env,
  channelId: string,
  payload: unknown,
): Promise<{ channelId: string; messageId: string }> {
  const base = env.DISCORD_API_BASE ?? "https://discord.com/api/v10";
  const res = await fetch(`${base}/channels/${channelId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "DiscordBot (https://github.com/inexactcarp/discord, 0.1.0)",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Discord post failed: ${res.status} ${await res.text()}`);
  const msg = (await res.json()) as { id: string; channel_id: string };
  return { channelId: msg.channel_id, messageId: msg.id };
}

export function postQuestion(env: Env, q: Question): Promise<{ channelId: string; messageId: string }> {
  return discordPost(env, env.DISCORD_CHANNEL_ID, questionMessage(env, q));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function ephemeral(content: string): Response {
  return json({ type: 4, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
}

interface Interaction {
  type: number;
  data?: {
    custom_id?: string;
    components?: { components?: { custom_id?: string; value?: string }[] }[];
  };
  member?: { roles?: string[]; nick?: string | null; user?: DiscordUser };
  user?: DiscordUser;
}
interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
}

export async function handleInteraction(env: Env, ctx: ExecutionContext, interaction: Interaction): Promise<Response> {
  if (interaction.type === 1) return json({ type: 1 }); // PING

  if (interaction.type !== 3 && interaction.type !== 5) return ephemeral("Unsupported interaction.");

  const user = interaction.member?.user ?? interaction.user;
  if (!user) return ephemeral("Could not tell who you are.");
  const name = interaction.member?.nick || user.global_name || user.username;
  const actor = `discord:${user.id} (${name})`;

  const [kind, qid, index] = (interaction.data?.custom_id ?? "").split(":");
  if (!qid) return ephemeral("Unknown action.");
  const q = await getQuestion(env.DB, qid);
  if (!q) return ephemeral("That question no longer exists.");
  if (q.status !== "pending") return ephemeral(`Already answered by ${q.answered_by_name}: ${truncate(q.answer ?? "", 1500)}`);

  // Only DMs have no member; answering must happen in the server, by an Admin.
  const roles = interaction.member?.roles ?? [];
  if (!env.DISCORD_ADMIN_ROLE_ID || !roles.includes(env.DISCORD_ADMIN_ROLE_ID)) {
    await audit(env.DB, qid, "answer_rejected", actor, "missing Admin role");
    return ephemeral("Only members with the Admin role can answer decisions.");
  }

  if (kind === "o") {
    return json({
      type: 9, // MODAL
      data: {
        custom_id: `m:${qid}`,
        title: "Answer this decision",
        components: [
          {
            type: 1,
            components: [
              {
                type: 4,
                custom_id: "answer",
                style: 2,
                label: "Your answer",
                required: true,
                max_length: 1000,
                placeholder: truncate(q.question, 100),
              },
            ],
          },
        ],
      },
    });
  }

  let answer: string | undefined;
  if (kind === "a") {
    answer = q.options[Number(index)];
    if (answer === undefined) return ephemeral("Unknown option.");
  } else if (kind === "m") {
    answer = interaction.data?.components?.[0]?.components?.find((c) => c.custom_id === "answer")?.value?.trim();
    if (!answer) return ephemeral("The answer was empty.");
  } else {
    return ephemeral("Unknown action.");
  }

  const updated = await recordAnswer(env.DB, qid, answer, user.id, name, "discord");
  if (!updated) {
    const current = await getQuestion(env.DB, qid);
    return ephemeral(`Someone answered just before you: ${current?.answered_by_name}: ${truncate(current?.answer ?? "", 1500)}`);
  }
  await audit(env.DB, qid, "answered", actor, { answer, via: kind === "a" ? "button" : "text" });

  ctx.waitUntil(
    closeIssue(env, updated)
      .then((closed) => (closed ? audit(env.DB, qid, "github_issue_closed", "system", updated.github_issue_url) : undefined))
      .catch((err) => audit(env.DB, qid, "error", "system", `github close: ${String(err)}`)),
  );

  return json({ type: 7, data: questionMessage(env, updated) }); // UPDATE_MESSAGE
}
