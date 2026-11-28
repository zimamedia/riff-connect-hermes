# Listing riff-connect-hermes in the Hermes plugin catalogue

The catalogue is a reviewed directory in `NousResearch/hermes-agent`, in `plugin-catalog/`. A listed plugin is pinned to one commit that a maintainer has read. It never updates itself, and each update is a new pull request that moves the pin.

## Steps

1. **Test it on real machines first.** List the plugin only after all of these pass:
   - Update a 0.3.0 Worker that has one Hermes paired: that agent keeps working.
   - Put plugin 0.3.0 on a Hermes whose Worker is still 0.3.0: it connects as before.
   - In Riff › Fleet, add a second agent and paste the message into another Hermes: both are listed and connected, and chat works with each.
   - Run a tool on each agent: each step shows under the right agent.
   - Restart one gateway: only that agent drops, then returns.
   - Make a card for the second agent and run it, and let the first agent request a card: the run is logged under the second, and the request says the first asked.
   - `npm test` in `worker/` and `python3 tests/plugin_test.py` both pass.
2. **Validate it.** Run `hermes plugins validate . --install-deps` from this folder, and fix anything it flags.
   - `plugin.yaml` already declares the tools and hooks.
   - If the validator asks for the optional settings, declare them in the form it names: `RIFF_CONNECT_URL`, `RIFF_CONNECT_CODE`, `RIFF_CONNECT_NAME`, `RIFF_CONNECT_LINK` and `RIFF_CONNECT_START_DELAY`.
3. **Tag the release.** Push `v0.3.0` and copy its full 40-character commit.
4. **Finish the entry.** In `catalog/riff-connect-hermes.yaml`:
   - put the commit in `sha`;
   - add `requires_hermes` with the oldest Hermes release this was tested on, as a floor such as `">=0.25"`;
   - compare `maintainer` and `category` with two entries already in `plugin-catalog/`, and follow them. `platform` is a first pick: Riff is somewhere you reach Hermes from.
   - check that `capabilities` lists exactly what `plugin.yaml` declares at that commit.
5. **Open the pull request** that adds `plugin-catalog/riff-connect-hermes.yaml`, from the account that owns this repository. It lists as Community. Use the text below.
6. **Ask for Verified.** Only Nous's maintainers set that tier, and the catalogue's pages give no form for it. Write to Nous: Riff is Zima Media's product, and this plugin integrates it.

## What to write in the pull request

The catalogue asks for anything risky to be stated in the pull request and in the README. The README has it under "What the plugin does on your computer". For the pull request:

```
Adds riff-connect-hermes 0.3.0: it connects Hermes to Riff, a browser extension, through a
Worker on the user's own Cloudflare account. We own the repository (Zima Media).

What it does that a reviewer should know:
- Network: HTTPS and one outgoing WebSocket to the user's own Worker, at the address they
  paired with. It also calls Hermes's own API server on 127.0.0.1. Nothing else.
- Background: one thread in the gateway process keeps that WebSocket open.
- Stored credential: ~/.hermes/riff-connect-hermes.json (the Worker's address and this
  Hermes's key for it, mode 600).
- Reads: API_SERVER_KEY, API_SERVER_PORT and the optional RIFF_CONNECT_* settings in
  ~/.hermes/.env.
- Sent to the Worker: this computer's name when pairing, and for each tool call the tool's
  name, status and a short redacted preview (the pre_tool_call and post_tool_call hooks).
- No shell commands, no reads outside ~/.hermes, no self-update.
- Dependencies: none of its own. It uses the aiohttp that Hermes already installs (for the
  WebSocket), and certifi when it is there. Without aiohttp the tools still work and the
  link stays off.

hermes plugins validate passes at the pinned commit.
```

## How to word it once listed

- **Say:** "Listed in the Hermes plugin catalogue", followed by the tier Nous gave.
- **Don't say:** that Hermes or Nous approved or audited Riff. The tier says who publishes the plugin, and the review covers one commit.
