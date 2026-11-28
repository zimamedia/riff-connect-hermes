# Riff Connect for Hermes

Connects your [Hermes agent](https://github.com/NousResearch/hermes-agent) to [Riff](https://riffreply.com), the browser extension, through a small Worker on **your own** Cloudflare account. You don't need a tunnel or an open port, and nothing passes through Zima Media.

```
Riff (your browser)  ──HTTPS──▶  your Worker on Cloudflare  ◀──WebSocket──  Hermes plugin (your computer)
```

- **Chat with Hermes from Riff, and run Board cards on it.** Riff calls the Worker, and the Worker passes each request over the plugin's WebSocket to Hermes's API server on `127.0.0.1`.
- **Hermes can put cards on your Riff board.** It asks with `riff_request_card`, and the card lands in Ideas. Only you can make a card ready and run it.
- **Riff sees the tools Hermes runs** while it works, including after you reload the page.

This repository holds two parts:

| Folder | What it is |
| --- | --- |
| [`worker/`](worker) | The Cloudflare Worker. It's one Durable Object with SQLite storage, and it runs on the Workers Free plan. |
| `/` (the root) | The Hermes plugin `riff-connect-hermes` and its skill [`skills/riff-board`](skills/riff-board/SKILL.md). |

## Set it up from Riff (about two minutes)

In Riff, open **Home › Fleet › Add an agent** (in Riff 1.1.1: **Home › Models › Add**) and choose **Hermes agent, through Riff Connect**. Riff walks you through these steps:

1. **Make and copy a code.** Riff makes the pairing code for you.
2. **Deploy the Worker.**

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zimamedia/riff-connect-hermes/tree/main/worker)

   Sign in to Cloudflare, or sign up (it's free). When Cloudflare asks for `PAIRING_CODE`, paste the code, then press **Deploy**. Cloudflare also puts a copy of this repository in your GitHub account.
3. **Pair Riff.** Paste the Worker's address (it ends in `workers.dev`) into **Connector address** and press **Save and connect**.
4. **Install the plugin on the Hermes computer:**

   ```sh
   hermes plugins install zimamedia/riff-connect-hermes --enable
   hermes gateway restart
   ```

5. **Pair Hermes.** Riff shows a message with the Worker's address and a **one-time code**. Paste it into Hermes. Hermes calls `riff_connect_pair`, and within a few seconds Riff shows **Connected**.

The one-time code works once, for 15 minutes. Your pairing code never has to leave the browser.

Hermes's API server must be on, with `API_SERVER_ENABLED=true` in `~/.hermes/.env`. The plugin reaches it at `127.0.0.1:${API_SERVER_PORT:-8642}`, using `API_SERVER_KEY` when one is set.

## Several agents on one connector (Worker 0.4.0, plugin 0.3.0)

One Worker carries several Hermes agents: one at home, one at the office, one on a server. You deploy it once.

1. In Riff, open **Fleet › Agents › Add an agent** and give it a name, such as *Hermes (office)*.
2. On that computer, install the plugin (step 4 above), then paste the message Riff shows into Hermes. It holds the Worker's address, a one-time code made for that agent, and its name.
3. Hermes pairs as that agent, and Fleet lists it under your connector.

Each agent has its own key and its own WebSocket. Restarting one gateway drops only that agent. Riff reaches an agent at `/a/<agent>/…`; tool steps and card requests say which agent they came from. Removing an agent in Riff stops its key and closes its link.

**Older pairs keep working.** The first agent is the Hermes you paired before 0.4.0, and the old addresses (`/v1/…`, `/hermes/<path>`) still go to it.

| Riff | Worker | Plugin | Result |
| --- | --- | --- | --- |
| 1.1.1 | 0.4.0 | either | Works as before, with the first agent |
| 1.1.2 | 0.3.0 | either | One agent. Riff says the Worker needs an update before a second |
| 1.1.2 | 0.4.0 | 0.2.1 | Works. The agent gets the name Riff gave its one-time code |
| 1.1.2 | 0.4.0 | 0.3.0 | Several agents, each with the name you gave |

**A Worker older than 0.4.0 carries one agent.** To add a second, update it first: see [Updating](#updating). Your agent, keys and waiting requests stay.

## Set it up by hand

```sh
cd worker
npm install
npm test
npx wrangler deploy
npx wrangler secret put PAIRING_CODE
```

Pair Riff with the address and the code. For Hermes, either paste Riff's message as in step 5 above, or add these two lines to `~/.hermes/.env` and restart the gateway:

```
RIFF_CONNECT_URL=https://riff-connect-hermes.<you>.workers.dev
RIFF_CONNECT_CODE=<the pairing code>
```

## Updating

### The Worker

A Worker made with the Deploy button doesn't update itself. Cloudflare put the `worker/` folder into a new repository in your GitHub account, and it deploys whatever that repository holds. It isn't a fork, so GitHub has no **Sync fork** button for it. To update, replace the files in its `src` folder with the ones from here. Leave `wrangler.jsonc` alone: it holds your Worker's name.

**In the browser:**

1. On this page, press **Code › Download ZIP** and unzip it.
2. Open your copy on GitHub and go into its `src` folder. If you've forgotten its name, Cloudflare shows it under **Workers & Pages › your Worker › Settings › Builds**.
3. Press **Add file › Upload files**, drop in every file from the zip's `worker/src` folder, and commit.

**From a terminal**, in a clone of your copy:

```sh
curl -fsSL https://github.com/zimamedia/riff-connect-hermes/archive/refs/heads/main.tar.gz \
  | tar -xz --strip-components=2 riff-connect-hermes-main/worker/src
git add src && git commit -m "Update Riff Connect's Worker" && git push
```

**Set up by hand, with no copy on GitHub:** pull this repository and run `npx wrangler deploy` from `worker/`. If your Worker has another name, add `--name <its name>`.

Cloudflare deploys the new version within a minute or two. Your agents, keys and waiting requests stay. To check, open your Worker's address in a browser: it shows its `version`.

### The plugin

Run `hermes plugins update riff-connect-hermes`, then `hermes gateway restart`.

## How it's kept safe

- **Two keys, both kept as hashes.** Riff gets one key and Hermes gets another, and the Worker stores only their SHA-256 hashes. Wrong pairing codes lock pairing for 15 minutes after 8 tries.
- **Only Hermes's API is passed through.** The Worker relays `/v1/*`, `/api/sessions*` and `/health`, and nothing else. Bodies are limited to 2 MB.
- **The plugin opens one outgoing WebSocket.** It opens it only from the Hermes gateway, and only after it has been paired. It sends nothing to anyone but your Worker.
- **The Hermes key has narrow rights.** It can leave card requests and ask about its own. It can't read your board.
- **Your data stays on your accounts.** Everything is stored on your Cloudflare account, in your browser and on your computer.

## The plugin's tools

| Tool | What it does |
| --- | --- |
| `riff_connect_pair` | Pairs with the Worker, using an address and a one-time code from Riff. |
| `riff_list_riffs` | Lists the kinds of cards Riff can run. |
| `riff_request_card` | Asks for a card. It lands in Ideas on the Riff board. |
| `riff_request_status` | Shows what happened to a request. |

For each tool Hermes runs, the plugin's hooks send a step to your Worker: the tool's name, its status, and a short preview of its input and result. The preview is cut short and passed through Hermes's redaction. Riff reads these steps to show what Hermes did.

## What the plugin does on your computer

Stated in full, as the Hermes plugin catalogue asks:

- **Network.** It talks to two places, and no others:
  - your own Worker, at the address you paired it with, over HTTPS and one outgoing WebSocket;
  - Hermes's own API server on `127.0.0.1`, to carry out what Riff asks.

  When it pairs, it sends the Worker this computer's name, so Riff can tell your agents apart.
- **In the background.** One thread in the Hermes gateway keeps the WebSocket open and reconnects when it drops. No other Hermes process opens it.
- **Stored on disk.** `~/.hermes/riff-connect-hermes.json` holds your Worker's address and this Hermes's key for it. Only your user can read the file.
- **Read from disk.** In `~/.hermes/.env`, it reads `API_SERVER_KEY` and `API_SERVER_PORT` to reach Hermes's API server, and the optional `RIFF_CONNECT_*` settings.
- **What it never does.** It runs no shell commands, reads nothing outside `~/.hermes`, and never downloads or replaces its own files.
- **What it installs.** Nothing. It uses the `aiohttp` that Hermes already has for the WebSocket.

## Licence

MIT. Riff and Riff Connect are made by [Zima Media OÜ](https://riffreply.com).
