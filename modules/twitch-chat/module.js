/**
 * Twitch Chat Module
 *
 * IRC WebSocket connection to Twitch chat.
 *
 * Features:
 * - IRC connection with CAP REQ for tags/commands/membership
 * - Message parsing (PRIVMSG with tags)
 * - Chat message sending (normal, action, whisper)
 * - Auto-reconnection
 * - Chat history for LLM monitoring
 * - Following list fetch + friend presence detection (JOIN/PART)
 *   Broadcasts: friend_joined { user }, friends_watching { users[] }
 * - Stream health badge (core/stream-health.js), with what Twitch shows: live, viewers
 */

import { BaseModule, WAITING } from "../base-module.js";
import { mountStreamHealth } from "../../core/stream-health.js";
import { parseIrcTags, parseIrcMessage, request } from "../../utils.js";

const CHAT_STORAGE_KEY = "CHAT";

export class TwitchChatModule extends BaseModule {
  constructor() {
    super();
    this.channel = null;
    this.username = null;
    this.userId = null;
    this.token = null;
    this.userIdCache = {};
    this.chatHistory = this._loadChatHistory();
    this.chatMarkerPosition = this.chatHistory.length; // mark all restored as already seen
    // Monotonic count of messages dropped off the FRONT of chatHistory. Indexes
    // into chatHistory are only stable relative to this: once the buffer is at
    // its cap every arrival shifts everything down by one. Anyone holding an
    // index across an await must subtract the shifts that happened meanwhile —
    // see getChatHistoryShifts() and LLMModule.monitorChat().
    this.chatHistoryShifts = 0;
    this.messageHandlers = []; // Array of {priority, handler} objects
    this.followingSet = new Set();    // lowercase logins we follow (friends)
    this.watchingFriends = new Set(); // friends detected via IRC JOIN (watching stream, bold)
    this.chattingFriends = new Set(); // friends seen via PRIVMSG only (in chat, normal weight)
    this.site = null; // what Twitch shows of the channel: {live, viewers, startedAt}, null = unknown
    this.siteTimer = null;
  }

  /**
   * Load chat history from localStorage, restoring Date objects
   */
  _loadChatHistory() {
    try {
      const raw = localStorage.getItem(CHAT_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return parsed.map((entry) => ({
        ...entry,
        timestamp: new Date(entry.timestamp),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Persist current chat history to localStorage
   */
  _saveChatHistory() {
    try {
      localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(this.chatHistory));
    } catch {
      // Storage full or unavailable — fail silently
    }
  }

  /**
   * Clear chat history from memory and localStorage
   */
  clearChatHistory() {
    this.chatHistory = [];
    this.chatMarkerPosition = 0;
    localStorage.removeItem(CHAT_STORAGE_KEY);
  }

  /**
   * Module display name
   */
  getDisplayName() {
    return "💬 Twitch Chat";
  }

  /**
   * Module configuration schema
   */
  getConfig() {
    return {
      authentication: {
        client_id: {
          type: "text",
          label: "Twitch Client ID",
          default: "",
          stored_as: "twitch_client_id",
        },
      },
      connection: {
        irc_url: {
          type: "text",
          label: "IRC WebSocket URL",
          default: "wss://irc-ws.chat.twitch.tv:443",
          stored_as: "twitch_irc_url",
        },
        reconnect_delay: {
          type: "number",
          label: "Reconnect Delay (ms)",
          default: 5000,
          min: 1000,
          max: 60000,
          step: 1000,
          stored_as: "twitch_reconnect_delay",
        },
      },
      identity: {
        nickname: {
          type: "text",
          label: "Nickname",
          default: "Vany",
          stored_as: "nick_name",
        },
        twitch_username: {
          type: "text",
          label: "Twitch Username",
          default: "vanyserezhkin",
          stored_as: "twitch_username",
        },
        channel: {
          type: "text",
          label: "Channel (default: own username)",
          default: "",
          required: false,
          stored_as: "twitch_channel",
        },
      },
      chat_history: {
        history_size: {
          type: "number",
          label: "Chat History Size (for LLM)",
          default: 50,
          min: 10,
          max: 200,
          step: 10,
        },
      },
    };
  }

  /**
   * Add re-login button to config panel after auto-generated fields
   */
  async initialize(container) {
    await super.initialize(container);
    mountStreamHealth(this, "twitch", () => this.site);

    const btn = document.createElement("button");
    btn.textContent = "🔑 Re-login with Twitch";
    btn.title = "Clears stored token and reloads — use after adding new OAuth scopes";
    btn.style.cssText = "margin-top:10px;padding:6px 12px;background:#9147ff;color:#fff;border:none;border-radius:4px;font-size:12px;cursor:pointer;width:100%";
    btn.addEventListener("click", () => {
      localStorage.removeItem("twitch_token");
      window.location.reload();
    });

    this.ui.configPanel.appendChild(btn);
  }

  /**
   * Set authentication token and user info.
   * Must be called before connect().
   * Channel is read from config; falls back to own username if not set.
   */
  async setAuth(token, username, userId = null) {
    this.token = token;
    this.username = username;
    this.userId = userId;
    const configChannel = this.getConfigValue("channel", "").trim();
    this.channel = configChannel || username;
    this._followSite();

    if (this.enabled && !this.connected) {
      this.log("🔑 Authentication set, connecting...");
      await this.connect();
    }
  }

  /**
   * Keep asking Twitch whether the signed-in user is live. Polled: EventSub has
   * stream.online but nothing for the viewer count. It runs whether or not the
   * chat is connected: the health of the stream does not hang on the chat.
   */
  _followSite() {
    clearInterval(this.siteTimer);
    this.site = null;
    if (!this.userId) return;
    const poll = async () => {
      try {
        const response = await request(
          `https://api.twitch.tv/helix/streams?user_id=${this.userId}`,
          { signal: AbortSignal.timeout(10_000) },
        );
        const stream = (await response.json()).data[0];
        this.site = {
          live: !!stream,
          viewers: stream?.viewer_count ?? null,
          startedAt: stream?.started_at ?? null,
        };
      } catch {
        this.site = null; // the panel says "no data"
      }
    };
    this.siteTimer = setInterval(poll, 30_000);
    poll();
  }

  /**
   * Connect to Twitch IRC
   */
  async doConnect() {
    if (!this.token || !this.username) {
      // Fail loud: connect() marks the module green as soon as this returns, so
      // a silent early return is indistinguishable from a live IRC connection.
      // Worse than cosmetic — setAuth() below only connects when `!connected`,
      // so a green lie here means restoring auth later never connects at all,
      // and chat stays dead for the session, taking moderation, the Minecraft
      // relay and LLM monitoring with it. EventSub and twitch-stream have
      // thrown in exactly this spot since the false-green sweep; this module
      // was the one left behind.
      throw new Error(
        "No Twitch token/username — authenticate before enabling Twitch Chat",
      );
    }

    const ircUrl = this.getConfigValue(
      "irc_url",
      "wss://irc-ws.chat.twitch.tv:443",
    );

    this.log(`💬 Connecting to Twitch IRC at ${ircUrl}...`);
    this.log(`📺 Joining channel: #${this.channel} (as ${this.username})`);

    // Re-arm auto-reconnect: _cleanupReconnect() clears it on every disconnect
    // and nothing else sets it back, so without this one uncheck/recheck of the
    // module leaves chat unable to recover from a later socket drop — and chat
    // dying silently takes moderation, Minecraft, LLM and friends with it.
    // Same fix as echowire:77, minecraft:69, obs:113, eventsub:250.
    this.shouldReconnect = true;

    this.setFault("room", WAITING); // open is not in: Twitch still has to let us into the channel
    this.ws = new WebSocket(ircUrl);

    this.ws.onerror = (error) => {
      this.log(`❌ WebSocket error: ${error}`);
    };

    this.ws.onclose = () => {
      clearTimeout(this._silence);
      this.log("❌ WebSocket closed");
      this.updateStatus(false);
      this._scheduleReconnect();
    };

    this.ws.onopen = () => {
      // membership capability gives us JOIN/PART events for friend detection
      this.ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership");
      this.ws.send(`PASS oauth:${this.token}`);
      this.ws.send(`NICK ${this.username}`);
      this.ws.send(`JOIN #${this.channel}`);

      this.log(`✅ Connected to #${this.channel} as ${this.username}`);
      this.updateStatus(true);
      this._heard();

      // Kick off following list fetch asynchronously — don't block IRC
      this._fetchFollowing().catch((err) =>
        this.log(`⚠️ Following list fetch failed: ${err.message}`),
      );
    };

    this.ws.onmessage = (event) => {
      this._heard();
      this._handleIrcMessage(event.data);
    };

    // lore-ok[2f75563b]: fixed at the top of this same doConnect — the
    // `this.shouldReconnect = true` re-arm sits just before the socket is
    // created, which is where the other four modules do it.
    await this._waitForWebSocket(this.ws);
  }

  /**
   * Fetch the list of channels the authenticated user follows (their "friends").
   * Stores lowercase logins in this.followingSet.
   * Uses /helix/channels/followed (requires user:read:follows scope).
   */
  async _fetchFollowing() {
    if (!this.token || !this.username) return;

    const clientId = this.getConfigValue("client_id", "");
    if (!clientId) {
      this.log("⚠️ No Client ID configured, skipping following list fetch");
      return;
    }

    const headers = {
      Authorization: `Bearer ${this.token}`,
      "Client-Id": clientId,
    };

    // Resolve userId if not provided (e.g. reconnect without re-auth)
    let userId = this.userId;
    if (!userId) {
      const res = await fetch(
        `https://api.twitch.tv/helix/users?login=${encodeURIComponent(this.username)}`,
        { headers },
      );
      const data = await res.json();
      userId = data.data?.[0]?.id;
      if (!userId) {
        this.log("⚠️ Could not resolve own user ID for following list");
        return;
      }
      this.userId = userId;
    }

    // Paginate through all followed channels
    this.followingSet = new Set();
    let cursor = null;
    let total = 0;

    do {
      const url =
        `https://api.twitch.tv/helix/channels/followed?user_id=${userId}&first=100` +
        (cursor ? `&after=${cursor}` : "");
      const res = await fetch(url, { headers });
      const data = await res.json();
      for (const entry of data.data ?? []) {
        this.followingSet.add(entry.broadcaster_login.toLowerCase());
      }
      cursor = data.pagination?.cursor ?? null;
      total += data.data?.length ?? 0;
    } while (cursor);

    this.log(`👥 Loaded ${total} friends (following list)`);
  }

  /**
   * Disconnect from Twitch IRC
   */
  async doDisconnect() {
    this.log("🔌 Disconnecting from Twitch IRC...");
    clearTimeout(this._silence);
    this._cleanupReconnect();

    // Clear friend presence and notify mobile
    this.watchingFriends.clear();
    this.chattingFriends.clear();
    this._broadcastFriends(null);

    this.log("✅ Disconnected from Twitch IRC");
  }

  /**
   * A dead connection looks open for minutes (Wi-Fi gone, the Mac slept). After
   * a minute without a line we ask, and no answer in 15 s means start over. So
   * does a minute of silence when Twitch never let us into the channel.
   * @private
   */
  _heard() {
    clearTimeout(this._silence);
    const startOver = () => {
      if (!this.ws) return;
      this.log("❌ Twitch Chat went silent, starting over");
      this.ws.onclose = null;
      this.ws.close();
      this.updateStatus(false);
      this._scheduleReconnect();
    };
    this._silence = setTimeout(() => {
      if (this.ws?.readyState !== WebSocket.OPEN) return;
      if (this._faults.get("room") === WAITING) return startOver();
      this._silence = setTimeout(startOver, 15_000);
      this.ws.send("PING :alive");
    }, 60_000);
  }

  /**
   * Handle an incoming IRC WebSocket frame.
   *
   * A frame can carry SEVERAL IRC lines — Twitch coalesces them under load.
   * Every consumer below (PING check, parseIrcMessage's ^…$ anchors, the
   * JOIN/PART/353 regexes) is single-line, so an unsplit frame silently dropped
   * everything after the first line: missed bans, missed chat history, missed
   * friend JOINs. Split first, then handle each line on its own.
   */
  _handleIrcMessage(data) {
    for (const line of data.split("\r\n")) {
      if (line.length > 0) this._handleIrcLine(line);
    }
  }

  /**
   * Handle exactly ONE IRC line. See _handleIrcMessage for why.
   *
   * lore-ok[b8ed23c6]: fixed by splitting one level up — _handleIrcMessage now
   * splits the frame on \r\n and calls this per line, so every single-line
   * assumption below (PING, parseIrcMessage, JOIN/PART/353) holds again.
   */
  _handleIrcLine(data) {
    if (data.startsWith("PING")) {
      this.ws.send("PONG :tmi.twitch.tv");
      return;
    }

    // Twitch's own lines only: a viewer's text comes after " PRIVMSG ".
    if (/^(@\S+ )?:tmi\.twitch\.tv ROOMSTATE #/.test(data)) this.setFault("room", null);
    const refused = data.match(/^:tmi\.twitch\.tv NOTICE \* :(.*)/);
    if (refused) this.setFault("room", `Twitch did not let us in: ${refused[1]}`);

    if (this._handleMembershipEvent(data)) return;

    const parsed = parseIrcMessage(data);
    if (!parsed) return;

    const { username, message } = parsed;
    const tags = parseIrcTags(data);

    this._addToChatHistory(username, message);

    // Friend chatting detection: show in widget even if not JOIN-detected
    const userLower = username.toLowerCase();
    if (
      this.followingSet.size > 0 &&
      this.followingSet.has(userLower) &&
      !this.watchingFriends.has(userLower) &&
      !this.chattingFriends.has(userLower)
    ) {
      this.chattingFriends.add(userLower);
      this.log(`👥 Friend chatting: ${userLower}`);
      this._broadcastFriends(userLower); // flash on first appearance
    }

    this.moduleManager?.get("obs")?._sendCmd("chat_message", {
      source: "twitch",
      user: username,
      text: message,
      user_id: tags?.["user-id"] ?? "",
      msg_id: tags?.id ?? "",
    });

    this._notifyMessageHandlers({
      username,
      message,
      tags,
      userId: tags?.["user-id"],
      messageId: tags?.id,
      rawData: data,
    });
  }

  /**
   * Parse and handle IRC membership events: JOIN, PART, 353 NAMES.
   * Returns true if the message was a membership event (and consumed).
   */
  _handleMembershipEvent(data) {
    // Strip tags prefix if present so regex matches cleanly
    let line = data;
    if (line.startsWith("@")) {
      const sp = line.indexOf(" ");
      if (sp !== -1) line = line.substring(sp + 1);
    }

    // :user!user@user.tmi.twitch.tv JOIN #channel
    const joinMatch = line.match(/^:([^!]+)![^\s]+ JOIN #/);
    if (joinMatch) {
      const user = joinMatch[1].toLowerCase();
      if (this.followingSet.size > 0 && this.followingSet.has(user)) {
        const isNew = !this.watchingFriends.has(user) && !this.chattingFriends.has(user);
        this.chattingFriends.delete(user); // upgrade: watching supersedes chatting
        this.watchingFriends.add(user);
        this.log(`👥 Friend watching: ${user}`);
        this._broadcastFriends(isNew ? user : null); // flash only on first appearance
      }
      return true;
    }

    // :user!user@user.tmi.twitch.tv PART #channel
    const partMatch = line.match(/^:([^!]+)![^\s]+ PART #/);
    if (partMatch) {
      const user = partMatch[1].toLowerCase();
      if (this.watchingFriends.has(user)) {
        this.watchingFriends.delete(user);
        // Keep in chattingFriends if they chatted — they're still present in chat
        this.log(`👥 Friend closed stream: ${user}`);
        this._broadcastFriends(null);
      }
      return true;
    }

    // 353 NAMES: initial presence list (up to 1000, small channels only)
    // Format: :server 353 nick = #channel :user1 user2 ...
    const namesMatch = line.match(/ 353 [^\s]+ [=*@] #[^\s]+ :(.+)/);
    if (namesMatch) {
      if (this.followingSet.size > 0) {
        let found = false;
        for (const raw of namesMatch[1].trim().split(" ")) {
          const user = raw.replace(/^[+@]/, "").toLowerCase();
          if (this.followingSet.has(user) && !this.watchingFriends.has(user)) {
            this.chattingFriends.delete(user);
            this.watchingFriends.add(user);
            found = true;
          }
        }
        if (found) {
          this.log(`👥 Friends already watching: ${[...this.watchingFriends].join(", ")}`);
          this._broadcastFriends(null);
        }
      }
      return true;
    }

    return false;
  }

  /**
   * Broadcast friend presence to mobile via /obs bus.
   * watching = bold (IRC JOIN), chatting = normal (PRIVMSG only, not JOIN-detected).
   * @param {string|null} newUser - User appearing for first time (triggers flash), or null
   */
  _broadcastFriends(newUser) {
    const obs = this.moduleManager?.get("obs");
    if (!obs) return;
    if (newUser) {
      obs._sendCmd("friend_appeared", { user: newUser });
    }
    obs._sendCmd("friends_present", {
      watching: [...this.watchingFriends],
      chatting: [...this.chattingFriends],
    });
  }

  /**
   * Add message to chat history buffer
   */
  _addToChatHistory(username, message) {
    const historySize = this.getConfigInt("history_size", 50);

    this.chatHistory.push({
      timestamp: new Date(),
      username: username,
      message: message,
    });

    if (this.chatHistory.length > historySize) {
      this.chatHistory.shift();
      this.chatHistoryShifts++;
      if (this.chatMarkerPosition > 0) {
        this.chatMarkerPosition--;
      }
    }

    this._saveChatHistory();
  }

  /**
   * Register a message handler
   * @param {Function} handler - Function(messageData) to handle messages
   * @param {number} priority - Higher priority handlers run first (default: 0)
   */
  registerMessageHandler(handler, priority = 0) {
    this.messageHandlers.push({ priority, handler });
    this.messageHandlers.sort((a, b) => b.priority - a.priority);
  }

  /**
   * Unregister a message handler
   */
  unregisterMessageHandler(handler) {
    this.messageHandlers = this.messageHandlers.filter(
      (h) => h.handler !== handler,
    );
  }

  /**
   * Notify all message handlers
   */
  _notifyMessageHandlers(messageData) {
    for (const { handler } of this.messageHandlers) {
      try {
        handler(messageData);
      } catch (error) {
        this.log(`💥 Message handler error: ${error.message}`);
      }
    }
  }

  /**
   * Send message to chat
   */
  /**
   * Strip anything that would end the IRC frame early.
   *
   * `.trim()` only removes LEADING and TRAILING whitespace; a CR or LF in the
   * MIDDLE survived into `PRIVMSG ... :text`, and per IRC framing everything
   * after that newline is parsed as a separate command issued by the
   * authenticated bot session. This module splits INBOUND frames on \r\n for
   * exactly that reason. LLM replies, STT transcriptions and viewer-supplied
   * reward text all reach these senders, and a model emitting a newline is
   * entirely ordinary.
   * @private
   */
  _sanitizeOutgoing(message) {
    return message.toString().replace(/[\r\n]+/g, " ").trim();
  }

  send(message) {
    if (!this.isConnected() || !this.ws || !message) {
      this.log("💥 Not connected to Twitch!");
      return false;
    }

    try {
      const sanitized = this._sanitizeOutgoing(message);
      if (sanitized.length === 0) {
        this.log("💥 Empty message!");
        return false;
      }

      this.ws.send(`PRIVMSG #${this.channel} :${sanitized}`);
      this.log(`📤 Sent: ${sanitized}`);
      return true;
    } catch (error) {
      this.log(`💥 Send failed: ${error.message}`);
      return false;
    }
  }

  /**
   * Send action message (/me)
   */
  sendAction(message) {
    if (!this.isConnected() || !this.ws || !message) {
      this.log("💥 Not connected to Twitch!");
      return false;
    }

    try {
      const sanitized = this._sanitizeOutgoing(message);
      if (sanitized.length === 0) {
        this.log("💥 Empty message!");
        return false;
      }

      this.ws.send(`PRIVMSG #${this.channel} :\x01ACTION ${sanitized}\x01`);
      this.log(`📤 Action: * ${sanitized}`);
      return true;
    } catch (error) {
      this.log(`💥 Action send failed: ${error.message}`);
      return false;
    }
  }

  /**
   * Get chat history
   */
  getChatHistory() {
    return this.chatHistory;
  }

  /**
   * Get chat marker position
   */
  getChatMarkerPosition() {
    return this.chatMarkerPosition;
  }

  /**
   * Set chat marker position
   */
  setChatMarkerPosition(position) {
    this.chatMarkerPosition = position;
  }

  /**
   * Total messages dropped off the front of chatHistory since startup.
   *
   * Read this before an await and again after, and subtract the difference from
   * any chatHistory index you captured: while the buffer sits at its cap — the
   * normal state on an active stream — every new message shifts all indexes
   * down by one, so a stale index silently points past the messages that
   * arrived meanwhile.
   * @returns {number}
   */
  getChatHistoryShifts() {
    return this.chatHistoryShifts;
  }

  /**
   * Format chat history for LLM with marker
   */
  formatChatHistoryForLLM() {
    if (this.chatHistory.length === 0) {
      return "No messages yet.";
    }

    const lines = this.chatHistory.map((entry, index) => {
      const timestamp = entry.timestamp.toLocaleTimeString("en-US", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const line = `[${timestamp}] ${entry.username}: ${entry.message}`;

      if (
        index === this.chatMarkerPosition - 1 &&
        this.chatMarkerPosition < this.chatHistory.length
      ) {
        return line + "\n -> new messages:";
      }

      return line;
    });

    return lines.join("\n");
  }

  getChannel() { return this.channel; }
  getUsername() { return this.username; }
  getWebSocket() { return this.ws; }

  getContextContribution() {
    return {
      twitchChat: this,
      ws: this.ws,
      CHANNEL: this.channel,
      send_twitch: (msg) => this.send(msg),
      sendAction: (msg) => this.sendAction(msg),
    };
  }
}
