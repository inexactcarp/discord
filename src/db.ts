import type { Question, QuestionStatus } from "./types";

interface QuestionRow extends Omit<Question, "options" | "urgent"> {
  options: string;
  urgent: number;
}

function fromRow(row: QuestionRow): Question {
  return { ...row, options: JSON.parse(row.options || "[]"), urgent: row.urgent === 1 };
}

export function now(): string {
  return new Date().toISOString();
}

const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export function newQuestionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let id = "q";
  for (const b of bytes) id += ID_ALPHABET[b % ID_ALPHABET.length];
  return id;
}

export async function insertQuestion(db: D1Database, q: Question): Promise<void> {
  await db
    .prepare(
      `INSERT INTO questions (id, bot_name, question, context, options, urgent, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .bind(q.id, q.bot_name, q.question, q.context, JSON.stringify(q.options), q.urgent ? 1 : 0, q.created_at)
    .run();
}

export async function getQuestion(db: D1Database, id: string): Promise<Question | null> {
  const row = await db.prepare(`SELECT * FROM questions WHERE id = ?`).bind(id).first<QuestionRow>();
  return row ? fromRow(row) : null;
}

export async function listQuestions(
  db: D1Database,
  status: QuestionStatus | "all",
  limit: number,
): Promise<Question[]> {
  const stmt =
    status === "all"
      ? db.prepare(`SELECT * FROM questions ORDER BY created_at DESC LIMIT ?`).bind(limit)
      : db.prepare(`SELECT * FROM questions WHERE status = ? ORDER BY created_at DESC LIMIT ?`).bind(status, limit);
  const { results } = await stmt.all<QuestionRow>();
  return results.map(fromRow);
}

export async function setDiscordMessage(db: D1Database, id: string, channelId: string, messageId: string) {
  await db
    .prepare(`UPDATE questions SET discord_channel_id = ?, discord_message_id = ? WHERE id = ?`)
    .bind(channelId, messageId, id)
    .run();
}

export async function setGithubIssue(db: D1Database, id: string, number: number, url: string) {
  await db
    .prepare(`UPDATE questions SET github_issue_number = ?, github_issue_url = ? WHERE id = ?`)
    .bind(number, url, id)
    .run();
}

/** Records the answer only if the question is still pending. Returns the updated question, or null if someone else got there first. */
export async function recordAnswer(
  db: D1Database,
  id: string,
  answer: string,
  byId: string,
  byName: string,
  via: string,
): Promise<Question | null> {
  const res = await db
    .prepare(
      `UPDATE questions
          SET status = 'answered', answer = ?, answered_by_id = ?, answered_by_name = ?, answered_via = ?, answered_at = ?
        WHERE id = ? AND status = 'pending'`,
    )
    .bind(answer, byId, byName, via, now(), id)
    .run();
  if (res.meta.changes !== 1) return null;
  return getQuestion(db, id);
}

export async function audit(
  db: D1Database,
  questionId: string | null,
  event: string,
  actor: string | null,
  detail?: unknown,
): Promise<void> {
  const text = detail === undefined ? null : typeof detail === "string" ? detail : JSON.stringify(detail);
  await db
    .prepare(`INSERT INTO audit_log (question_id, event, actor, detail, at) VALUES (?, ?, ?, ?, ?)`)
    .bind(questionId, event, actor, text, now())
    .run();
}

export interface AuditEntry {
  id: number;
  question_id: string | null;
  event: string;
  actor: string | null;
  detail: string | null;
  at: string;
}

export async function listAudit(db: D1Database, questionId: string | null, limit: number): Promise<AuditEntry[]> {
  const stmt = questionId
    ? db.prepare(`SELECT * FROM audit_log WHERE question_id = ? ORDER BY id ASC LIMIT ?`).bind(questionId, limit)
    : db.prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?`).bind(limit);
  const { results } = await stmt.all<AuditEntry>();
  return results;
}
