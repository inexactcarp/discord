import type { Env, Question } from "./types";

function enabled(env: Env): boolean {
  return Boolean(env.GITHUB_TOKEN && env.GITHUB_REPO);
}

async function gh(env: Env, path: string, method: string, body: unknown): Promise<Response> {
  const base = env.GITHUB_API_BASE ?? "https://api.github.com";
  return fetch(`${base}/repos/${env.GITHUB_REPO}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ask-human-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

function labels(q: Question, state: "pending" | "answered"): string[] {
  return [`decision: ${state}`, ...(q.urgent ? ["urgent"] : [])];
}

export async function createIssue(env: Env, q: Question): Promise<{ number: number; url: string } | null> {
  if (!enabled(env)) return null;
  const title = `${q.urgent ? "[URGENT] " : ""}Decision needed: ${q.question.replace(/\s+/g, " ").slice(0, 120)}`;
  const parts = [
    `**Asked by:** ${q.bot_name}`,
    `**Question id:** \`${q.id}\``,
    `**Urgent:** ${q.urgent ? "yes" : "no"}`,
    "",
    "### Question",
    quote(q.question),
  ];
  if (q.context) parts.push("", "### Context", quote(q.context));
  if (q.options.length) parts.push("", "### Options", ...q.options.map((o) => `- ${o}`));
  parts.push("", "_Answer in the Discord decisions channel. This issue closes automatically when an Admin answers._");
  const body = parts.join("\n");

  let res = await gh(env, "/issues", "POST", { title, body, labels: labels(q, "pending") });
  if (res.status === 422) {
    // Labels can be refused depending on token permissions; still create the issue.
    res = await gh(env, "/issues", "POST", { title, body });
  }
  if (!res.ok) throw new Error(`GitHub create issue failed: ${res.status} ${await res.text()}`);
  const issue = (await res.json()) as { number: number; html_url: string };
  return { number: issue.number, url: issue.html_url };
}

export async function closeIssue(env: Env, q: Question): Promise<boolean> {
  if (!enabled(env) || !q.github_issue_number) return false;
  const n = q.github_issue_number;
  const comment = `✅ **Answered by ${q.answered_by_name}** via ${q.answered_via} at ${q.answered_at}:\n\n${quote(q.answer ?? "")}`;
  const c = await gh(env, `/issues/${n}/comments`, "POST", { body: comment });
  if (!c.ok) throw new Error(`GitHub comment failed: ${c.status} ${await c.text()}`);
  let res = await gh(env, `/issues/${n}`, "PATCH", {
    state: "closed",
    state_reason: "completed",
    labels: labels(q, "answered"),
  });
  if (res.status === 422) res = await gh(env, `/issues/${n}`, "PATCH", { state: "closed", state_reason: "completed" });
  if (!res.ok) throw new Error(`GitHub close failed: ${res.status} ${await res.text()}`);
  return true;
}
