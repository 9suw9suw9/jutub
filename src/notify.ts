import { ChannelType, EmbedBuilder, PermissionFlagsBits, type Client } from "discord.js";
import { channels, subs, type Kind } from "./db";

export type Event =
  | { type: "live"; videoId: string; title: string }
  | { type: "video"; videoId: string; title: string; premiere?: boolean }
  | { type: "short"; videoId: string; title: string }
  | { type: "post"; url: string; text: string; image?: string };

const KIND: Record<Event["type"], Kind> = { live: "live", video: "videos", short: "shorts", post: "posts" };

function headline(name: string, e: Event): string {
  switch (e.type) {
    case "live":
      return `**${name}** is live`;
    case "video":
      return e.premiere ? `**${name}** is premiering a video` : `**${name}** uploaded a video`;
    case "short":
      return `**${name}** posted a short`;
    case "post":
      return `**${name}** made a community post`;
  }
}

// videos get discord's own youtube player embed from the link, posts have no preview so they get a custom one
function postEmbed(name: string, avatar: string | null, channelId: string, e: Extract<Event, { type: "post" }>) {
  const b = new EmbedBuilder()
    .setAuthor({ name, iconURL: avatar ?? undefined, url: `https://www.youtube.com/channel/${channelId}` })
    .setURL(e.url)
    .setTitle("community post")
    .setColor(0xff0033);
  if (e.text) b.setDescription(e.text.length > 4000 ? e.text.slice(0, 3997) + "..." : e.text);
  if (e.image) b.setImage(e.image);
  return b;
}

export async function notify(client: Client, channelId: string, e: Event) {
  const ch = channels.get(channelId);
  if (!ch) return;
  const targets = subs.wants(channelId, KIND[e.type]);
  const url =
    e.type === "post"
      ? e.url
      : e.type === "short"
        ? `https://www.youtube.com/shorts/${e.videoId}`
        : `https://www.youtube.com/watch?v=${e.videoId}`;
  console.log(`[notify] ${ch.name} ${e.type} ${url} -> ${targets.length} channel(s)`);

  for (const s of targets) {
    try {
      const target = await client.channels.fetch(s.discord_channel_id).catch(() => null);
      if (!target || !target.isSendable()) {
        console.warn(`[notify] can't send to ${s.discord_channel_id}, skipping`);
        continue;
      }
      const ping = s.role_id ? (s.role_id === s.guild_id ? "@everyone " : `<@&${s.role_id}> `) : "";
      const msg = await target.send({
        content: e.type === "post" ? `${ping}${headline(ch.name, e)}` : `${ping}${headline(ch.name, e)}\n${url}`,
        embeds: e.type === "post" ? [postEmbed(ch.name, ch.avatar, channelId, e)] : [],
        allowedMentions: s.role_id
          ? s.role_id === s.guild_id
            ? { parse: ["everyone"] }
            : { roles: [s.role_id] }
          : { parse: [] },
      });
      // announcement channels: push to followers too
      if (target.type === ChannelType.GuildAnnouncement && msg.crosspostable) {
        const me = target.guild.members.me;
        if (me && target.permissionsFor(me).has(PermissionFlagsBits.ManageMessages)) await msg.crosspost().catch(() => {});
      }
    } catch (err) {
      console.error(`[notify] send to ${s.discord_channel_id} failed:`, err);
    }
  }
}
