import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const path = process.env.DB_PATH ?? "data/bot.db";
mkdirSync(dirname(path), { recursive: true });
export const db = new Database(path, { create: true, strict: true });
db.run("PRAGMA journal_mode = WAL");

db.run(`CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT,
  seeded_live INTEGER NOT NULL DEFAULT 0,
  seeded_posts INTEGER NOT NULL DEFAULT 0,
  seeded_api INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0
)`);
// columns added after the first version
for (const col of ["seeded_api INTEGER NOT NULL DEFAULT 0"]) {
  try {
    db.run(`ALTER TABLE channels ADD COLUMN ${col}`);
  } catch {}
}
db.run(`CREATE TABLE IF NOT EXISTS subs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  discord_channel_id TEXT NOT NULL,
  yt_channel_id TEXT NOT NULL REFERENCES channels(id),
  role_id TEXT,
  live INTEGER NOT NULL,
  videos INTEGER NOT NULL,
  shorts INTEGER NOT NULL,
  posts INTEGER NOT NULL,
  UNIQUE (discord_channel_id, yt_channel_id)
)`);
db.run(`CREATE TABLE IF NOT EXISTS seen (
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, kind, item_id)
)`);
// websub entries that still need to be classified (upcoming premiere, tab not updated yet, ...)
db.run(`CREATE TABLE IF NOT EXISTS pending (
  video_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  first_seen INTEGER NOT NULL
)`);
db.run(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

export interface Channel {
  id: string;
  name: string;
  avatar: string | null;
  seeded_live: number;
  seeded_posts: number;
  seeded_api: number;
  lease_until: number;
}

export interface Sub {
  id: number;
  guild_id: string;
  discord_channel_id: string;
  yt_channel_id: string;
  role_id: string | null;
  live: number;
  videos: number;
  shorts: number;
  posts: number;
}

export type Kind = "live" | "videos" | "shorts" | "posts";

export function getMeta(key: string): string | null {
  return db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
}
export function setMeta(key: string, value: string) {
  db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

export const channels = {
  get: (id: string) => db.query<Channel, [string]>("SELECT * FROM channels WHERE id = ?").get(id),
  all: () => db.query<Channel, []>("SELECT * FROM channels").all(),
  upsert: (id: string, name: string, avatar: string | null) =>
    db
      .query("INSERT INTO channels (id, name, avatar) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar")
      .run(id, name, avatar),
  setSeeded: (id: string, what: "live" | "posts" | "api") => db.query(`UPDATE channels SET seeded_${what} = 1 WHERE id = ?`).run(id),
  setLease: (id: string, until: number) => db.query("UPDATE channels SET lease_until = ? WHERE id = ?").run(until, id),
  // drops channels nobody subscribes to anymore, returns their ids
  prune: (): string[] => {
    const orphans = db
      .query<{ id: string }, []>("SELECT id FROM channels WHERE id NOT IN (SELECT yt_channel_id FROM subs)")
      .all()
      .map((r) => r.id);
    for (const id of orphans) {
      db.query("DELETE FROM seen WHERE channel_id = ?").run(id);
      db.query("DELETE FROM pending WHERE channel_id = ?").run(id);
      db.query("DELETE FROM channels WHERE id = ?").run(id);
    }
    return orphans;
  },
};

export const subs = {
  get: (id: number) => db.query<Sub, [number]>("SELECT * FROM subs WHERE id = ?").get(id),
  forGuild: (guildId: string) =>
    db.query<Sub & { name: string }, [string]>(
      "SELECT subs.*, channels.name FROM subs JOIN channels ON channels.id = subs.yt_channel_id WHERE guild_id = ? ORDER BY channels.name",
    ).all(guildId),
  forChannel: (ytId: string) => db.query<Sub, [string]>("SELECT * FROM subs WHERE yt_channel_id = ?").all(ytId),
  wants: (ytId: string, kind: Kind) =>
    db.query<Sub, [string]>(`SELECT * FROM subs WHERE yt_channel_id = ? AND ${kind} = 1`).all(ytId),
  upsert: (s: Omit<Sub, "id">) =>
    db
      .query(
        `INSERT INTO subs (guild_id, discord_channel_id, yt_channel_id, role_id, live, videos, shorts, posts)
         VALUES ($guild_id, $discord_channel_id, $yt_channel_id, $role_id, $live, $videos, $shorts, $posts)
         ON CONFLICT(discord_channel_id, yt_channel_id) DO UPDATE SET
           role_id = excluded.role_id, live = excluded.live, videos = excluded.videos,
           shorts = excluded.shorts, posts = excluded.posts`,
      )
      .run(s),
  remove: (id: number) => db.query("DELETE FROM subs WHERE id = ?").run(id),
  removeDiscordChannel: (discordChannelId: string) =>
    db.query("DELETE FROM subs WHERE discord_channel_id = ?").run(discordChannelId),
  removeGuild: (guildId: string) => db.query("DELETE FROM subs WHERE guild_id = ?").run(guildId),
};

export const seen = {
  has: (channelId: string, kind: string, itemId: string) =>
    !!db.query("SELECT 1 FROM seen WHERE channel_id = ? AND kind = ? AND item_id = ?").get(channelId, kind, itemId),
  add: (channelId: string, kind: string, itemId: string) =>
    db.query(
      "INSERT INTO seen (channel_id, kind, item_id, at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET at = excluded.at",
    ).run(
      channelId,
      kind,
      itemId,
      Date.now(),
    ),
  // entries get refreshed whenever they're observed again, so only long-gone stuff expires
  prune: () => db.query("DELETE FROM seen WHERE at < ?").run(Date.now() - 60 * 86_400_000),
};

export const pending = {
  forChannel: (channelId: string) =>
    db.query<{ video_id: string; channel_id: string; title: string; first_seen: number }, [string]>(
      "SELECT * FROM pending WHERE channel_id = ?",
    ).all(channelId),
  add: (videoId: string, channelId: string, title: string) =>
    db
      .query(
        "INSERT INTO pending (video_id, channel_id, title, first_seen) VALUES (?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET title = excluded.title",
      )
      .run(videoId, channelId, title, Date.now()),
  remove: (videoId: string) => db.query("DELETE FROM pending WHERE video_id = ?").run(videoId),
};
