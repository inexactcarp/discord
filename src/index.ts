import { handleApi } from "./api";
import { handleInteraction, verifyDiscordRequest } from "./discord";
import { handleMcp } from "./mcp";
import type { Env } from "./types";

async function authorized(req: Request, env: Env): Promise<boolean> {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!match || !env.API_TOKEN) return false;
  const a = new TextEncoder().encode(match[1].trim());
  const b = new TextEncoder().encode(env.API_TOKEN);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

function unauthorized(): Response {
  return Response.json({ error: "unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/" && req.method === "GET") {
      return new Response("ask-human is running. See https://github.com/inexactcarp/discord\n");
    }

    if (url.pathname === "/discord/interactions") {
      if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      const body = await verifyDiscordRequest(req, env.DISCORD_PUBLIC_KEY);
      if (body === null) return new Response("invalid request signature", { status: 401 });
      return handleInteraction(env, ctx, JSON.parse(body));
    }

    if (url.pathname === "/mcp") {
      if (!(await authorized(req, env))) return unauthorized();
      return handleMcp(req, env);
    }

    if (url.pathname.startsWith("/api/")) {
      if (!(await authorized(req, env))) return unauthorized();
      return handleApi(req, env, url);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
