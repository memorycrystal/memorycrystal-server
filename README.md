# Memory Crystal server

Your own private memory for AI assistants, in one container. Claude Code, Codex, Cursor and any other app that supports remote MCP servers can save to it and recall from it, from every computer you use.

- **Private:** memories live on your volume. There is no Memory Crystal account, and no memory is sent to Memory Crystal.
- **No AI key needed:** a small search model ([EmbeddingGemma](https://ollama.com/library/embeddinggemma)) runs inside the container. With your own OpenRouter key it also writes memories from saved conversations ([automatic memories](#automatic-memories)).
- **One service, one volume, one key.**

## Deploy on Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/memory-crystal)

The template creates the service, a volume at `/data`, a public address and a random `MEMORY_CRYSTAL_API_KEY`. The first deploy takes several minutes: it builds the container, downloads the database program and sets up the database. Later restarts are quick.

To set it up by hand, or for several separate servers, use `.railway/railway.ts` (see the comments in it), or create a service from this repository with:

| Setting | Value |
|---|---|
| Volume mount path | `/data` (required: the server refuses to start without it) |
| Health check path | `/health`, timeout 900 seconds |
| Replicas | 1 (never more) |
| `MEMORY_CRYSTAL_API_KEY` | a random secret of at least 32 characters |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `30` |

Then give the service its public address: in the service's **Settings → Networking → Public Networking**, choose **Generate Domain**. Your apps connect to that domain. A service created by hand has none until you do this.

Plan for about 1.5 GB of memory at peak; it settles near 0.8 GB. Use Railway's Hobby plan or higher: the Free plan's 0.5 GB of memory is not enough. Railway bills by use.

If recalls regularly take longer than a second, the computer Railway chose is probably busy. Choose another region in the service's **Settings**. Railway moves the volume with the service.

## Deploy on Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/memorycrystal/memorycrystal-server)

The button reads `render.yaml` and creates one web service with 2 GB of memory, a 5 GB disk at `/data`, a public address and a random `MEMORY_CRYSTAL_API_KEY`. The first deploy takes several minutes. You find the key under the service's **Environment** tab.

- Render's free and 512 MB plans are too small, and the free plan has no disk.
- The disk can grow later but not shrink, and the service cannot change region. To choose the region, copy this repository and add `region:` to `render.yaml` first.
- Render stops the old version before it starts the new one, so expect a short interruption on each deploy.
- Render puts its own firewall in front of every service. It answers some requests with `403` and an HTML page that says "Blocked" before they reach your server, for example a memory whose text contains `../../etc/passwd` or a similar attack pattern. Nothing is saved then. If you want to store notes about server security or operations word for word, use Railway or Docker, or describe the pattern in words.
- The server does not use a Render Postgres, Supabase or storage bucket. Everything is on its own disk.

## Run it anywhere else

Any Linux computer with Docker (x64 or arm64) works. The volume must be a local disk, not a network share.

```bash
docker build -t memory-crystal .
[ -e ~/.memory-crystal-server.env ] || (umask 077; echo "MEMORY_CRYSTAL_API_KEY=$(openssl rand -hex 32)" > ~/.memory-crystal-server.env)
docker run -d --name memory-crystal --restart unless-stopped --stop-timeout 30 \
  -p 127.0.0.1:8080:8080 -v memory-crystal:/data \
  --env-file ~/.memory-crystal-server.env memory-crystal
```

The second line creates the key in `~/.memory-crystal-server.env`, a file that only your account can read. The key never appears on the screen. To use it for an app on the same computer, read it from the file without running the file as a script:

```bash
k=$(sed -n 's/^MEMORY_CRYSTAL_API_KEY=//p' ~/.memory-crystal-server.env)
claude mcp add --transport http memory-crystal http://127.0.0.1:8080/mcp --header "Authorization: Bearer $k"
```

Keep the file: you need it for each update. Other settings, such as `CRYSTAL_TOOL_MODE=hybrid`, go into it too, one per line. Docker takes each line exactly as written, so write values without quotes.

Put HTTPS in front of it before you use it from another computer: the key travels with every request. Then add `MEMORY_CRYSTAL_ALLOWED_ORIGINS=https://YOUR-DOMAIN` to the file and start the container again. The server learns its public address only from Railway and Render; behind your own proxy, set `MEMORY_CRYSTAL_PUBLIC_URL=https://YOUR-DOMAIN` instead, or a browser on that address gets `403` and apps cannot sign in. MCP apps send no `Origin` and work either way.

## Connect your apps

The address is `https://YOUR-DOMAIN/mcp`, and every request needs the header `Authorization: Bearer YOUR_KEY`. The key is the variable `MEMORY_CRYSTAL_API_KEY` in your hosting dashboard, or in the file you made for Docker.

```bash
printf 'Key: '; read -rs k; echo
claude mcp add --transport http memory-crystal https://YOUR-DOMAIN/mcp --header "Authorization: Bearer $k"
```

The first line asks for the key without showing it, so it stays out of your shell history (bash and zsh). In PowerShell 7 on Windows, use `$k = Read-Host -MaskInput Key` instead.

Other apps: add a remote server of type "streamable HTTP" with that address and header.

**Apps that only take an address,** such as Claude's and ChatGPT's connector screens, sign in instead: enter `https://YOUR-DOMAIN/mcp`, and when the browser opens this server's sign-in page, enter the key there and approve the app. The key stays on the page and is never sent to the app. See [Claude and ChatGPT connectors](https://docs.memorycrystal.ai/integrations/connectors). Sign-in needs to know the server's public address: Railway and Render tell it; behind your own HTTPS proxy or on a custom domain, set `MEMORY_CRYSTAL_PUBLIC_URL`, such as `https://memory.example.com`. Without a known address, sign-in is off and its pages say so. List or disconnect the apps at `https://YOUR-DOMAIN/oauth/apps`.

**Fewer tool definitions.** By default your app sees all 24 tools. Set the variable `CRYSTAL_TOOL_MODE` to `hybrid` to list only four: `crystal_recall`, `crystal_remember`, `search` and `execute`. The last two find and run most of the others, and the list takes about a quarter of the space in your assistant's context. Some work needs the default mode: changing, replacing and forgetting memories, and importing into, emptying, deleting or sharing a knowledge base. `execute` runs two programs at a time on the server; others wait for a free place, and the wait does not count against their time limit. A program that never ends, such as `while (true) {}`, keeps its place until its limit of 20 seconds.

Memory Crystal's own plugins and hooks can use this server too, with the address `https://YOUR-DOMAIN` and the same key. The hooks of Claude Code, Codex, Cursor and Factory Droid read `convexUrl` and `apiKey` from `~/.memory-crystal/config.json`, or the variables `MEMORY_CRYSTAL_API_URL` and `MEMORY_CRYSTAL_API_KEY`. The OpenClaw plugin has the option `convexUrl`, and the Hermes plugin reads `MEMORY_CRYSTAL_API_URL`.

### Hermes Agent

One line installs the Hermes plugin and the MCP server for this server:

```bash
curl -fsSL https://memorycrystal.ai/crystal | MEMORY_CRYSTAL_API_KEY=YOUR-KEY bash -s -- --targets hermes --self-hosted-url https://YOUR-DOMAIN
```

A key typed in a command is saved in your shell history. To avoid that, leave out `MEMORY_CRYSTAL_API_KEY=YOUR-KEY`: the installer then asks for the key and does not show it.

It installs the plugin, writes the address and key to `~/.hermes/.env`, makes the plugin Hermes' memory provider, and adds the MCP server `memory_crystal`. Restart Hermes, then check with `hermes memory status` (shows `crystal-memory` as active) and `hermes mcp test memory_crystal` (connects and lists the tools).

- Each completed turn of a direct chat is saved automatically. Group and public chats are not saved unless you set `MEMORY_CRYSTAL_ALLOW_GROUP_WRITES=true` in `~/.hermes/.env`, and cron jobs and subagents never are.
- Automatic recall injection is off: the model recalls with tool calls. Set `MEMORY_CRYSTAL_INJECT_RECALL=true` in `~/.hermes/.env` to turn it on. With injection on, recall runs in the background so that replies are not delayed. The first message of a session usually gets no recalled memories, and a later message may get the memories found for an earlier one. That is by design, not a fault.
- A chat's own turns live in its private channel, which the plugin tells the model, so it finds them from a new session.

### OpenBot

1. In OpenBot, open **Marketplace**, **Apps**, **Add custom** and choose **Streamable HTTP**.
2. Enter a name and set **Server URL** to `https://YOUR-DOMAIN/mcp`.
3. Under **Headers**, add the key `Authorization` with the value `Bearer YOUR-KEY`.
4. Choose **Test connection**, then **Save**, and pick the agents that may use it (all of them by default).

The tools appear from each agent's next message. OpenBot has no plugin and no automatic capture: agents save and recall when they call the tools. All agents with the same key share one memory unless they use channels. More in the [OpenBot guide](https://docs.memorycrystal.ai/integrations/openbot).

## Good to know

- **Searchable after a moment.** A memory is stored when the save returns. The search model reads it right after that, usually within a second or two, and a recall sent in that time waits briefly for it. A very long memory is then read in short parts, so that a detail near its end is found too. That takes several minutes for the longest ones: measured on one CPU under load, about 1.5 to 2.5 minutes for 20,000 characters and 3.5 to 5.5 minutes for 50,000. Until then recall can miss a detail near the end. The sentences of shorter memories are read one by one as well, which improves the order of results. Recall shows the first 600 characters of a memory and, for a long one, the part that matches as `passage`; read the whole text with `crystal_get_memory`, or in hybrid mode with `crystal.getMemory` inside `execute`. `execute` sends back at most 24,000 characters and only a preview of anything longer, so read a long memory in slices: `return (await crystal.getMemory({ memoryId: "<memory id>", channel: "<channel>", projectId: "<project>" })).memory.content.slice(0, 20000);`, then `slice(20000, 40000)`, until a slice comes back shorter than 20,000 characters. See [tool modes](https://docs.memorycrystal.ai/integrations/tool-modes).
- **Speed.** On one core, an idle server answers a new recall in 0.4 to 0.9 seconds and a repeated one in 0.2 to 0.6 seconds, network included; one in twenty takes up to 1.5 seconds. A save takes up to 0.8 seconds. Requests sent at the same moment share the processor: four recalls at once take 1 to 2.7 seconds each on Render's 1 CPU plan, one in twenty up to 3 seconds, and single ones up to 4 seconds right after a burst of saves. When several agents use the server at once, choose two cores, such as Render's 2 CPU plan (`2c-4g`, $85 a month on Render's price list in December 2026, against $25 for the 1 CPU plan). The [speed table](https://docs.memorycrystal.ai/self-hosting/private-server#speed) has the details.
- **After a restart,** whether a redeploy, a normal stop or a crash, stored memories are safe. One that the model had not read yet is read as soon as the server is up again, usually within seconds. Until then recall answers `degraded: true` and says in `degradation.message` how many memories still wait. The parts of a long memory and the sentences of a shorter one that the restart cut off are read again within seconds, or, when the server stopped while it was reading them, up to about four minutes after that reading began. Recall does not report those.
- **Some text is refused.** Memories are read back to AI assistants, so a save that looks like an attack on them (long runs of invisible characters, "ignore previous instructions" as an order, commands that send your keys elsewhere) gets an error that names the reason. A note *about* such an attack is accepted.
- **Notes for the whole team go without a channel.** Claude's and ChatGPT's connectors ask without a channel, and a question without one finds only memories saved without one.
- **Repeats are merged.** Saving the same title and text again, with the same store, category, channel and project, returns the existing memory. Spaces, one closing full stop and the way an accented letter is encoded may differ; a copy whose text differs only in its closing full stop or in that encoding is archived under the older memory some time after the save, usually seconds. A change in case, other punctuation, wording or number format keeps both.

## Automatic memories

Off until you set `OPENROUTER_API_KEY` to your own [OpenRouter](https://openrouter.ai) key (it starts with `sk-or-`) and restart. OpenRouter is the one provider supported. **With it on, the text of saved conversations is sent to OpenRouter**, and you pay OpenRouter for it. Without the key, no conversation text leaves the server.

- It reads the messages your apps save with `/api/mcp/log` or `/api/mcp/turn`, as the plugins and hooks do, every night at 03:00 UTC. `POST /api/mcp/reflect` runs it at once. Messages without a channel are not read, and saving never waits for it.
- Each call sends up to 12 messages or 8,000 characters to `openai/gpt-5.6-luna`. At most 2 calls run at a time and **200 a day by default**, counted from midnight UTC, and a restart keeps the count; set `MEMORY_CRYSTAL_EXTRACTION_DAILY_LIMIT` to change that. Messages over the limit wait until after midnight UTC.
- `https://YOUR-DOMAIN/` and `/health` say whether it is `off`, `on` or `failing`, and why. A wrong key, no credit, a rate limit or an outage never fails or slows a save. A value that does not start with `sk-or-` is not used.
- The key stays in the server's memory: never on the volume, in the database, the log, an export or a backup, and no API returns it.

## Download stored files

`POST /api/mcp/asset/read-url` with `{"assetId":"<asset-id>"}` and the key answers with `read.url`, a path such as `/api/assets/<asset-id>/read?expiresAt=...&sig=...`. Put your server's address in front of it. That link downloads the file without the key for 5 minutes, so treat it like the key while it lasts. It stops working sooner when the file is deleted or the key changes. Images, audio, video and plain text may open in the browser; HTML, SVG, XML, PDF and anything else download as a file.

## Keep it safe

- **The key is full access.** Anyone who has it can read, change and delete every memory. To replace it, change the variable and redeploy, then update your apps.
- **One owner.** Everyone who uses the key shares one memory. Give each person or company their own deployment.
- **Backups are your choice.** Everything is on the volume at `/data`, and this server sets up no backup of its own. Pick the system you already trust. Railway offers volume backups. Render takes a daily disk snapshot, but [advises against restoring one for a database](https://render.com/docs/disks#restoring-a-custom-database). Copy the volume only while the server is stopped. A restored copy must keep its owner, user and group 1000 (`node` in the container): copy with `cp -a` as root, or run `chown -R 1000:1000` on the restored `memorycrystal` and `convex-backend` folders. Deleting the volume deletes every memory.
- **Web pages cannot use it.** A request to `/mcp` with an `Origin` header gets `403` unless the origin is the server's own: `https://YOUR-DOMAIN`, or, on a server without a public domain, `http://localhost:PORT`, `http://127.0.0.1:PORT` and `http://[::1]:PORT`, where `PORT` is the port the server listens on inside the container (8080 unless you set `PORT`). With a remapped port, such as Docker's `-p 18087:8080`, a browser on `http://localhost:18087` sends that origin, so add it to `MEMORY_CRYSTAL_ALLOWED_ORIGINS`. The origin must be written exactly as a browser sends it. On a server with a public domain, a `localhost` origin works only when it is listed in `MEMORY_CRYSTAL_ALLOWED_ORIGINS`. Only Railway and Render tell the server its public domain: behind your own HTTPS proxy, list your address there too. MCP apps send no `Origin` and are not affected. To let a browser-based tool at another address connect, set `MEMORY_CRYSTAL_ALLOWED_ORIGINS` to its origins, separated by commas, such as `https://inspector.example.com,http://localhost:6274`. Only exact origins work: no paths and no wildcards. The server answers the browser's preflight (`OPTIONS`) for these origins and sends `Access-Control-Allow-Origin` with each answer; the tool still needs the key.
- Your OpenRouter key never reaches the database: the server adds it to each call itself.
- Only the gateway is reachable from outside. The database's admin port and the search model listen inside the container only.
- The container starts as root only to prepare the volume, which hosts create as root. Every service then runs as the unprivileged user `node`, without a way to regain rights.

## Update

Railway can redeploy when this repository changes. On Render, choose **Manual Deploy** when you want the new version. With Docker, replace the container on the same volume:

```bash
git pull
docker build -t memory-crystal .
docker stop memory-crystal && docker rm memory-crystal
docker run -d --name memory-crystal --restart unless-stopped --stop-timeout 30 \
  -p 127.0.0.1:8080:8080 -v memory-crystal:/data \
  --env-file ~/.memory-crystal-server.env memory-crystal
```

If you started your server without this file, create it from the running container first. The command does not show the key. Add any other variables you set, such as `CRYSTAL_TOOL_MODE`, to the file.

```bash
(umask 077; docker exec memory-crystal printenv MEMORY_CRYSTAL_API_KEY | sed 's/^/MEMORY_CRYSTAL_API_KEY=/' > ~/.memory-crystal-server.env)
```

On its next start the server updates the database schema and keeps your memories. Take a backup first. Going back to an older version after an update is not supported.

### Move an older server to EmbeddingGemma

A server created before EmbeddingGemma keeps nomic-embed-text until you move it. EmbeddingGemma finds the right memory more often: on a 50-question test set it put the right memory first for every question, against 82% for nomic-embed-text, and it also answers across languages. To move, set `MEMORY_CRYSTAL_SEARCH_MODEL=embeddinggemma` and restart. The server re-reads every memory in the background, about 1,000 memories in 8 minutes. The log says `Moved to embeddinggemma` when it is done. While the move runs, search keeps working: memories already re-read are found by meaning, and the rest by their words. A restart continues the move, and the old vectors are kept until the move is done. To go back, set `MEMORY_CRYSTAL_SEARCH_MODEL=nomic-embed-text` and restart. If the move has not finished, going back puts the old vectors back straight away.

## What is not included yet

- The web dashboard. Use your AI app's memory tools.
- Built-in backups. See [Keep it safe](#keep-it-safe).

## Troubleshooting

`GET /health` answers `200` when everything runs and `503` while starting. The service log says what it is doing, and names the problem if it stops. If one part fails, the whole container restarts by itself.

A `403` with an HTML page that says "Blocked" on Render comes from [Render's firewall](#deploy-on-render), not from this server. A `403` in JSON from `/mcp` means a web page's origin is not allowed. See [Keep it safe](#keep-it-safe).

## Licences

Memory Crystal is MIT licensed (see `LICENSE`). The build also downloads Ollama (MIT) and two search models: EmbeddingGemma, under the [Gemma Terms of Use](https://ai.google.dev/gemma/terms), which allow commercial use with some use restrictions, and nomic-embed-text (Apache-2.0), which servers created before EmbeddingGemma keep using. On first start the server downloads Convex's own backend release, which is under FSL-1.1-Apache-2.0: free to run for yourself, but not for offering a competing database service. This repository contains no copy of it.
