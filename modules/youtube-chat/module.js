/**
 * YouTube Chat Module
 *
 * Receives the lines of the channel's YouTube live chat from a small reader
 * outside the page (a page can't ask YouTube itself: CORS). The reader finds
 * the broadcast on its own and serves its chat as server-sent events.
 *
 * Read only. A connected module means the reader answers, not that a YouTube
 * broadcast is on. Lines go to the handler index.js registers; they never
 * enter the Twitch module, whose users carry Twitch rights.
 */

import { BaseModule } from "../base-module.js";
import { mountStreamHealth } from "../../core/stream-health.js";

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
          default: "http://127.0.0.1:8097/chat",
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
    const url = this.getConfigValue("url", "http://127.0.0.1:8097/chat");
    const source = new EventSource(url);
    this.source = source;

    source.onmessage = (event) => this._handleLine(event.data);

    await new Promise((resolve, reject) => {
      source.onopen = () => {
        this.updateStatus(true);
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
    this.source?.close();
    this.source = null;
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
