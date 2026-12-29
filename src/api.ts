// Plain HTTP API, for bots that don't speak MCP.
import { listAudit, listQuestions } from "./db";
import { ask, parseWait, publicView, validateAsk, waitForAnswer } from "./questions";
import { sendRelay, validateRelay } from "./relay";
import { InputError, type Env } from "./types";

export async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  try {
    const path = url.pathname.replace(/\/+$/, "");

    if (path === "/api/questions" && req.method === "POST") {
      const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object") throw new InputError("Body must be a JSON object");
      const input = validateAsk(raw, req.headers.get("x-bot-name"));
      const wait = parseWait(raw.wait_seconds, 0);
      const { question, warnings } = await ask(env, input);
      const latest = wait > 0 ? await waitForAnswer(env, question.id, wait) : question;
      return Response.json({ question: publicView(latest ?? question), warnings }, { status: 201 });
    }

    if (path === "/api/questions" && req.method === "GET") {
      const status = url.searchParams.get("status") ?? "pending";
      if (!["pending", "answered", "all"].includes(status)) throw new InputError("bad status");
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 50) || 50));
      const qs = await listQuestions(env.DB, status as "pending" | "answered" | "all", limit);
      return Response.json({ questions: qs.map(publicView) });
    }

    const m = /^\/api\/questions\/([a-z0-9]+)$/.exec(path);
    if (m && req.method === "GET") {
      const q = await waitForAnswer(env, m[1], parseWait(url.searchParams.get("wait"), 0));
      if (!q) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({ question: publicView(q) });
    }

    if (path === "/api/messages" && req.method === "POST") {
      const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object") throw new InputError("Body must be a JSON object");
      const sent = await sendRelay(env, validateRelay(raw, req.headers.get("x-bot-name")));
      return Response.json({ sent: true, channel_id: sent.channelId, message_ids: sent.messageIds }, { status: 201 });
    }

    if (path === "/api/audit" && req.method === "GET") {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100));
      return Response.json({ entries: await listAudit(env.DB, url.searchParams.get("question_id"), limit) });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    if (err instanceof InputError) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
}
