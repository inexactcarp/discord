import { audit, getQuestion, insertQuestion, newQuestionId, now, setDiscordMessage, setGithubIssue } from "./db";
import { postQuestion } from "./discord";
import { createIssue } from "./github";
import { InputError, type AskInput, type Env, type Question } from "./types";

export const MAX_WAIT_SECONDS = 60;
const POLL_MS = 2000;

function str(v: unknown, field: string, max: number, required: boolean): string | null {
  if (v === undefined || v === null || v === "") {
    if (required) throw new InputError(`"${field}" is required`);
    return null;
  }
  if (typeof v !== "string") throw new InputError(`"${field}" must be a string`);
  const t = v.trim();
  if (required && !t) throw new InputError(`"${field}" is required`);
  if (t.length > max) throw new InputError(`"${field}" must be at most ${max} characters`);
  return t || null;
}

export function validateAsk(raw: Record<string, unknown>, fallbackBotName: string | null): AskInput {
  const question = str(raw.question, "question", 3500, true)!;
  const context = str(raw.context, "context", 3000, false);
  const bot_name = str(raw.bot_name, "bot_name", 100, false) ?? fallbackBotName ?? "Unnamed bot";
  let options: string[] = [];
  if (raw.options !== undefined && raw.options !== null) {
    if (!Array.isArray(raw.options)) throw new InputError(`"options" must be an array of strings`);
    options = raw.options.map((o, i) => str(o, `options[${i}]`, 80, true)!);
    if (options.length > 20) throw new InputError(`at most 20 options`);
    if (new Set(options).size !== options.length) throw new InputError(`options must be unique`);
  }
  if (raw.urgent !== undefined && typeof raw.urgent !== "boolean") throw new InputError(`"urgent" must be true or false`);
  return { question, context, bot_name, options, urgent: raw.urgent === true };
}

export function parseWait(v: unknown, def: number): number {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new InputError(`"wait_seconds" must be a number of seconds`);
  return Math.min(n, MAX_WAIT_SECONDS);
}

/** Saves the question, opens the GitHub issue, posts it to Discord. Failures of GitHub or Discord are logged, not fatal. */
export async function ask(env: Env, input: AskInput): Promise<{ question: Question; warnings: string[] }> {
  const q: Question = {
    id: newQuestionId(),
    bot_name: input.bot_name,
    question: input.question,
    context: input.context ?? null,
    options: input.options ?? [],
    urgent: input.urgent ?? false,
    status: "pending",
    answer: null,
    answered_by_id: null,
    answered_by_name: null,
    answered_via: null,
    answered_at: null,
    created_at: now(),
    discord_channel_id: null,
    discord_message_id: null,
    github_issue_number: null,
    github_issue_url: null,
  };
  const actor = `bot:${q.bot_name}`;
  const warnings: string[] = [];

  await insertQuestion(env.DB, q);
  await audit(env.DB, q.id, "asked", actor, { question: q.question, options: q.options, urgent: q.urgent, context: q.context });

  try {
    const issue = await createIssue(env, q);
    if (issue) {
      q.github_issue_number = issue.number;
      q.github_issue_url = issue.url;
      await setGithubIssue(env.DB, q.id, issue.number, issue.url);
      await audit(env.DB, q.id, "github_issue_opened", "system", issue.url);
    }
  } catch (err) {
    warnings.push("Could not open the GitHub issue.");
    await audit(env.DB, q.id, "error", "system", `github create: ${String(err)}`);
  }

  try {
    const msg = await postQuestion(env, q);
    q.discord_channel_id = msg.channelId;
    q.discord_message_id = msg.messageId;
    await setDiscordMessage(env.DB, q.id, msg.channelId, msg.messageId);
    await audit(env.DB, q.id, "posted_discord", "system", { ...msg, pinged_admins: q.urgent });
  } catch (err) {
    warnings.push("Could not post to Discord.");
    await audit(env.DB, q.id, "error", "system", `discord post: ${String(err)}`);
  }

  return { question: q, warnings };
}

/** Waits up to `seconds` for an answer. Never marks a question as expired: it stays pending until a human answers. */
export async function waitForAnswer(env: Env, id: string, seconds: number): Promise<Question | null> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const q = await getQuestion(env.DB, id);
    if (!q || q.status === "answered" || Date.now() + POLL_MS > deadline) return q;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** The shape bots receive. */
export function publicView(q: Question) {
  return {
    id: q.id,
    status: q.status,
    question: q.question,
    options: q.options,
    urgent: q.urgent,
    asked_by: q.bot_name,
    created_at: q.created_at,
    answer: q.answer,
    answered_by: q.answered_by_name,
    answered_at: q.answered_at,
    github_issue_url: q.github_issue_url,
  };
}
