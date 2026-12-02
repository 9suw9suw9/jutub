// youtube side. no api key: websub push for uploads, channel page html for live status and posts.
// the html parts depend on youtube's internal page data and can break when they change it.

import * as api from "./api";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const HEADERS = {
  "User-Agent": UA,
  "Accept-Language": "en-US,en;q=0.9",
  // skips the eu cookie consent interstitial
  Cookie: "SOCS=CAI; CONSENT=YES+1",
};

async function get(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: { ...HEADERS, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
}

async function getText(url: string): Promise<string> {
  const res = await get(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.text();
}

// pulls a json object literal out of a page, starting at the first "{" after `marker`
export function extractJson(html: string, marker: string): any | null {
  const at = html.indexOf(marker);
  if (at === -1) return null;
  const start = html.indexOf("{", at + marker.length);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function* walk(node: any, key: string): Generator<any> {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const v of node) yield* walk(v, key);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === key) yield v;
    else yield* walk(v, key);
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function runsText(t: any): string {
  if (!t) return "";
  if (typeof t.simpleText === "string") return t.simpleText;
  if (Array.isArray(t.runs)) return t.runs.map((r: any) => r.text ?? "").join("");
  return "";
}

function lastThumb(thumbs: any): string | undefined {
  const list = thumbs?.thumbnails;
  if (!Array.isArray(list) || !list.length) return undefined;
  let url: string = list[list.length - 1].url;
  if (url.startsWith("//")) url = "https:" + url;
  return url;
}

// ---------- channel resolution ----------

export interface ChannelInfo {
  id: string;
  name: string;
  avatar?: string;
}

const CHANNEL_ID_RE = /^UC[\w-]{22}$/;

// accepts: UC… id, @handle, handle, or any youtube channel/video url
export async function resolveChannel(input: string): Promise<ChannelInfo> {
  input = input.trim();
  let url: string;
  if (CHANNEL_ID_RE.test(input)) url = `https://www.youtube.com/channel/${input}`;
  else if (/^https?:\/\//i.test(input)) url = input;
  else if (/^(www\.)?(m\.)?youtube\.com\//i.test(input)) url = `https://${input}`;
  else url = `https://www.youtube.com/@${input.replace(/^@/, "")}`;

  const parsed = new URL(url);
  if (!/(^|\.)youtube\.com$|^youtu\.be$/i.test(parsed.hostname)) {
    throw new Error("that doesn't look like a youtube link");
  }

  if (api.enabled()) {
    const found = await resolveViaApi(parsed).catch((err) => {
      console.warn("[api] resolve failed, scraping instead:", (err as Error).message);
      return undefined;
    });
    if (found) return found;
    if (found === null) throw new Error("couldn't find that channel");
  }

  const res = await get(url);
  if (res.status === 404) throw new Error("couldn't find that channel");
  if (res.status === 429) throw new Error("youtube is rate limiting me, try the @handle instead of a video link");
  if (!res.ok) throw new Error(`youtube said ${res.status}`);
  const html = await res.text();

  const isWatch = /^\/(watch|shorts\/|live\/)/.test(parsed.pathname) || parsed.hostname === "youtu.be";
  const id = isWatch
    ? // on a video page the first channel id in the page data is the uploader's
      (html.match(/<meta itemprop="channelId" content="(UC[\w-]{22})"/)?.[1] ??
      html.match(/"channelId":"(UC[\w-]{22})"/)?.[1])
    : (html.match(/"externalId":"(UC[\w-]{22})"/)?.[1] ??
      html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1] ??
      html.match(/<meta itemprop="identifier" content="(UC[\w-]{22})"/)?.[1]);
  if (!id) throw new Error("couldn't find a channel id on that page");
  const channelHtml = isWatch ? await getText(`https://www.youtube.com/channel/${id}`).catch(() => "") : html;

  const name =
    decodeEntities(channelHtml.match(/<meta property="og:title" content="([^"]*)"/)?.[1] ?? "") ||
    id;
  const avatar = channelHtml.match(/<meta property="og:image" content="([^"]*)"/)?.[1];

  return { id, name, avatar };
}

// null = definitely not found, undefined = this url shape needs scraping
async function resolveViaApi(url: URL): Promise<ChannelInfo | null | undefined> {
  const path = url.pathname;
  let videoId: string | null = null;
  if (url.hostname === "youtu.be") videoId = path.slice(1).split("/")[0] || null;
  else if (path === "/watch") videoId = url.searchParams.get("v");
  else videoId = path.match(/^\/(?:shorts|live)\/([\w-]{11})/)?.[1] ?? null;

  if (videoId) {
    const v = (await api.videos([videoId])).get(videoId);
    return v ? api.channel({ id: v.channelId }) : null;
  }
  const id = path.match(/^\/channel\/(UC[\w-]{22})/)?.[1];
  if (id) return api.channel({ id });
  const handle = path.match(/^\/(@[^/]+)/)?.[1];
  if (handle) return api.channel({ handle: decodeURIComponent(handle) });
  const user = path.match(/^\/user\/([^/]+)/)?.[1];
  if (user) return api.channel({ username: user });
  return undefined; // /c/custom-name and friends
}

// ---------- websub ----------
// youtube's hub pushes an atom entry whenever a video is published or its title/description changes.
// it also fires for scheduled streams and premieres, so entries get classified against the channel tabs.

export const HUB = "https://pubsubhubbub.appspot.com/subscribe";

export function topicFor(channelId: string): string {
  return `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`;
}

export interface PushEntry {
  videoId: string;
  channelId: string;
  title: string;
  published: Date;
}

export function parsePush(xml: string): PushEntry[] {
  const out: PushEntry[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1]!;
    const videoId = e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1];
    const channelId = e.match(/<yt:channelId>([^<]+)<\/yt:channelId>/)?.[1];
    if (!videoId || !channelId) continue;
    out.push({
      videoId,
      // the hub has been seen sending ids without the UC prefix
      channelId: channelId.startsWith("UC") ? channelId : `UC${channelId}`,
      title: decodeEntities(e.match(/<title>([^<]*)<\/title>/)?.[1] ?? ""),
      published: new Date(e.match(/<published>([^<]+)<\/published>/)?.[1] ?? 0),
    });
  }
  return out;
}

export async function hubRequest(
  mode: "subscribe" | "unsubscribe",
  channelId: string,
  callback: string,
  secret: string,
  leaseSeconds: number,
): Promise<void> {
  const body = new URLSearchParams({
    "hub.mode": mode,
    "hub.topic": topicFor(channelId),
    "hub.callback": callback,
    "hub.verify": "async",
    "hub.secret": secret,
    "hub.lease_seconds": String(leaseSeconds),
  });
  const res = await fetch(HUB, { method: "POST", body, signal: AbortSignal.timeout(20_000) });
  if (res.status !== 202 && res.status !== 204) {
    throw new Error(`hub ${mode} ${channelId} -> ${res.status} ${await res.text().catch(() => "")}`);
  }
}

// ---------- channel tabs (videos / streams) ----------
// watch pages get a "confirm you're not a bot" wall on server ips, channel tabs don't

export interface TabItem {
  videoId: string;
  title: string;
  // live = live badge (stream or premiere happening now), done = has a duration, other = upcoming / unknown
  state: "live" | "done" | "other";
}

export async function fetchTab(channelId: string, tab: "videos" | "streams"): Promise<TabItem[]> {
  const html = await getText(`https://www.youtube.com/channel/${channelId}/${tab}`);
  const data = extractJson(html, "ytInitialData =");
  if (!data) throw new Error(`no ytInitialData on ${tab} tab`);
  const out: TabItem[] = [];
  for (const l of walk(data, "lockupViewModel")) {
    if (!l?.contentId || l.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") continue;
    const badges = [...walk(l, "thumbnailBadgeViewModel")];
    let state: TabItem["state"] = "other";
    if (badges.some((b) => b?.badgeStyle === "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE")) state = "live";
    else if (badges.some((b) => /^\d+(:\d\d)+$/.test(b?.text ?? ""))) state = "done";
    out.push({
      videoId: l.contentId,
      title: l.metadata?.lockupMetadataViewModel?.title?.content ?? "",
      state,
    });
  }
  return out;
}

// shorts urls answer 200 for shorts and redirect to /watch for everything else
export async function isShort(videoId: string): Promise<boolean> {
  const res = await get(`https://www.youtube.com/shorts/${videoId}`, { method: "HEAD", redirect: "manual" });
  return res.status === 200;
}

// ---------- community posts ----------

export interface Post {
  id: string;
  text: string;
  image?: string;
  url: string;
}

export async function fetchPosts(channelId: string): Promise<Post[]> {
  let html = await getText(`https://www.youtube.com/channel/${channelId}/posts`).catch(() => "");
  if (!html.includes("backstagePostRenderer")) {
    html = await getText(`https://www.youtube.com/channel/${channelId}/community`).catch(() => html);
  }
  const data = extractJson(html, "ytInitialData =");
  if (!data) throw new Error("no ytInitialData on posts tab");

  const out: Post[] = [];
  const seen = new Set<string>();
  for (const p of walk(data, "backstagePostRenderer")) {
    if (!p?.postId || seen.has(p.postId)) continue;
    // reposts of other channels' posts carry their author; skip anything not by this channel
    const author = p.authorEndpoint?.browseEndpoint?.browseId;
    if (author && author !== channelId) continue;
    seen.add(p.postId);

    const att = p.backstageAttachment ?? {};
    const image =
      lastThumb(att.backstageImageRenderer?.image) ??
      lastThumb(att.postMultiImageRenderer?.images?.[0]?.backstageImageRenderer?.image) ??
      (att.videoRenderer?.videoId ? `https://i.ytimg.com/vi/${att.videoRenderer.videoId}/hqdefault.jpg` : undefined);

    let text = runsText(p.contentText);
    if (att.pollRenderer?.choices) {
      const choices = att.pollRenderer.choices.map((c: any) => "- " + runsText(c.text)).join("\n");
      text = text ? `${text}\n\n${choices}` : choices;
    }

    out.push({ id: p.postId, text, image, url: `https://www.youtube.com/post/${p.postId}` });
  }
  return out;
}
