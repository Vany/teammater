// ============================
// HTTP UTILITIES
// ============================

const apiListeners = new Set();

/**
 * Be told how every Twitch API call went, whoever made it.
 * @param {Function} fn - called with null (the API answered) or the reason it did not
 */
export function onTwitchApi(fn) {
  apiListeners.add(fn);
}

const tellApi = (reason) => apiListeners.forEach((fn) => fn(reason));

/**
 * Generic HTTP request wrapper for Twitch API calls
 * Automatically injects OAuth token and Client-ID from storage
 * @param {string} url - Full API endpoint URL
 * @param {Object} options - Fetch options (method, headers, body, etc.)
 * @returns {Promise<Response>} - Fetch response object
 * @throws {Error} - If request fails with status code and error text
 */
export async function request(url, options = {}) {
  const token = localStorage.getItem("twitch_token");
  const CLIENT_ID = localStorage.getItem("twitch_client_id");

  const defaultOptions = {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Client-Id": CLIENT_ID,
      "Content-Type": "application/json",
    },
  };

  const mergedOptions = {
    ...defaultOptions,
    ...options,
    headers: {
      ...defaultOptions.headers,
      ...options.headers,
    },
  };

  let response;
  try {
    response = await fetch(url, mergedOptions);
  } catch (error) {
    tellApi(`Twitch API unreachable: ${error.message}`);
    throw error;
  }
  // Any other refusal (a bad title, a missing scope) is about that one call.
  tellApi(
    response.status === 401
      ? "Twitch no longer accepts the token (401)"
      : response.status >= 500
        ? `Twitch API fails (${response.status})`
        : null,
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`API request failed: ${response.status} - ${errorText}`);
  }

  return response;
}

// ============================
// DECK (QUEUE/STACK) UTILITIES
// ============================

/**
 * Persistent double-ended queue backed by localStorage
 * Supports push/pop (stack operations) and unshift/shift (queue operations)
 * Batches mutations and flushes to localStorage periodically for performance
 *
 * Operations:
 * - push(item): Add to end (stack push)
 * - pop(): Remove from end (stack pop)
 * - unshift(item): Add to front (queue enqueue)
 * - shift(): Remove from front (queue dequeue)
 * - peekTop(): View last item without removing
 * - peekBottom(): View first item without removing
 * - clear(): Remove all items
 * - all(): Get copy of all items
 * - size(): Get item count
 * - flush(): Force immediate write to localStorage
 */
export class PersistentDeck {
  /**
   * @param {string} name - localStorage key for persistence
   * @param {number} flushInterval - Milliseconds between auto-flushes (default: 1000)
   */
  constructor(name, flushInterval = 1000) {
    this.key = name;
    this.flushInterval = flushInterval;
    this.dirty = false;
    this._load();
    this._startAutoFlush();
  }

  _load() {
    const raw = localStorage.getItem(this.key);
    this.data = raw ? JSON.parse(raw) : [];
  }

  _save() {
    localStorage.setItem(this.key, JSON.stringify(this.data));
    this.dirty = false;
  }

  _markDirty() {
    this.dirty = true;
  }

  _startAutoFlush() {
    this.timer = setInterval(() => {
      if (this.dirty) {
        this._save();
      }
    }, this.flushInterval);
  }

  push(item) {
    this.data.push(item);
    this._markDirty();
  }

  pop() {
    const item = this.data.pop();
    this._markDirty();
    return item;
  }

  unshift(item) {
    this.data.unshift(item);
    this._markDirty();
  }

  shift() {
    const item = this.data.shift();
    this._markDirty();
    return item;
  }

  peekTop() {
    return this.data[this.data.length - 1];
  }

  peekBottom() {
    return this.data[0];
  }

  clear() {
    this.data = [];
    this._markDirty();
  }

  all() {
    return [...this.data];
  }

  size() {
    return this.data.length;
  }

  /**
   * Force immediate write to localStorage
   * Useful before page unload or critical operations
   */
  flush() {
    if (this.dirty) {
      this._save();
    }
  }

  /**
   * Stop auto-flush timer and write final state
   */
  destroy() {
    clearInterval(this.timer);
    this.flush();
  }
}

// ============================
// IRC UTILITIES
// ============================

/**
 * Parse IRC tags from raw IRC message
 * IRC tags format: @key1=value1;key2=value2;key3=value3 :rest of message
 * Used to extract metadata like user-id, message-id, badges, etc.
 *
 * @param {string} rawMessage - Raw IRC message string starting with @
 * @returns {Object|null} - Object with tag key-value pairs, or null if no tags present
 *
 * @example
 *   Input: "@user-id=123;msg-id=abc :user!user@user PRIVMSG #channel :hello"
 *   Output: { "user-id": "123", "msg-id": "abc" }
 */
export function parseIrcTags(rawMessage) {
  if (!rawMessage.startsWith("@")) return null;

  const tagEnd = rawMessage.indexOf(" ");
  if (tagEnd === -1) return null;

  const tagsString = rawMessage.substring(1, tagEnd);
  const tags = {};

  tagsString.split(";").forEach((tag) => {
    const [key, value] = tag.split("=");
    tags[key] = value || "";
  });

  return tags;
}

/**
 * Parse IRC PRIVMSG correctly handling tags, prefix, and message
 * Properly extracts username and message text from tagged IRC messages
 *
 * Format: [@tags] :nick!user@host PRIVMSG #channel :message
 *
 * @param {string} rawMessage - Raw IRC message
 * @returns {{username: string, message: string}|null} - Parsed data or null if not PRIVMSG
 *
 * @example
 *   parseIrcMessage("@emotes=0-4:123 :nick!nick@nick.tmi.twitch.tv PRIVMSG #channel :hello")
 *   => { username: "nick", message: "hello" }
 */
export function parseIrcMessage(rawMessage) {
  let message = rawMessage;

  // Strip tags if present
  if (message.startsWith("@")) {
    const tagEnd = message.indexOf(" ");
    if (tagEnd === -1) return null;
    message = message.substring(tagEnd + 1);
  }

  // Parse IRC prefix and command
  // Format: :nick!user@host PRIVMSG #channel :message text\r\n
  // Note: IRC messages end with \r\n, so we need to handle that
  const match = message.match(
    /^:([^!]+)![^\s]+ PRIVMSG #[^\s]+ :(.+?)(?:\r\n)?$/,
  );
  if (!match) return null;

  return {
    username: match[1],
    message: match[2].trim(),
  };
}

// ============================
// LANGUAGE DETECTION
// ============================

/**
 * Detect language of text based on Unicode script ranges
 * Fast, zero-dependency detection for Cyrillic (Russian) vs Latin (English)
 *
 * @param {string} text - Text to analyze
 * @returns {"ru"|"en"|"unknown"} - Detected language code
 *
 * @example
 *   detectLanguage("Привет мир") => "ru"
 *   detectLanguage("Hello world") => "en"
 *   detectLanguage("123 !@#") => "unknown"
 */
export function detectLanguage(text) {
  const cyrillicCount = (text.match(/[\u0400-\u04FF]/g) || []).length;
  const latinCount = (text.match(/[A-Za-z]/g) || []).length;

  if (cyrillicCount > latinCount) return "ru";
  if (latinCount > cyrillicCount) return "en";
  return "unknown";
}

// ============================
// SPEECH SYNTHESIS
// ============================

/** BCP 47 tags are case-insensitive, and the underscore form ("ru_RU") turns up
 *  in voice lists even though the spec says hyphen — normalize both away. */
const normalizeLangTag = (tag) => tag.replace("_", "-").toLowerCase();

/**
 * Pick the best available SpeechSynthesis voice for a language tag.
 *
 * Matches on the PRIMARY subtag ("ru"), then prefers an exact region match.
 * The old exact `v.lang === "ru-RU"` test found nothing whenever the installed
 * voice was tagged "ru" or "ru_RU", and a missing voice used to mean English.
 *
 * Returns null when the voice list is not populated yet: getVoices() is empty
 * until the engine fires `voiceschanged`, which is well after page load. That
 * is NOT an error - callers must leave `utterance.voice` unset and let the
 * engine choose from `utterance.lang`, which it does correctly.
 *
 * @param {string} languageTag - BCP 47 tag, e.g. "ru-RU"
 * @param {string|null} nameHint - substring of a preferred voice name (voice "type")
 * @returns {SpeechSynthesisVoice|null}
 */
export function pickVoice(languageTag, nameHint = null) {
  const want = normalizeLangTag(languageTag);
  const primary = want.split("-")[0];

  const candidates = speechSynthesis
    .getVoices()
    .filter((v) => normalizeLangTag(v.lang).split("-")[0] === primary);

  if (candidates.length === 0) return null;

  if (nameHint) {
    const hint = nameHint.toLowerCase();
    const hinted = candidates.find((v) => v.name.toLowerCase().includes(hint));
    if (hinted) return hinted;
  }

  return candidates.find((v) => normalizeLangTag(v.lang) === want) || candidates[0];
}
