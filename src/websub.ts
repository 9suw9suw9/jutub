import { createHmac, timingSafeEqual } from "node:crypto";
import type { Client } from "discord.js";
import { channels } from "./db";
import { handlePush } from "./tracker";
import { hubRequest, parsePush } from "./youtube";

const LEASE_SECONDS = 5 * 86_400; // the hub caps leases around 10 days
const RENEW_BEFORE_MS = 2 * 86_400_000;

export interface WebSubConfig {
  port: number;
  publicUrl: string; // e.g. https://bot.example.com
  secret: string;
}

let cfg: WebSubConfig;
const callback = () => `${cfg.publicUrl.replace(/\/+$/, "")}/websub`;
const channelFromTopic = (topic: string | null) => topic?.match(/channel_id=(UC[\w-]{22})/)?.[1] ?? null;

function validSignature(body: string, header: string | null): boolean {
  const [algo, sig] = (header ?? "").split("=");
  if (!algo || !sig || !["sha1", "sha256", "sha384", "sha512"].includes(algo)) return false;
  const expected = createHmac(algo, cfg.secret).update(body).digest();
  const given = Buffer.from(sig, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function startWebSub(client: Client, config: WebSubConfig) {
  cfg = config;
  Bun.serve({
    port: cfg.port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/websub") return new Response("ok");

      // hub verifying a (un)subscribe we asked for
      if (req.method === "GET") {
        const mode = url.searchParams.get("hub.mode");
        const challenge = url.searchParams.get("hub.challenge");
        const id = channelFromTopic(url.searchParams.get("hub.topic"));
        if (!challenge || !id) return new Response("bad request", { status: 400 });
        const tracked = !!channels.get(id);
        if (mode === "subscribe" && tracked) {
          const lease = Number(url.searchParams.get("hub.lease_seconds") ?? LEASE_SECONDS);
          channels.setLease(id, Date.now() + lease * 1000);
          console.log(`[websub] subscribed ${id} for ${Math.round(lease / 3600)}h`);
          return new Response(challenge);
        }
        if (mode === "unsubscribe" && !tracked) return new Response(challenge);
        return new Response("not tracked", { status: 404 });
      }

      if (req.method === "POST") {
        const body = await req.text();
        // always 2xx so the hub doesn't retry, just drop anything unsigned
        if (!validSignature(body, req.headers.get("x-hub-signature"))) {
          console.warn("[websub] dropped push with bad signature");
          return new Response(null, { status: 204 });
        }
        handlePush(client, parsePush(body));
        return new Response(null, { status: 204 });
      }

      return new Response("method not allowed", { status: 405 });
    },
  });
  console.log(`[websub] listening on :${cfg.port}, callback ${callback()}`);

  const renew = async () => {
    for (const ch of channels.all()) {
      if (ch.lease_until - Date.now() > RENEW_BEFORE_MS) continue;
      await subscribe(ch.id).catch((err) => console.error(`[websub] ${ch.name}:`, (err as Error).message));
    }
  };
  renew();
  setInterval(renew, 3_600_000);
}

export const subscribe = (channelId: string) => hubRequest("subscribe", channelId, callback(), cfg.secret, LEASE_SECONDS);
export const unsubscribe = (channelId: string) =>
  hubRequest("unsubscribe", channelId, callback(), cfg.secret, LEASE_SECONDS);
