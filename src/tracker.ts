import type { Client } from "discord.js";
import { channels, pending, seen, subs } from "./db";
import { notify } from "./notify";
import * as yt from "./youtube";
import type { PushEntry, TabItem } from "./youtube";

// a push for something published longer ago than this is an edit to an old video, not a new one
const MAX_AGE_MS = 24 * 3_600_000;
// if a pushed video never shows up in any tab (unlisted -> public weirdness, tab caching), ping anyway after this
const GIVE_UP_MS = 3 * 3_600_000;
// upcoming premieres sit in pending until they go live; forget them eventually
const PENDING_TTL_MS = 14 * 86_400_000;

const busy = new Set<string>();

async function exclusive(channelId: string, fn: () => Promise<void>) {
  if (busy.has(channelId)) return;
  busy.add(channelId);
  try {
    await fn();
  } finally {
    busy.delete(channelId);
  }
}

// ---------- websub pushes ----------

export function handlePush(client: Client, entries: PushEntry[]) {
  const touched = new Set<string>();
  for (const e of entries) {
    if (!channels.get(e.channelId)) continue;
    if (seen.has(e.channelId, "video", e.videoId)) continue;
    if (Date.now() - e.published.getTime() > MAX_AGE_MS) {
      seen.add(e.channelId, "video", e.videoId);
      continue;
    }
    console.log(`[push] ${e.channelId} ${e.videoId} "${e.title}"`);
    pending.add(e.videoId, e.channelId, e.title);
    touched.add(e.channelId);
  }
  // the channel tabs usually lag the push by a little
  for (const id of touched) setTimeout(() => exclusive(id, () => resolvePending(client, id)), 20_000);
}

async function resolvePending(client: Client, channelId: string, streams?: TabItem[]) {
  const items = pending.forChannel(channelId);
  if (!items.length) return;

  streams ??= await yt.fetchTab(channelId, "streams").catch(() => []);
  const videos = await yt.fetchTab(channelId, "videos").catch(() => [] as TabItem[]);
  const streamMap = new Map(streams.map((v) => [v.videoId, v]));
  const videoMap = new Map(videos.map((v) => [v.videoId, v]));

  for (const p of items) {
    const done = () => {
      pending.remove(p.video_id);
      seen.add(channelId, "video", p.video_id);
    };

    // livestreams (live, scheduled or finished) are the live checker's job
    if (streamMap.has(p.video_id)) {
      done();
      continue;
    }

    const v = videoMap.get(p.video_id);
    if (v?.state === "done" || v?.state === "live") {
      done();
      await notify(client, channelId, { type: "video", videoId: p.video_id, title: v.title || p.title, premiere: v.state === "live" });
      continue;
    }
    if (v) {
      // upcoming premiere, wait for it to start
      if (Date.now() - p.first_seen > PENDING_TTL_MS) pending.remove(p.video_id);
      continue;
    }

    if (await yt.isShort(p.video_id).catch(() => false)) {
      done();
      await notify(client, channelId, { type: "short", videoId: p.video_id, title: p.title });
      continue;
    }

    if (Date.now() - p.first_seen > GIVE_UP_MS) {
      done();
      await notify(client, channelId, { type: "video", videoId: p.video_id, title: p.title });
    }
  }
}

// ---------- polling (live + posts + leftover pending) ----------

async function pollChannel(client: Client, channelId: string) {
  const ch = channels.get(channelId);
  if (!ch) return;

  let streams: TabItem[] | undefined;
  if (subs.wants(channelId, "live").length || pending.forChannel(channelId).length) {
    try {
      streams = await yt.fetchTab(channelId, "streams");
    } catch (err) {
      console.warn(`[poll] streams ${ch.name}:`, (err as Error).message);
    }
  }

  if (streams) {
    const liveNow = streams.filter((s) => s.state === "live");
    for (const s of liveNow) {
      if (seen.has(channelId, "live", s.videoId)) continue;
      seen.add(channelId, "live", s.videoId);
      // first look at a channel just records what's already live
      if (ch.seeded_live) await notify(client, channelId, { type: "live", videoId: s.videoId, title: s.title });
    }
    if (!ch.seeded_live) channels.setSeeded(channelId, "live");
  }

  if (subs.wants(channelId, "posts").length) {
    try {
      const posts = await yt.fetchPosts(channelId);
      // oldest first so several new posts arrive in order
      for (const p of [...posts].reverse()) {
        if (seen.has(channelId, "post", p.id)) continue;
        seen.add(channelId, "post", p.id);
        if (ch.seeded_posts) await notify(client, channelId, { type: "post", url: p.url, text: p.text, image: p.image });
      }
      if (!ch.seeded_posts) channels.setSeeded(channelId, "posts");
    } catch (err) {
      console.warn(`[poll] posts ${ch.name}:`, (err as Error).message);
    }
  }

  await resolvePending(client, channelId, streams);
}

export function pollNow(client: Client, channelId: string) {
  return exclusive(channelId, () => pollChannel(client, channelId));
}

export function startPolling(client: Client, intervalSeconds: number) {
  const tick = async () => {
    const all = channels.all();
    // spread requests across the interval instead of bursting
    const gap = Math.min(5_000, (intervalSeconds * 1000) / Math.max(all.length, 1));
    for (const ch of all) {
      await pollNow(client, ch.id).catch((err) => console.error(`[poll] ${ch.id}:`, err));
      await Bun.sleep(gap);
    }
    seen.prune();
  };
  const loop = async () => {
    const started = Date.now();
    await tick();
    setTimeout(loop, Math.max(5_000, intervalSeconds * 1000 - (Date.now() - started)));
  };
  loop();
}
