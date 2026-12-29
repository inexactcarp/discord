// A minimal, stateless MCP server over Streamable HTTP (JSON responses only).
import { listQuestions } from "./db";
import { ask, parseWait, publicView, validateAsk, waitForAnswer } from "./questions";
import { sendRelay, validateRelay } from "./relay";
import { InputError, type Env } from "./types";

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const PENDING_GUIDANCE =
  "Status is pending: no human has answered yet. Questions never expire. Do NOT make this decision yourself. " +
  "Continue with work that does not depend on it, or call get_answer with this id to keep waiting.";

const TOOLS = [
  {
    name: "ask_human",
    description:
      "Ask the human Admins to make a decision you should not make on your own. The question is posted in the team's " +
      "Discord decisions channel and mirrored as a GitHub issue; any member with the Admin role can answer. " +
      "Questions never expire: they stay pending until a human answers. Give 2-5 short options when the choice is " +
      "clear-cut (admins can still write a different answer). Set urgent=true only when you are blocked on something " +
      "time-sensitive: it pings every Admin. Waits up to wait_seconds for an answer, then returns the current status.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The decision needed, written so a human with no context can answer it." },
        context: { type: "string", description: "What you are working on and why this needs a human. Keep it short." },
        options: {
          type: "array",
          items: { type: "string", maxLength: 80 },
          maxItems: 20,
          description: "Answer choices shown as buttons.",
        },
        urgent: { type: "boolean", description: "Ping the Admin role. Default false." },
        bot_name: { type: "string", description: "Who is asking, e.g. 'Claude (auto-buzz deploy agent)'." },
        wait_seconds: { type: "number", description: "How long to wait for an answer now, 0-60. Default 30." },
      },
      required: ["question"],
    },
  },
  {
    name: "get_answer",
    description:
      "Check, and optionally wait for, the answer to a question asked earlier with ask_human. Returns status " +
      "'answered' with the answer, or 'pending'. Call again as often as needed: questions never expire.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The question id returned by ask_human." },
        wait_seconds: { type: "number", description: "How long to wait for an answer, 0-60. Default 30." },
      },
      required: ["id"],
    },
  },
  {
    name: "send_message",
    description:
      "Post a plain message in the team's Discord channel: no question, nothing to answer. Use it to pass along " +
      "information, or text someone should copy, for example instructions to paste into another bot. By default the " +
      "text goes in a code block so it copies exactly. Long text is split over several messages.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The message, exactly as it should be read or pasted. Up to 12000 characters." },
        title: { type: "string", description: "Short line saying what this is, e.g. 'Prompt for Dior's bot'." },
        mention_user_id: { type: "string", description: "Discord user id to notify (digits only). Optional." },
        code_block: { type: "boolean", description: "Put the text in a code block for copying. Default true." },
        bot_name: { type: "string", description: "Who is sending it." },
      },
      required: ["text"],
    },
  },
  {
    name: "list_questions",
    description: "List recent questions asked to the humans, by status.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "answered", "all"], description: "Default 'pending'." },
        limit: { type: "number", description: "1-100. Default 20." },
      },
    },
  },
];

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

function text(data: unknown, isError = false) {
  return { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }], isError };
}

function withGuidance(q: ReturnType<typeof publicView>, warnings: string[] = []) {
  return text({ ...q, ...(warnings.length ? { warnings } : {}), ...(q.status === "pending" ? { note: PENDING_GUIDANCE } : {}) });
}

async function callTool(env: Env, name: string, args: Record<string, unknown>, botHeader: string | null) {
  try {
    switch (name) {
      case "ask_human": {
        const input = validateAsk(args, botHeader);
        const wait = parseWait(args.wait_seconds, 30);
        const { question, warnings } = await ask(env, input);
        const latest = wait > 0 ? await waitForAnswer(env, question.id, wait) : question;
        return withGuidance(publicView(latest ?? question), warnings);
      }
      case "get_answer": {
        if (typeof args.id !== "string" || !args.id) throw new InputError(`"id" is required`);
        const q = await waitForAnswer(env, args.id, parseWait(args.wait_seconds, 30));
        if (!q) return text(`No question with id ${args.id}.`, true);
        return withGuidance(publicView(q));
      }
      case "send_message": {
        const sent = await sendRelay(env, validateRelay(args, botHeader));
        return text({ sent: true, messages: sent.messageIds.length, channel_id: sent.channelId });
      }
      case "list_questions": {
        const status = (args.status as string) ?? "pending";
        if (!["pending", "answered", "all"].includes(status)) throw new InputError(`bad status`);
        const limit = Math.max(1, Math.min(100, Number(args.limit ?? 20) || 20));
        const qs = await listQuestions(env.DB, status as "pending" | "answered" | "all", limit);
        return text(qs.map(publicView));
      }
      default:
        return text(`Unknown tool: ${name}`, true);
    }
  } catch (err) {
    if (err instanceof InputError) return text(err.message, true);
    throw err;
  }
}

async function handleOne(env: Env, msg: RpcMessage, botHeader: string | null): Promise<object | null> {
  const isNotification = msg.id === undefined;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });

  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return isNotification ? null : fail(-32600, "Invalid request");
  if (isNotification) return null;

  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion;
      return ok({
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ask-human", version: "0.1.0" },
        instructions:
          "Use ask_human whenever a decision should be made by a person rather than by you. Questions never expire.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      if (typeof name !== "string") return fail(-32602, "Missing tool name");
      return ok(await callTool(env, name, (msg.params?.arguments as Record<string, unknown>) ?? {}, botHeader));
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  const botHeader = req.headers.get("x-bot-name");
  const messages = Array.isArray(body) ? body : [body];
  const replies = (await Promise.all(messages.map((m) => handleOne(env, m as RpcMessage, botHeader)))).filter(Boolean);
  if (!replies.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? replies : replies[0]);
}
