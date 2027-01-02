/**
 * YouTube Chat Module
 *
 * Receives the lines of the channel's YouTube live chat from a small reader
 * outside the page (a page can't ask YouTube itself: CORS). The reader finds
 * the broadcast on its own and serves its chat as server-sent events.
 *
 * Read only. A green dot means the reader answers and YouTube answers it, not
 * that a YouTube broadcast is on. Lines go to the handler index.js registers; they never
 * enter the Twitch module, whose users carry Twitch rights.
 */

import { BaseModule, WAITING } from "../base-module.js";
import { mountStreamHealth, READER_URL_KEY } from "../../core/stream-health.js";

export class YouTubeChatModule extends BaseModule {
  constructor() {
    super();
    this.source = null; // EventSource
    this.messageHandler = null;
  }

  getDisplayName() {
    return "▶️ YouTube Chat";
  }

  getConfig() {
    return {
      connection: {
        url: {
          type: "text",
          label: "Chat reader URL",
          default: "",
          setup: true,
          placeholder: "http://127.0.0.1:8097/chat",
          stored_as: "youtube_chat_url",
        },
        reconnect_delay: {
          type: "number",
          label: "Reconnect Delay (ms)",
          default: 5000,
          min: 1000,
          max: 60000,
          step: 1000,
          stored_as: "youtube_reconnect_delay",
        },
      },
      stream_health: {
        health_url: {
          type: "text",
          label: "Stream health reader URL (📡 here and on Twitch Chat; reload the page after a change)",
          default: "",
          required: false,
          placeholder: "http://127.0.0.1:8098/health",
          stored_as: READER_URL_KEY,
        },
      },
    };
  }

  async initialize(container) {
    await super.initialize(container);
    mountStreamHealth(this, "youtube");
  }

  /** param {Function} handler - called with {username, message, userId, messageId, badges} */
  registerMessageHandler(handler) {
    this.messageHandler = handler;
  }

  async doConnect() {
    this._close();
    this.shouldReconnect = true;
    const url = this.getConfigValue("url", "");
    this.setFault("youtube", WAITING);
    const source = new EventSource(url);
    this.source = source;

    source.onmessage = (event) => this._handleLine(event.data);

    await new Promise((resolve, reject) => {
      source.onopen = () => {
        this.updateStatus(true);
        this._askReader(url);
        this.log(`✅ YouTube chat reader connected at ${url}`);
        resolve();
      };
      source.onerror = () => {
        if (this.source !== source) return;
        if (this.connected) this.log("❌ YouTube chat reader lost");
        this.updateStatus(false);
        // CONNECTING: the browser retries by itself and sends Last-Event-ID, so
        // no line is lost. CLOSED: it has given up, so we start over.
        if (source.readyState === EventSource.CLOSED) this._scheduleReconnect();
        reject(new Error("the chat reader does not answer; retrying"));
      };
    });
  }

  async doDisconnect() {
    this._close();
    this.log("🔌 YouTube chat disconnected");
  }

  // BaseModule.disconnect() calls only this when the module isn't connected, so
  // a source still retrying has to be closed here.
  _cleanupReconnect() {
    super._cleanupReconnect();
    this._close();
  }

  _close() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this.readerTimer);
    this.source?.close();
    this.source = null;
  }

  /**
   * Does YouTube answer the reader? Asked every 30 s: the reader's stream
   * carries chat lines only, it has no event for its own trouble.
   */
  async _askReader(url) {
    clearTimeout(this.readerTimer);
    const source = this.source;
    if (!source) return;
    try {
      const response = await fetch(url.replace(/\/chat$/, "/status"), { signal: AbortSignal.timeout(5000) });
      const { error, lastOkAt } = await response.json();
      if (this.source !== source) return;
      // It asks YouTube at least every 20 s; no good answer for 2 minutes is a fault without an error too.
      const old = !lastOkAt || Date.now() - Date.parse(lastOkAt) > 120_000;
      this.setFault("youtube", error ? `the chat reader can't read YouTube: ${error}` : old ? "the chat reader hears nothing from YouTube" : null);
    } catch (err) {
      if (this.source !== source) return;
      this.setFault("youtube", `the chat reader does not say how it is: ${err.message}`);
    }
    this.readerTimer = setTimeout(() => this._askReader(url), 30_000);
  }

  _handleLine(data) {
    let line;
    try {
      line = JSON.parse(data);
    } catch (err) {
      this.log(`💥 Bad line from the YouTube chat reader: ${err.message}`);
      return;
    }
    if (!line?.user || !line?.text) return;
    Promise.resolve(
      this.messageHandler?.({
        username: String(line.user),
        message: String(line.text),
        userId: String(line.user_id ?? ""),
        messageId: String(line.id ?? ""),
        badges: line.badges ?? [],
      }),
    ).catch((err) => this.log(`💥 YouTube chat handler failed: ${err.message}`));
  }
}
