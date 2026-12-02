import { Client, Events, GatewayIntentBits, MessageFlags } from "discord.js";
import { randomBytes } from "node:crypto";
import { cleanup, command, handleAutocomplete, handleCommand } from "./commands";
import { getMeta, setMeta, subs } from "./db";
import { startPolling } from "./tracker";
import { startWebSub } from "./websub";

const token = process.env.DISCORD_TOKEN;
const publicUrl = process.env.PUBLIC_URL;
if (!token) throw new Error("DISCORD_TOKEN is not set");
if (!publicUrl) throw new Error("PUBLIC_URL is not set (the public https address youtube's hub can reach this bot at)");

// the websub hmac secret only needs to be stable, so generate one if none is given
let secret = process.env.WEBSUB_SECRET ?? getMeta("websub_secret");
if (!secret) setMeta("websub_secret", (secret = randomBytes(24).toString("hex")));

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, async (c) => {
  console.log(`logged in as ${c.user.tag}`);
  const devGuild = process.env.DEV_GUILD_ID;
  if (devGuild) await c.application.commands.set([command.toJSON()], devGuild);
  else await c.application.commands.set([command.toJSON()]);

  startWebSub(client, { port: Number(process.env.PORT ?? 3000), publicUrl, secret });
  startPolling(client, Number(process.env.POLL_SECONDS ?? 120));
});

client.on(Events.InteractionCreate, async (i) => {
  try {
    if (i.isAutocomplete() && i.commandName === command.name) await handleAutocomplete(i);
    else if (i.isChatInputCommand() && i.commandName === command.name) await handleCommand(client, i);
  } catch (err) {
    console.error("[interaction]", err);
    if (i.isRepliable()) {
      const msg = { content: "something broke, check the bot logs", flags: MessageFlags.Ephemeral as const };
      await (i.deferred || i.replied ? i.editReply(msg.content) : i.reply(msg)).catch(() => {});
    }
  }
});

// forget subscriptions for deleted channels / servers the bot left
client.on(Events.ChannelDelete, async (ch) => {
  subs.removeDiscordChannel(ch.id);
  await cleanup();
});
client.on(Events.GuildDelete, async (g) => {
  subs.removeGuild(g.id);
  await cleanup();
});

client.login(token);
