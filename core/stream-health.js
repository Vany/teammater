/**
 * Stream health: the 📡 badge of the OBS, Twitch Chat and YouTube Chat panels,
 * and the two readings behind the last two. The phone gets the same words over
 * the bus (`stream_health`).
 *
 *   YouTube  its own API says good / ok / bad and why (the Live Streaming API).
 *   Twitch   its API has no health at all, only live / viewers / start. So the
 *            badge joins that with the leg relay → Twitch, measured on the relay.
 *
 * Both come through a small reader outside the page (http://127.0.0.1:8098/health,
 * about one event every 5 s). Whatever is not known is "no data", never green.
 */

const READER_URL = "http://127.0.0.1:8098/health";
const STALE_MS = 20_000; // four missed events
const DROP_WARN_MS = 60_000;
const ALERT_COOLDOWN_MS = 10_000; // as in the OBS module
const CONNECT_GRACE_MS = 15_000;
const SILENT_ALERT_MS = 20_000;
const MIN_KBPS = 50;

// ──────────────────── the badge ────────────────────

const BADGE = { ok: "active", warn: "warning", bad: "bad", off: "inactive", unknown: "disconnected" };

/** The 📡 badge, placed after the panel's connection dot. */
export function addStreamBadge(container) {
  const badge = document.createElement("span");
  badge.textContent = "📡";
  paintStreamBadge(badge, "unknown", "Streaming status");
  container.querySelector(".module-header .status-indicator").after(badge);
  return badge;
}

/** @param {"ok"|"warn"|"bad"|"off"|"unknown"} level */
export function paintStreamBadge(badge, level, title) {
  badge.className = `obs-stream-indicator obs-${BADGE[level]}`;
  badge.title = title;
}

// ──────────────────── the reader ────────────────────

const listeners = new Set();
let source = null;
let staleTimer = null;

function publish(health) {
  clearTimeout(staleTimer);
  staleTimer = setTimeout(() => publish(null), STALE_MS);
  for (const listener of listeners) {
    try {
      listener(health);
    } catch (err) {
      console.error("stream health:", err);
    }
  }
}

function openReader() {
  source = new EventSource(READER_URL);
  source.onmessage = (event) => {
    let health = null;
    try {
      health = JSON.parse(event.data);
    } catch {
      // stays null: "no data"
    }
    publish(health);
  };
  source.onerror = () => {
    publish(null);
    // CONNECTING: the browser retries by itself. CLOSED: it has given up.
    if (source.readyState === EventSource.CLOSED) setTimeout(openReader, 5000);
  };
}

// ──────────────────── words ────────────────────

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** @param {{live, viewers, startedAt}|null} site - what the platform shows, null = unknown */
function describeSite(site) {
  if (!site) return "no data";
  if (!site.live) return "offline";
  return [
    "LIVE",
    site.viewers === null ? "viewers: no data" : `${site.viewers} 👁`,
    site.startedAt ? duration(Date.now() - Date.parse(site.startedAt)) : null,
  ].filter(Boolean).join(" · ");
}

/** @param {{size, fps, declaredKbps, newestAge}|null} seen - what Twitch gives a viewer */
function describeViewer(seen) {
  if (!seen) return "no data";
  return [
    seen.size,
    seen.fps && `${seen.fps} fps`,
    seen.declaredKbps && `${seen.declaredKbps} kbps declared`,
    seen.newestAge === null ? "age: no data" : `newest video ${seen.newestAge} s old`,
  ].filter(Boolean).join(" · ");
}

// ──────────────────── YouTube ────────────────────

/**
 * @param {Object|null} youtube - {access, live, viewers, startedAt, receiving, health, issues[]}; receiving, health null = unknown
 * @param {boolean} stopped - OBS is known not to stream
 * @returns {{level, text, trouble?: boolean}}
 */
export function judgeYouTube(youtube, stopped = false) {
  if (!youtube) return { level: "unknown", text: "no data" };
  if (!youtube.access) return { level: "unknown", text: "no data: no sign-in to YouTube" };
  if (youtube.receiving === false) {
    // YouTube keeps a broadcast on for a while after OBS has stopped: a normal end.
    return youtube.live && !stopped
      ? { level: "bad", text: "YouTube receives NOTHING", trouble: true }
      : { level: "off", text: "not streaming" };
  }
  const level = { good: "ok", ok: "warn", bad: "bad" }[youtube.health];
  if (!level) return { level: "unknown", text: "no data from YouTube yet" };
  return {
    level,
    text: [youtube.health, ...(youtube.issues ?? [])].join(" · "),
    trouble: level === "bad",
  };
}

// ──────────────────── Twitch ────────────────────

/**
 * @param {Object|null} relay - {in: {kbps, ms}|null, push: {twitch: {kbps, dropped, ms}}}, null = no answer from it
 * @param {Object|null} site - what Twitch shows
 * @param {Object} now
 *   obs       OBS's own streamingInfo while it streams, else null
 *   stopped   OBS is known not to stream
 *   viaRelay  this stream has been seen on the relay
 *   dropping  frames were dropped on this leg within the last minute
 */
export function judgeTwitch(relay, site, { obs = null, stopped = false, viaRelay = false, dropping = false } = {}) {
  if (!relay) return { level: "unknown", text: "no data" };

  if (!relay.in) {
    if (stopped) return { level: "off", text: "not streaming" };
    if (viaRelay) return { level: "bad", text: "LOST: the relay gets no stream", trouble: true };
    if (!obs || !site?.live) return { level: "unknown", text: "no data: nothing comes through the relay" };
    // OBS streams past the relay and Twitch shows a broadcast: OBS's own numbers are this leg.
    const rate = obs.total_frames > 0 ? (obs.dropped_frames / obs.total_frames) * 100 : 0;
    const text = `direct from OBS · ${obs.bitrate_kbps} kbps · ↓${obs.dropped_frames}f`;
    if (obs.bitrate_kbps < MIN_KBPS) return { level: "bad", text: `STUCK · ${text}`, trouble: true };
    return { level: rate > 1 ? "warn" : "ok", text };
  }

  const starting = relay.in.ms < CONNECT_GRACE_MS;
  const push = relay.push?.twitch;
  if (!push) {
    return starting
      ? { level: "warn", text: "connecting…" }
      : { level: "bad", text: "NOT SENT: the relay has the stream, Twitch does not get it", trouble: true };
  }
  const text = [
    push.kbps === null ? "measuring…" : `${push.kbps} kbps`,
    push.dropped === null ? "drops: no data" : `↓${push.dropped}f`,
    push.ms === null ? null : duration(push.ms),
  ].filter(Boolean).join(" · ");
  // No number long after the start: the leg has just come back, or does not really connect.
  if (push.kbps === null) return { level: "warn", text, trouble: !starting };
  if (push.kbps < MIN_KBPS) return { level: "bad", text: `STUCK · ${text}`, trouble: true };
  if (dropping || (relay.in.kbps !== null && push.kbps < relay.in.kbps / 2)) return { level: "warn", text };
  // Usual for the first minute or two; later it means the stream goes somewhere else.
  if (site && !site.live) return { level: "warn", text: `${text} · Twitch does not show it yet` };
  return { level: "ok", text };
}

/** Twitch's reading with what has to be remembered between events. */
function twitchReader(module, readSite) {
  let dropped = null; // the leg's last count; null = no connection to compare with
  let droppedAt = -Infinity;
  let viaRelay = false;
  let silentSince = null;
  let stoppedFor = 0; // readings in a row with OBS known not to stream
  return (health) => {
    const obsModule = module.moduleManager?.get("obs");
    const known = !!obsModule?.isConnected();
    const obs = known && obsModule.isStreaming() ? obsModule.streamingInfo : null;
    const relay = health?.relay ?? null;
    const site = readSite();
    let alarm = null;

    // Forgotten at the second reading: just after the bus reconnects, OBS's state has not arrived yet and looks like a stop.
    stoppedFor = known && !obs ? stoppedFor + 1 : 0;
    if (relay?.in) viaRelay = true;
    // Without OBS's word the end shows only on Twitch, and the alarm has sounded by then.
    else if (stoppedFor >= 2 || (relay && !obs && site && !site.live)) viaRelay = false;

    // The relay's numbers gone during a stream: the relay itself may be gone.
    if (relay || !viaRelay) silentSince = null;
    else silentSince ??= Date.now();
    if (silentSince && Date.now() - silentSince >= SILENT_ALERT_MS) {
      silentSince = Infinity; // said once
      alarm = "no word from the relay for 20 s";
    }

    const before = dropped;
    dropped = relay?.push?.twitch?.dropped ?? null;
    // The count starts again at 0 with every new connection to Twitch.
    if (before !== null && dropped > before) {
      droppedAt = Date.now();
      alarm ??= `${dropped - before} new dropped frames (${dropped} in all)`;
    }
    const dropping = Date.now() - droppedAt < DROP_WARN_MS;
    const stopped = known && !obs;
    return { ...judgeTwitch(relay, site, { obs, stopped, viaRelay, dropping }), stopped, site, alarm, viewer: describeViewer(health?.twitch) };
  };
}

// ──────────────────── the panel ────────────────────

/**
 * Adds the badge and two lines of words to a chat panel. A fault here leaves the
 * rest of the module working.
 * @param {BaseModule} module - already initialized
 * @param {"twitch"|"youtube"} platform
 * @param {Function} [readSite] - Twitch only: () => {live, viewers, startedAt} or null
 */
export function mountStreamHealth(module, platform, readSite) {
  try {
    const read = platform === "twitch"
      ? twitchReader(module, readSite)
      : (health) => {
          const obs = module.moduleManager?.get("obs");
          const youtube = health?.youtube ?? null;
          const stopped = !!obs?.isConnected() && !obs.isStreaming();
          return { ...judgeYouTube(youtube, stopped), stopped, site: youtube?.access ? youtube : null };
        };
    const panel = new HealthPanel(module, platform, read);
    listeners.add((health) => panel.update(health));
    if (!source) openReader();
    panel.update(null);
  } catch (err) {
    module.log(`💥 Stream health failed: ${err.message}`);
  }
}

class HealthPanel {
  constructor(module, platform, read) {
    Object.assign(this, { module, platform, read });
    this.name = { twitch: "Twitch", youtube: "YouTube" }[platform];
    this.recent = []; // was there trouble, in the last six readings
    this.alarmed = false;
    this.alertedAt = -Infinity;

    this.badge = addStreamBadge(module.ui.container);
    this.leg = document.createElement("span");
    this.site = document.createElement("span");
    const box = document.createElement("div");
    box.className = "stream-health";
    this.viewer = document.createElement("span"); // words only: it moves neither the badge nor the alarm
    const rows = [["Health", this.leg], [this.name, this.site]];
    if (platform === "twitch") rows.push(["Viewers get", this.viewer]);
    for (const [label, value] of rows) {
      const row = document.createElement("div");
      row.append(`${label}: `, value);
      box.append(row);
    }
    module.ui.configPanel.before(box);
  }

  update(health) {
    const { level, text, trouble, stopped, site, alarm, viewer } = this.read(health);
    const shown = describeSite(site);
    paintStreamBadge(this.badge, level, `${this.name}: ${text}`);
    this.leg.textContent = text;
    this.leg.className = `health-${level}`;
    this.site.textContent = shown;
    if (viewer) this.viewer.textContent = viewer;

    // One bad reading can be the normal end of a stream or a hiccup; two of six are not,
    // also when good ones stand between them. One alarm per outage; "no data" neither starts nor ends one.
    // Nor does anything after OBS has stopped: the relay and the platforms notice a normal end later than OBS.
    if (level !== "unknown") this.recent = [...this.recent, !!trouble && !stopped].slice(-6);
    const bad = this.recent.filter(Boolean).length;
    if (!bad) this.alarmed = false;
    if (bad >= 2 && trouble && !stopped && !this.alarmed) {
      this.alarmed = true;
      this._alert(text);
    } else if (alarm && !this.alarmed && !stopped && Date.now() - this.alertedAt > ALERT_COOLDOWN_MS) this._alert(alarm);

    this.module.moduleManager?.get("obs")?._sendCmd("stream_health", { platform: this.platform, level, text, site: shown });
  }

  /** The log line and, under the 👻 Boo checkbox, the sound: as for OBS's own drops. */
  _alert(text) {
    this.alertedAt = Date.now();
    this.module.log(`⚠️ ${this.name} stream: ${text}`);
    const boo = document.getElementById("booCheckbox");
    if (boo && !boo.checked) return;
    window.mp3?.("startup", 0.2);
  }
}
