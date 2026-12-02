import type { Client } from "discord.js";
import * as api from "./api";
import { channels, pending, seen, subs } from "./db";
import { notify } from "./notify";
import * as yt from "./youtube";
import type { PushEntry, TabItem } from "./youtube";

// something published longer ago than this is an edit to an old video, not a new one
const MAX_AGE_MS = 24 * 3_600_000;
// scrape mode: if a pushed video never shows up in any tab, ping anyway after this
const GIVE_UP_MS = 3 * 3_600_000;
// api mode: ids the api doesn't return (private, deleted) get dropped after this
const MISSING_TTL_MS = 24 * 3_600_000;
// upcoming premieres/streams sit in pending until they start; forget them eventually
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

const wantsVideosOrLive = (id: string) =>
  subs.wants(id, "live").length + subs.wants(id, "videos").length + subs.wants(id, "shorts").length > 0;

// ---------- websub pushes ----------

export function handlePush(client: Client, entries: PushEntry[]) {
  const touched = new Set<string>();
  for (const e of entries) {
    if (!channels.get(e.channelId)) continue;
    if (seen.has(e.channelId, "video", e.videoId)) continue;
    // without the api, the push's own date is all we have to tell new videos from edits
    if (!api.enabled() && Date.now() - e.published.getTime() > MAX_AGE_MS) {
      seen.add(e.channelId, "video", e.videoId);
      continue;
    }
    console.log(`[push] ${e.channelId} ${e.videoId} "${e.title}"`);
    pending.add(e.videoId, e.channelId, e.title);
    touched.add(e.channelId);
  }
  // the channel tabs (and sometimes the api) lag the push a little
  for (const id of touched) setTimeout(() => exclusive(id, () => resolvePending(client, id)), 15_000);
}

async function resolvePending(client: Client, channelId: string, streams?: TabItem[]) {
  if (!pending.forChannel(channelId).length) return;
  if (api.enabled()) {
    try {
      return await resolvePendingApi(client, channelId);
    } catch (err) {
      console.warn(`[api] classifying ${channelId} failed, scraping instead:`, (err as Error).message);
    }
  }
  await resolvePendingScrape(client, channelId, streams);
}

// ---------- classification via api ----------

async function resolvePendingApi(client: Client, channelId: string) {
  const items = pending.forChannel(channelId);
  const vids = await api.videos(items.map((p) => p.video_id));
  const now = Date.now();

  for (const p of items) {
    const done = () => {
      pending.remove(p.video_id);
      seen.add(channelId, "video", p.video_id);
    };
    const v = vids.get(p.video_id);
    if (!v) {
      if (now - p.first_seen > MISSING_TTL_MS) pending.remove(p.video_id);
      continue;
    }
    if (v.channelId !== channelId) {
      pending.remove(p.video_id);
      continue;
    }

    if (v.live) {
      // streams report a zero duration until they end, premieres know their length up front
      const premiere = v.durationSeconds > 0 && v.broadcast !== "none";
      if (v.broadcast === "upcoming") {
        const sched = v.live.scheduledStart?.getTime() ?? p.first_seen;
        if (now - sched > 86_400_000 || now - p.first_seen > PENDING_TTL_MS) pending.remove(p.video_id);
        continue;
      }
      if (v.broadcast === "live") {
        done();
        if (premiere) {
          await notify(client, channelId, { type: "video", videoId: v.id, title: v.title, premiere: true });
        } else if (!seen.has(channelId, "live", v.id)) {
          seen.add(channelId, "live", v.id);
          await notify(client, channelId, { type: "live", videoId: v.id, title: v.title });
        }
        continue;
      }
      // already over by the time we looked (or a past stream resurfacing), nothing to ping
      done();
      continue;
    }

    done();
    if (now - v.publishedAt.getTime() > MAX_AGE_MS) continue;
    // anything up to 3 minutes can be a short, the shorts url tells for sure
    const short = v.durationSeconds <= 180 && (await yt.isShort(v.id).catch(() => v.durationSeconds <= 60));
    await notify(client, channelId, { type: short ? "short" : "video", videoId: v.id, title: v.title });
  }
}

// uploads playlist includes scheduled and live streams, so this covers live detection and missed pushes
async function pollApi(client: Client, channelId: string) {
  const ch = channels.get(channelId)!;
  const ids = await api.latestUploads(channelId);

  if (!ch.seeded_api) {
    // record what exists, but keep upcoming stuff around so it still pings when it starts
    const vids = await api.videos(ids);
    for (const id of ids) {
      const v = vids.get(id);
      if (v?.broadcast === "upcoming") pending.add(id, channelId, v.title);
      else seen.add(channelId, "video", id);
      if (v?.broadcast === "live") seen.add(channelId, "live", id);
    }
    channels.setSeeded(channelId, "api");
    return;
  }

  const queued = new Set(pending.forChannel(channelId).map((p) => p.video_id));
  for (const id of ids) {
    if (seen.has(channelId, "video", id)) seen.add(channelId, "video", id); // refresh so pruning keeps it
    else if (!queued.has(id)) pending.add(id, channelId, "");
  }
  if (pending.forChannel(channelId).length) await resolvePendingApi(client, channelId);
}

// ---------- classification via scraping ----------

async function resolvePendingScrape(client: Client, channelId: string, streams?: TabItem[]) {
  const items = pending.forChannel(channelId);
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
      await notify(client, channelId, { type: "video", videoId: p.video_id, title: p.title || "new video" });
    }
  }
}

async function pollLiveScrape(client: Client, channelId: string): Promise<TabItem[] | undefined> {
  const ch = channels.get(channelId)!;
  let streams: TabItem[];
  try {
    streams = await yt.fetchTab(channelId, "streams");
  } catch (err) {
    console.warn(`[poll] streams ${ch.name}:`, (err as Error).message);
    return;
  }
  for (const s of streams.filter((s) => s.state === "live")) {
    const isNew = !seen.has(channelId, "live", s.videoId);
    seen.add(channelId, "live", s.videoId);
    // first look at a channel just records what's already live
    if (isNew && ch.seeded_live) await notify(client, channelId, { type: "live", videoId: s.videoId, title: s.title });
  }
  if (!ch.seeded_live) channels.setSeeded(channelId, "live");
  return streams;
}

async function pollPosts(client: Client, channelId: string) {
  const ch = channels.get(channelId)!;
  try {
    const posts = await yt.fetchPosts(channelId);
    // oldest first so several new posts arrive in order
    for (const p of [...posts].reverse()) {
      const isNew = !seen.has(channelId, "post", p.id);
      seen.add(channelId, "post", p.id);
      if (isNew && ch.seeded_posts) await notify(client, channelId, { type: "post", url: p.url, text: p.text, image: p.image });
    }
    if (!ch.seeded_posts) channels.setSeeded(channelId, "posts");
  } catch (err) {
    console.warn(`[poll] posts ${ch.name}:`, (err as Error).message);
  }
}

// ---------- polling ----------

async function pollChannel(client: Client, channelId: string) {
  if (!channels.get(channelId)) return;

  let viaApi = false;
  if (api.enabled() && wantsVideosOrLive(channelId)) {
    try {
      await pollApi(client, channelId);
      viaApi = true;
    } catch (err) {
      console.warn(`[api] polling ${channelId} failed, scraping instead:`, (err as Error).message);
    }
  }

  if (!viaApi) {
    let streams: TabItem[] | undefined;
    if (subs.wants(channelId, "live").length || pending.forChannel(channelId).length) {
      streams = await pollLiveScrape(client, channelId);
    }
    if (pending.forChannel(channelId).length) await resolvePendingScrape(client, channelId, streams);
  }

  // no api endpoint exists for community posts
  if (subs.wants(channelId, "posts").length) await pollPosts(client, channelId);
}

export function pollNow(client: Client, channelId: string) {
  return exclusive(channelId, () => pollChannel(client, channelId));
}

export function startPolling(client: Client, intervalSeconds: number) {
  console.log(`[poll] every ${intervalSeconds}s, ${api.status()}`);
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
