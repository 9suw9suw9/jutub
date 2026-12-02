# jutub

discord bot that pings when a youtube channel goes live, uploads, posts a short, or makes a community post. no youtube api key needed.

## how it works

- **uploads, shorts, premieres**: youtube's websub hub pushes new videos to the bot's `/websub` endpoint. each push gets checked against the channel's tabs so livestreams don't also ping as uploads and premieres ping once they start
- **live**: the channel's streams tab gets polled every `POLL_SECONDS` for the live badge
- **community posts**: the posts tab gets polled on the same interval

live and posts are scraped from youtube's page data, so if youtube changes its page layout those parts can break until the parser is updated.

adding a channel records whatever is already live/posted, so you won't get a burst of old stuff.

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
