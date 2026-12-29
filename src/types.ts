export interface Env {
  DB: D1Database;
  DISCORD_BOT_TOKEN: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_CHANNEL_ID: string;
  DISCORD_ADMIN_ROLE_ID: string;
  // Optional: channel for relayed messages. Defaults to DISCORD_CHANNEL_ID.
  DISCORD_RELAY_CHANNEL_ID?: string;
  API_TOKEN: string;
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  // Only overridden by tests.
  DISCORD_API_BASE?: string;
  GITHUB_API_BASE?: string;
}

export type QuestionStatus = "pending" | "answered";

export interface Question {
  id: string;
  bot_name: string;
  question: string;
  context: string | null;
  options: string[];
  urgent: boolean;
  status: QuestionStatus;
  answer: string | null;
  answered_by_id: string | null;
  answered_by_name: string | null;
  answered_via: string | null;
  answered_at: string | null;
  created_at: string;
  discord_channel_id: string | null;
  discord_message_id: string | null;
  github_issue_number: number | null;
  github_issue_url: string | null;
}

export interface AskInput {
  question: string;
  bot_name: string;
  context?: string | null;
  options?: string[];
  urgent?: boolean;
}

export class InputError extends Error {}
