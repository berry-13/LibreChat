# LibreChat Discord setup guide (phase 1)

Written for someone who has never seen this. Checked against the live
build (`discord-live`, commit `0674130bba`) and the test Discord app's
real settings on 2026-12-06. Secret values are never shown, only names.

**Test URL (tailnet device only):** https://fleet-10600k.tail0a73a8.ts.net:3443

**Test admin login (throwaway account):**
- Email: `discord-live-admin@local.test`
- Password: `Dl-2be43453807e-Ax1`

## Status of the test setup

Checked read-only against Discord and the LibreChat database.

| Item | State |
|---|---|
| Discord app "Test LC Channel" (ID `1571664063241658378`) | Done |
| Requires OAuth2 Code Grant | Done (on) |
| Public Bot | On (LibreChat does not check it) |
| Interactions Endpoint URL | Done, set |
| OAuth redirect URI | Done, set |
| Slash commands `/link` `/status` `/ask` | Done, registered |
| LibreChat env and yaml | Done |
| App added in LibreChat | Done (1 application) |
| Server "test" connected | Done (1 server) |
| Channel bound to an agent | Done (1 binding) |
| Linking your own Discord account | **To do (you)** |

So on the test build you only need part 4 (Discord) after logging in.

---

## 1. Discord Developer Portal

Open https://discord.com/developers/applications

1. Click **New Application**, name it, create it. Use an app
   dedicated to LibreChat. Nothing else may manage its commands.
2. **General Information**: copy **Application ID** and **Public Key**.
   Set **Interactions Endpoint URL** to
   `https://<public host>/discord/<application-id>/interactions`
   Test value:
   `https://fleet-10600k.tail0a73a8.ts.net:8443/discord/1571664063241658378/interactions`
   Save only after step 3 of part 2 is done (Discord pings it on
   save and it must answer).
3. **Bot** page:
   - Click **Reset Token** and copy the **bot token** (shown once).
   - Turn **Requires OAuth2 Code Grant** ON. Required. LibreChat
     refuses the app without it.
   - **Public Bot**: either value works. Code never reads it.
     Turn it OFF if you want only yourself to be able to add the bot.
   - **Privileged Gateway Intents**: leave all OFF. Phase 1 has no
     gateway connection and reads no messages.
4. **OAuth2** page:
   - Copy **Client Secret** (Reset Secret if needed).
   - **Redirects**: add
     `https://<DOMAIN_SERVER>/api/channels/discord/oauth/callback`
     Test value:
     `https://fleet-10600k.tail0a73a8.ts.net:3443/api/channels/discord/oauth/callback`
     LibreChat also shows this exact URL in Settings (part 3).
   - Do not use the Portal's own install link or URL generator.
     Install from inside LibreChat.
   - LibreChat requests scopes `bot`, `applications.commands`,
     `guilds` itself, with bot permissions `0`.

### Which value goes where

The ID, bot token and client secret are typed into LibreChat's
screen (part 3), not into env vars. They are stored encrypted.

| Portal value | Goes into |
|---|---|
| Application ID | LibreChat form: **Application ID** |
| Bot token | LibreChat form: **Bot token** |
| Client Secret | LibreChat form: client secret field |
| Public Key | Not typed in. LibreChat gets it from Discord when the app is added |
| Interactions URL | Portal only (built from the app ID) |

The test box also keeps these in
`~/.config/librechat-discord-test/.env` as `DISCORD_APPLICATION_ID`,
`DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_SECRET`.
That file is only a note for the test harness. LibreChat does not
read it.

---

## 2. LibreChat side (operator)

**Test build: already configured. Skip this part.**

1. In `librechat.yaml`:

   ```yaml
   endpoints:
     agents:
       channels:
         enabled: true
         discord:
           enabled: true
           gateway:
             enabled: false
           nativeReviews: false
   ```

   Both `enabled` flags default to `false`. Keep `gateway.enabled`
   and `nativeReviews` off (reserved for phase 2, unused). This block
   can only be set in the yaml file. Other `discord.*` keys (timeouts,
   quotas, `botPermissions` default `"0"`) have safe defaults.
2. Env vars:
   - `DISCORD_SERVICE_TOKEN`: at least 32 characters, same value on
     LibreChat and the Discord gateway. No default. Must differ from
     `CHANNEL_SERVICE_TOKEN` if Slack is also used.
   - Normal LibreChat ones must exist: `DOMAIN_CLIENT`,
     `DOMAIN_SERVER`, `JWT_SECRET`, `CREDS_KEY`, `CREDS_IV`.
     `DOMAIN_CLIENT` must be `https` (or `http` on localhost).
3. Run the gateway (it receives Discord's signed requests):
   - Gateway env: `CHANNEL_PROVIDER=discord`,
     `DISCORD_SERVICE_TOKEN`, `LIBRECHAT_INTERNAL_URL`.
   - Docker:
     `docker compose -f docker-compose.yml -f docker-compose.discord.yml --profile discord up -d`
     (listens on loopback port 3082, change with `DISCORD_GATEWAY_PORT`).
4. Proxy: route `POST /discord/<app-id>/interactions` to the gateway,
   body unchanged. Route `/api/channels/discord/oauth/callback` to
   LibreChat. Keep `/api/channels/discord/control/*`, health and
   metrics private.
5. Restart LibreChat after changing yaml or env.
6. The person using Settings needs an account with both the
   `ACCESS_ADMIN` and `MANAGE_AGENTS` capabilities (the test admin has
   them).

**Production differs:** public domain instead of the tailnet name,
`DOMAIN_CLIENT` and `DOMAIN_SERVER` set to it, a real TLS reverse
proxy with the two routes above, `DISCORD_SERVICE_TOKEN`, `JWT_SECRET`,
`CREDS_KEY`, `CREDS_IV` from a secrets manager (not a dotfile), and a
fresh dedicated Discord app. The Portal URLs must use the same domain.

---

## 3. In LibreChat (browser)

Use a device on the tailnet. Open
https://fleet-10600k.tail0a73a8.ts.net:3443 and sign in with the test
login above.

**Add the app** (test build: already done)

1. Open the user menu, then **Settings**, then the **Account** tab.
2. Find **Discord applications**.
3. Copy the **OAuth redirect URL** shown there (button **Copy OAuth
   redirect URL**) and make sure it is in the Portal redirects.
4. Click **Add Discord application**. Fill in **Application ID**,
   **Bot token** and the client secret. Save.
5. Under the app's **Slash commands**, click **Register commands**.
   Expect "Commands are registered."
   If it names a conflict, delete that command in the Portal and
   click **Register commands** again.
6. Now set the Interactions Endpoint URL in the Portal (part 1,
   step 2) and save it.

**Install to a server** (test build: server "test" is connected)

1. Same screen, click **Install Discord**. Discord opens.
2. Pick your server, authorize. Cancelling? Use **Retry**.
3. You land on a result page: "Discord server connected: <name>".
   Click **Open connected accounts in Settings** or **Return to
   LibreChat**.
4. Check the name under **Connected Discord servers**.
   **Disconnect server** removes it.

**Give the bot access to the channel** (in Discord, before binding)

Server settings, or the channel's **Edit Channel**, **Permissions**:
give the bot's role **View Channel**, including any channel
overrides. The bot is installed with no permissions otherwise.

**Bind a channel to an agent** (test build: one binding exists)

1. Open the agent builder, pick (or create) your agent.
2. In the side panel find **Channels**, click **Add channel**.
3. In the dialog choose **Discord**.
4. Choose the **Discord server**.
5. In Discord, right click the text channel, **Copy Channel Link**.
   Paste it in **Discord channel link or ID**.
6. LibreChat checks it. You want "The bot can view this channel. You
   can assign this agent." Then click **Assign**.
7. To undo: the same panel lists **Channels assigned to this agent**.
   Use **Remove assignment**.

You need permission to manage the installation and to share the agent.

---

## 4. In Discord

Run these in the bound channel.

1. `/link`
   - Reply (only you see it): "Open LibreChat to choose your
     account, then run /link here to confirm it." with an **Open
     LibreChat** button.
   - Tap it. Sign in as the LibreChat user you want. The page is
     "Connect your account to Discord". Click **Link account**.
   - It says to go back: "Return to the same Discord channel, run
     /link and select Confirm account."
   - Run `/link` again. You get "Confirm this LibreChat account:
     <label>" with **Confirm account**. Tap it.
   - Result: "Your LibreChat account is linked to this channel."
   - The link only covers that one channel. It lasts 30 days.
2. `/status`
   - Linked: "Your LibreChat account is linked to this channel."
   - Not linked: "This channel is connected. Your LibreChat account
     isn't linked."
   - Channel not bound: "This channel isn't connected to an agent."
3. `/ask prompt:<text>`
   - Private by default, only you see the answer.
   - Add `public:True` to post the answer to the whole channel.
   - Each ask makes a new LibreChat conversation named
     "Discord: <first words>", owned by you.
   - Not linked: "Run /link in this channel before asking the agent."
   - Needs a tool approval: "Needs your input in LibreChat: <link>"
   - Slow answer: "Continuing in LibreChat: <link>"
   - Over 2000 characters: preview plus an `answer.md` file.
4. Revoke
   - In LibreChat: **Settings**, **Account**, **Your channel account
     links**, then **Disconnect <channel>**, confirm.
   - Message: "You will need to link your account again to use this
     Discord connection."
   - Afterwards `/ask` says to run `/link` again.

Slash commands only work in a server channel, not in DMs.

---

## 5. Troubleshooting

- **Portal cannot verify the Interactions Endpoint URL.**
  The gateway must be running and reachable from the internet
  (test: Tailscale Funnel on port 8443), with the exact app ID in the
  path. The app must already exist in LibreChat (part 3) because the
  public key is fetched from it. Check the gateway log.
- **LibreChat does not see the install.**
  Install from LibreChat, not the Portal link. The redirect URI
  must match exactly, character for character. A banner "Start a new
  installation from Settings" means the attempt expired: click
  **Install Discord** again.
- **Commands missing, or the old `/librechat` group still shows.**
  Click **Register commands** in Settings. The `/librechat` group was
  deleted from Discord. If you still see it, it is the client cache:
  restart or refresh Discord (Ctrl+R on desktop), wait a minute.
  The new ones are `/link`, `/status`, `/ask`.
- **"Not linked" or "Run /link in this channel".**
  Links are per channel and per account. Run `/link` in that channel
  and finish the Confirm step. A revoked link or lost agent access
  also gives this.
- **Bot cannot see or post in the channel.**
  Give the bot role **View Channel** on the channel, check channel
  overrides, then use **Assign** again. Replies go through the
  interaction, so the bot needs no send permission in phase 1.
- **OAuth fails (`unsupported_installation`).**
  **Requires OAuth2 Code Grant** is off. Turn it on at Portal, Bot
  page, save, then retry **Install Discord**.
