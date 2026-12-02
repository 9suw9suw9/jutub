import {
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type GuildBasedChannel,
} from "discord.js";
import * as api from "./api";
import { channels, subs } from "./db";
import { pollNow } from "./tracker";
import { subscribe, unsubscribe } from "./websub";
import { resolveChannel } from "./youtube";

export const command = new SlashCommandBuilder()
  .setName("youtube")
  .setDescription("youtube notifications")
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) =>
    s
      .setName("add")
      .setDescription("notify a channel about a youtuber (running it again for the same pair updates it)")
      .addStringOption((o) => o.setName("youtube").setDescription("@handle, channel url, channel id or a video url").setRequired(true))
      .addChannelOption((o) =>
        o
          .setName("channel")
          .setDescription("where to post (defaults to here)")
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      )
      .addRoleOption((o) => o.setName("ping").setDescription("role to ping"))
      .addBooleanOption((o) => o.setName("live").setDescription("livestreams (default on)"))
      .addBooleanOption((o) => o.setName("videos").setDescription("uploads and premieres (default on)"))
      .addBooleanOption((o) => o.setName("shorts").setDescription("shorts (default off)"))
      .addBooleanOption((o) => o.setName("posts").setDescription("community posts (default on)")),
  )
  .addSubcommand((s) =>
    s
      .setName("remove")
      .setDescription("stop notifications")
      .addStringOption((o) => o.setName("which").setDescription("subscription").setRequired(true).setAutocomplete(true)),
  )
  .addSubcommand((s) => s.setName("list").setDescription("show this server's subscriptions"));

const flags = (s: { live: number; videos: number; shorts: number; posts: number }) =>
  (["live", "videos", "shorts", "posts"] as const).filter((k) => s[k]).join(", ") || "nothing";

export async function handleCommand(client: Client, i: ChatInputCommandInteraction) {
  if (!i.inCachedGuild()) return;
  const sub = i.options.getSubcommand();

  if (sub === "add") {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const target = (i.options.getChannel("channel") ?? i.channel) as GuildBasedChannel | null;
    if (!target || (target.type !== ChannelType.GuildText && target.type !== ChannelType.GuildAnnouncement)) {
      return i.editReply("pick a text or announcement channel");
    }
    const perms = target.permissionsFor(i.guild.members.me!);
    const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
    if (!perms.has(needed)) return i.editReply(`i can't post in ${target} (need view channel, send messages, embed links)`);

    let info;
    try {
      info = await resolveChannel(i.options.getString("youtube", true));
    } catch (err) {
      return i.editReply(`couldn't find that youtube channel: ${(err as Error).message}`);
    }

    const role = i.options.getRole("ping");
    const isNew = !channels.get(info.id);
    channels.upsert(info.id, info.name, info.avatar ?? null);
    subs.upsert({
      guild_id: i.guildId,
      discord_channel_id: target.id,
      yt_channel_id: info.id,
      role_id: role?.id ?? null,
      live: +(i.options.getBoolean("live") ?? true),
      videos: +(i.options.getBoolean("videos") ?? true),
      shorts: +(i.options.getBoolean("shorts") ?? false),
      posts: +(i.options.getBoolean("posts") ?? true),
    });
    const saved = subs.forGuild(i.guildId).find((s) => s.yt_channel_id === info.id && s.discord_channel_id === target.id)!;

    let warn = "";
    if (isNew) {
      // records what's already live/posted so adding a channel doesn't spam old stuff
      await pollNow(client, info.id).catch(() => {});
      await subscribe(info.id).catch((err) => {
        console.error("[websub] subscribe failed:", err);
        warn += "\nheads up: the websub subscribe request failed, uploads won't come through until it's retried (hourly)";
      });
    }
    if (role && role.id !== i.guildId && !role.mentionable && !perms.has(PermissionFlagsBits.MentionEveryone)) {
      warn += `\nheads up: ${role} isn't mentionable and i don't have mention everyone, so the ping won't go off`;
    }
    if (role?.id === i.guildId && !perms.has(PermissionFlagsBits.MentionEveryone)) {
      warn += "\nheads up: i don't have mention everyone in that channel, so @everyone won't ping";
    }

    return i.editReply({
      content: `${isNew ? "tracking" : "updated"} **${info.name}** in ${target}${role ? `, pinging ${role}` : ""} (${flags(saved)})${warn}`,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === "remove") {
    const id = Number(i.options.getString("which", true));
    const s = subs.get(id);
    if (!s || s.guild_id !== i.guildId) {
      return i.reply({ content: "no such subscription, pick one from the list", flags: MessageFlags.Ephemeral });
    }
    const name = channels.get(s.yt_channel_id)?.name ?? s.yt_channel_id;
    subs.remove(id);
    await cleanup();
    return i.reply({ content: `stopped **${name}** in <#${s.discord_channel_id}>`, flags: MessageFlags.Ephemeral });
  }

  if (sub === "list") {
    const list = subs.forGuild(i.guildId);
    if (!list.length) return i.reply({ content: "nothing tracked yet, use `/youtube add`", flags: MessageFlags.Ephemeral });
    const lines = list.map(
      (s) =>
        `[${s.name}](https://www.youtube.com/channel/${s.yt_channel_id}) → <#${s.discord_channel_id}>` +
        `${s.role_id ? ` <@&${s.role_id}>` : ""} · ${flags(s)}`,
    );
    const embed = new EmbedBuilder()
      .setDescription(lines.join("\n").slice(0, 4096))
      .setFooter({ text: api.status() })
      .setColor(0x282828);
    return i.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
}

export async function handleAutocomplete(i: AutocompleteInteraction) {
  if (!i.inCachedGuild()) return i.respond([]);
  const q = i.options.getFocused().toLowerCase();
  const choices = subs
    .forGuild(i.guildId)
    .map((s) => {
      const ch = i.guild.channels.cache.get(s.discord_channel_id);
      return { name: `${s.name} → #${ch?.name ?? "deleted-channel"}`.slice(0, 100), value: String(s.id) };
    })
    .filter((c) => c.name.toLowerCase().includes(q))
    .slice(0, 25);
  return i.respond(choices);
}

// stop websub for channels nobody tracks anymore
export async function cleanup() {
  for (const id of channels.prune()) await unsubscribe(id).catch(() => {});
}
