# jutub

discord bot that pings when a youtube channel goes live, uploads, posts a short, or makes a community post. no youtube api key needed.

## how it works

- **uploads, shorts, premieres**: youtube's websub hub pushes new videos to the bot's `/websub` endpoint, then each one gets classified (stream, premiere, short, regular upload) so streams don't also ping as uploads and premieres ping when they start
- **live**: polled every `POLL_SECONDS`
- **community posts**: scraped from the posts tab on the same interval. the api has no endpoint for posts, so this is scraping no matter what

adding a channel records whatever is already live or posted, so you don't get a burst of old stuff.

### with or without an api key

`YOUTUBE_API_KEY` is optional.

- **without one**, live status and video classification get scraped from the channel's streams/videos tabs. works, but it can break when youtube changes its page layout, and datacenter ips sometimes get rate limited
- **with one**, the bot polls the channel's uploads playlist and classifies videos through the data api instead. that's stable and also catches uploads if a websub push ever goes missing. if the key is bad or the daily quota runs out, it falls back to scraping on its own until midnight pacific (when the quota resets)

quota math: the free tier is 10,000 units/day. each poll costs 1 unit per channel, plus 1 more when something new or upcoming needs checking. at the default 120s that's about 750 units per channel per day, so roughly 13 channels fit. raise `POLL_SECONDS` if you track more (300s fits about 30).

to get a key: create a project in google cloud console, enable "youtube data api v3", then credentials, create credentials, api key. restricting it to just that api is a good idea.

## setup

1. create an app at https://discord.com/developers/applications, add a bot, copy the token
2. invite it with the `bot` and `applications.commands` scopes and the view channel, send messages, embed links permissions (add mention everyone if you want role pings for non-mentionable roles, manage messages to auto-publish in announcement channels)
3. make `PORT` reachable from the internet over https and put that address in `PUBLIC_URL`. a reverse proxy works, and so does a tunnel like cloudflared (`cloudflared tunnel --url http://localhost:3000`, though quick tunnels change url on restart, so use a named tunnel for anything permanent)
4. `cp .env.example .env`, fill it in, then:

```sh
bun install
bun start
```

or with docker:

```sh
docker build -t jutub .
docker run -d --env-file .env -p 3000:3000 -v jutub-data:/app/data jutub
```

## commands

all need manage server.

- `/youtube add youtube:<@handle | url | channel id> [channel] [ping] [live] [videos] [shorts] [posts]`: everything except shorts is on by default. running it again for the same youtube + discord channel updates the settings
- `/youtube remove which:<pick from autocomplete>`
- `/youtube list`
