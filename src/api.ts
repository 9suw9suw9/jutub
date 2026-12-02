// optional youtube data api v3 client. everything here is 1 quota unit per call.
// when no key is set, or the quota is gone, callers fall back to scraping.

const KEY = process.env.YOUTUBE_API_KEY || null;
const BASE = "https://www.googleapis.com/youtube/v3";

let disabledUntil = 0;
let disabledWhy = "";

export function enabled(): boolean {
  return !!KEY && Date.now() >= disabledUntil;
}

export function status(): string {
  if (!KEY) return "no api key, scraping only";
  if (!enabled()) return `api paused (${disabledWhy}), scraping until ${new Date(disabledUntil).toISOString()}`;
  return "using youtube data api";
}

// daily quota resets at midnight pacific time
function nextPacificMidnight(): number {
  const now = new Date();
  const pacific = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const midnight = new Date(pacific);
  midnight.setHours(24, 0, 5, 0);
  return now.getTime() + (midnight.getTime() - pacific.getTime());
}

export class ApiError extends Error {}

async function call<T>(endpoint: string, params: Record<string, string>): Promise<T> {
  if (!enabled()) throw new ApiError("api disabled");
  const url = new URL(`${BASE}/${endpoint}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", KEY!);

  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (res.ok) return res.json() as Promise<T>;

  const body: any = await res.json().catch(() => ({}));
  const reason: string = body?.error?.errors?.[0]?.reason ?? "";
  const message: string = body?.error?.message ?? res.statusText;
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded") {
    disabledUntil = nextPacificMidnight();
    disabledWhy = "daily quota used up";
    console.warn(`[api] ${status()}`);
  } else if (reason === "rateLimitExceeded" || res.status === 429) {
    disabledUntil = Date.now() + 5 * 60_000;
    disabledWhy = "rate limited";
    console.warn(`[api] ${status()}`);
  } else if (reason === "keyInvalid" || reason === "accessNotConfigured" || res.status === 403) {
    disabledUntil = Date.now() + 60 * 60_000;
    disabledWhy = `${reason || res.status}: ${message}`;
    console.error(`[api] ${status()} (check the key and that youtube data api v3 is enabled for its project)`);
  }
  throw new ApiError(`${endpoint} -> ${res.status} ${reason} ${message}`);
}

// ---------- channels ----------

export interface ApiChannel {
  id: string;
  name: string;
  avatar?: string;
}

interface ChannelsResponse {
  items?: { id: string; snippet: { title: string; thumbnails?: Record<string, { url: string }> } }[];
}

export async function channel(by: { id: string } | { handle: string } | { username: string }): Promise<ApiChannel | null> {
  const params: Record<string, string> = { part: "snippet" };
  if ("id" in by) params.id = by.id;
  else if ("handle" in by) params.forHandle = by.handle.startsWith("@") ? by.handle : `@${by.handle}`;
  else params.forUsername = by.username;
  const res = await call<ChannelsResponse>("channels", params);
  const c = res.items?.[0];
  if (!c) return null;
  const t = c.snippet.thumbnails ?? {};
  return { id: c.id, name: c.snippet.title, avatar: (t.high ?? t.medium ?? t.default)?.url };
}

// ---------- uploads playlist ----------

// every channel's uploads playlist is its id with UC swapped for UU. scheduled and live streams are in it too.
export async function latestUploads(channelId: string, max = 10): Promise<string[]> {
  const res = await call<{ items?: { contentDetails: { videoId: string } }[] }>("playlistItems", {
    part: "contentDetails",
    playlistId: "UU" + channelId.slice(2),
    maxResults: String(max),
  });
  return (res.items ?? []).map((i) => i.contentDetails.videoId);
}

// ---------- videos ----------

export interface ApiVideo {
  id: string;
  channelId: string;
  title: string;
  publishedAt: Date;
  durationSeconds: number;
  // "live" | "upcoming" | "none"
  broadcast: string;
  // set for livestreams and premieres
  live?: { scheduledStart?: Date; actualStart?: Date; actualEnd?: Date };
}

function parseDuration(iso: string): number {
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const [, d, h, min, s] = m.map((x) => Number(x ?? 0));
  return d! * 86400 + h! * 3600 + min! * 60 + s!;
}

const maybeDate = (s?: string) => (s ? new Date(s) : undefined);

// missing ids (private, deleted, not processed yet) are simply absent from the result
export async function videos(ids: string[]): Promise<Map<string, ApiVideo>> {
  const out = new Map<string, ApiVideo>();
  for (let i = 0; i < ids.length; i += 50) {
    const res = await call<{ items?: any[] }>("videos", {
      part: "snippet,contentDetails,liveStreamingDetails",
      id: ids.slice(i, i + 50).join(","),
    });
    for (const v of res.items ?? []) {
      const l = v.liveStreamingDetails;
      out.set(v.id, {
        id: v.id,
        channelId: v.snippet.channelId,
        title: v.snippet.title,
        publishedAt: new Date(v.snippet.publishedAt),
        durationSeconds: parseDuration(v.contentDetails?.duration ?? ""),
        broadcast: v.snippet.liveBroadcastContent ?? "none",
        live: l
          ? {
              scheduledStart: maybeDate(l.scheduledStartTime),
              actualStart: maybeDate(l.actualStartTime),
              actualEnd: maybeDate(l.actualEndTime),
            }
          : undefined,
      });
    }
  }
  return out;
}
