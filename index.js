/**
 * Teammater - Modular Architecture Version
 *
 * Main application using the new module system.
 * This replaces the monolithic index.js with a clean modular approach.
 */

import { ModuleManager } from "./core/module-manager.js";
import { ActionRegistry } from "./core/action-registry.js";

// Import modules
import { LLMModule } from "./modules/llm/module.js";
import { MusicQueueModule } from "./modules/music-queue/module.js";
import { MinecraftModule } from "./modules/minecraft/module.js";
import { EchowireModule } from "./modules/echowire/module.js";
import { GladosLinkModule } from "./modules/glados-link/module.js";
import { TwitchChatModule } from "./modules/twitch-chat/module.js";
import { YouTubeChatModule } from "./modules/youtube-chat/module.js";
import { TwitchEventSubModule } from "./modules/twitch-eventsub/module.js";
import { TwitchStreamModule } from "./modules/twitch-stream/module.js";
import { OBSModule } from "./modules/obs/module.js";

// Import configuration
import {
  CHAT_ACTIONS,
  DEFAULT_PRESETS,
  getDefaultRewards,
  TWITCH_CLIENT_ID_KEY,
  TWITCH_SCOPES,
  VOICE_ACTIONS,
} from "./config.js";

// Import utilities
import { request, pickVoice } from "./utils.js";

// Import actions for test button
import { voice, minaret_use } from "./actions.js";

// Expose immediately at module load (before async initialize completes)
window.voice = voice;
window.minaret_use = minaret_use;

// ============================
// GLOBAL STATE
// ============================

// Mark this tab as master for UserScript
window.i_am_a_master = true;

let moduleManager = null;
let actionRegistry = null;

let currentUserId = null;
let throttle = {};
let love_timer = Date.now();
let customRewards = {};
let llmProcessing = false;
let llmPendingRun = false; // new messages arrived while LLM was busy

// DOM cache
const DOM = {};

// ============================
// INITIALIZATION
// ============================

async function initialize() {
  // Cache DOM elements
  cacheDOMElements();

  // Initialize stored elements
  initializeStoredElements();

  // Create module manager with log forwarding to OBS bus for mobile
  moduleManager = new ModuleManager();
  moduleManager.setLogger((msg) => {
    systemLog(msg);
    const obsModule = moduleManager.get('obs');
    if (obsModule?.isConnected()) obsModule.forwardLog(msg);
  });

  // Create action registry
  actionRegistry = new ActionRegistry();
  actionRegistry.setLogger(log);

  // Register modules
  registerModules();

  // Initialize modules (render UI)
  const container = document.getElementById("modules-container");
  await moduleManager.initializeAll(container);

  // Setup authentication
  await setupAuthentication();

  // Setup UI event listeners
  setupUIListeners();

  // Voice actions menu next to TEST button
  setupVoiceActionsMenu();

  log("∞ Teammater initialized (modular)");
}

/**
 * Cache all DOM element references
 */
function cacheDOMElements() {
  DOM.output = document.getElementById("output");
  DOM.audio = document.getElementById("myAudio");
  DOM.loudCheckbox = document.getElementById("loudCheckbox");
}

/**
 * Initialize stored elements system
 */
function initializeStoredElements() {
  const elements = document.querySelectorAll("[stored_as]");

  elements.forEach((el) => {
    const key = el.getAttribute("stored_as");
    const defaultValue = el.getAttribute("stored_default");

    let storedValue = localStorage.getItem(key);

    // If no stored value and default is provided, write default
    if (storedValue === null && defaultValue !== null) {
      storedValue = defaultValue;
      localStorage.setItem(key, defaultValue);
      log(`💾 Initialized ${key} = ${defaultValue} (default)`);
    }

    // Restore from storage
    if (storedValue !== null) {
      if (el.type === "checkbox") {
        el.checked = storedValue === "true";
      } else if (
        el.tagName === "SELECT" ||
        el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA"
      ) {
        el.value = storedValue;
      }
    }

    // Setup auto-save on change
    el.addEventListener("change", () => {
      if (el.type === "checkbox") {
        localStorage.setItem(key, el.checked);
        log(`💾 Stored ${key} = ${el.checked}`);
      } else {
        localStorage.setItem(key, el.value);
        log(`💾 Stored ${key} = ${el.value}`);
      }
    });
  });

  log(`✅ Initialized ${elements.length} stored elements`);
}

/**
 * Register all modules
 */
function registerModules() {
  // External connectors
  moduleManager.register("llm", new LLMModule());
  moduleManager.register("music-queue", new MusicQueueModule());
  moduleManager.register("minecraft", new MinecraftModule());
  moduleManager.register("echowire", new EchowireModule());
  moduleManager.register("glados-link", new GladosLinkModule());
  moduleManager.register("obs", new OBSModule());

  // The two chats stand together, YouTube above Twitch: panels follow this order
  moduleManager.register("youtube-chat", new YouTubeChatModule());

  // Twitch integration
  moduleManager.register("twitch-chat", new TwitchChatModule());
  moduleManager.register("twitch-eventsub", new TwitchEventSubModule());
  moduleManager.register("twitch-stream", new TwitchStreamModule());

  log("📦 Registered 9 modules");
}

// ============================
// AUTHENTICATION
// ============================

async function setupAuthentication() {
  const CLIENT_ID = localStorage.getItem(TWITCH_CLIENT_ID_KEY) || "";

  if (!CLIENT_ID) {
    log("❌ Twitch Client ID is not set!");
    log("📝 Please enter your Client ID in the input field");
    return;
  }

  // lore-ok[c302daaa]: fixed — extractToken() is now checked first (below),
  // so a fresh redirect token can no longer lose to a stale stored one.
  // extractToken() FIRST: a fresh #access_token fragment means we just came
  // back from the OAuth redirect, and `||` short-circuiting the other way
  // meant any stale stored token — even an expired one — silently won every
  // time, so the fresh token was never read AND extractToken()'s hash-clearing
  // side effect never ran. The stale token would then fail fetchUsername(),
  // clear itself, and tell the user to reload — at which point the fragment
  // (still sitting in the URL, never consumed) would finally work. One
  // avoidable round trip through a scary "Authentication failed" message.
  // extractToken() itself returns null harmlessly when there's no fragment,
  // so this is a safe unconditional first check, not just a reordering.
  const existingToken = extractToken() || localStorage.getItem("twitch_token");

  if (!existingToken) {
    authenticate(CLIENT_ID);
    return;
  }

  // Fetch user info
  const username = await fetchUsername(existingToken);
  if (!username) {
    localStorage.removeItem("twitch_token");
    log(
      "❌ Authentication failed - token cleared. Update Client ID or token and reload.",
    );
    return;
  }

  log(`🎯 Authenticated as: ${username}`);

  // Setup module manager with global state and helpers
  setupModuleManagerContext();

  // Setup action registry — before the chats connect: connecting everything
  // takes seconds, and lines said meanwhile would pass the spam rules unread.
  setupActions();

  // Connect modules
  await connectModules(existingToken, username);
}

function extractToken() {
  const hash = window.location.hash;
  if (hash.includes("access_token")) {
    const params = new URLSearchParams(hash.substr(1));
    const token = params.get("access_token");
    if (token) {
      localStorage.setItem("twitch_token", token);
      window.location.hash = "";
      return token;
    }
  }
  return null;
}

function authenticate(CLIENT_ID) {
  const REDIRECT_URI = window.location.origin;
  const authURL = `https://id.twitch.tv/oauth2/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=token&scope=${TWITCH_SCOPES.join("+")}`;
  window.location.href = authURL;
}

async function fetchUsername(token) {
  try {
    const response = await fetch("https://api.twitch.tv/helix/users", {
      headers: {
        Authorization: `Bearer ${token}`,
        "Client-Id": localStorage.getItem(TWITCH_CLIENT_ID_KEY),
      },
    });

    if (!response.ok) {
      log(`❌ Failed to fetch user: ${response.status} ${response.statusText}`);
      return null;
    }

    const data = await response.json();
    const user = data.data?.[0];
    if (!user) {
      log("❌ Failed to fetch user: no user data in response");
      return null;
    }
    currentUserId = user.id;
    return user.login;
  } catch (error) {
    log(`❌ Failed to fetch user: ${error.message}`);
    return null;
  }
}

// ============================
// MODULE CONNECTION
// ============================

async function connectModules(token, username) {
  // Music Queue honours its checkbox like every other module. It was connected
  // unconditionally under an "always enabled" comment, and BaseModule.connect()
  // does not check this.enabled — so a module the operator had switched off came
  // back on every page load, silently overriding the persisted
  // music_queue_enabled=false.
  const musicModule = moduleManager.get("music-queue");
  if (musicModule?.isEnabled()) {
    await musicModule.connect().catch((err) => {
      log(`⚠️ Music Queue connection failed: ${err.message}`);
    });
  }

  // Connect LLM (if enabled)
  const llmModule = moduleManager.get("llm");
  if (llmModule?.isEnabled()) {
    await llmModule.connect().catch((err) => {
      log(`⚠️ LLM connection failed: ${err.message}`);
    });
  }

  // Connect Minecraft (if enabled)
  const minecraftModule = moduleManager.get("minecraft");
  if (minecraftModule?.isEnabled()) {
    await minecraftModule.connect().catch((err) => {
      log(`⚠️ Minecraft connection failed: ${err.message}`);
    });
  }

  // Connect Echowire (if enabled)
  const echowireModule = moduleManager.get("echowire");
  if (echowireModule?.isEnabled()) {
    await echowireModule.connect().catch((err) => {
      log(`⚠️ Echowire connection failed: ${err.message}`);
    });
  }

  // Connect GLaDOS (if enabled)
  const gladosModule = moduleManager.get("glados-link");
  if (gladosModule?.isEnabled()) {
    await gladosModule.connect().catch((err) => {
      log(`⚠️ GLaDOS link failed: ${err.message}`);
    });
  }

  // Connect OBS (if enabled)
  const obsModule = moduleManager.get("obs");
  if (obsModule?.isEnabled()) {
    await obsModule.connect().catch((err) => {
      log(`⚠️ OBS connection failed: ${err.message}`);
    });
  }

  // Connect Twitch Chat
  const chatModule = moduleManager.get("twitch-chat");
  if (chatModule) {
    await chatModule.setAuth(token, username, currentUserId).catch((err) => {
      log(`⚠️ Twitch Chat connection failed: ${err.message}`);
    });

    // Register message handler for chat actions
    chatModule.registerMessageHandler(handleChatMessage);
  }

  // Connect YouTube Chat — not awaited: whatever happens to it, Twitch goes on.
  const youtubeModule = moduleManager.get("youtube-chat");
  if (youtubeModule) {
    youtubeModule.registerMessageHandler(handleYouTubeMessage);
    if (youtubeModule.isEnabled()) {
      youtubeModule.connect().catch((err) => {
        log(`⚠️ YouTube Chat: ${err.message}`);
      });
    }
  }

  // Connect Twitch EventSub (if moderator or own channel)
  const eventSubModule = moduleManager.get("twitch-eventsub");
  if (eventSubModule) {
    await eventSubModule.setUserId(currentUserId).catch((err) => {
      log(`⚠️ Twitch EventSub connection failed: ${err.message}`);
    });

    // Register redemption handler
    eventSubModule.registerRedemptionHandler(handleRedemption);
  }

  // Connect Twitch Stream
  const streamModule = moduleManager.get("twitch-stream");
  if (streamModule) {
    await streamModule.setUserId(currentUserId).catch((err) => {
      log(`⚠️ Twitch Stream connection failed: ${err.message}`);
    });
    streamModule.setPresets(DEFAULT_PRESETS);
  }

  // Initialize rewards, now or as soon as EventSub is connected
  await eventSubModule?.setRewardsLoader(initializeRewards);

  log("✅ All modules connected");
}

// ============================
// MODULE MANAGER CONTEXT SETUP
// ============================

function setupModuleManagerContext() {
  // Set global state
  moduleManager.setGlobalState({
    currentUserId,
    throttle,
    love_timer,
  });

  // Set helper functions
  moduleManager.setHelpers({
    log,
    mp3,
    speak,
    request, // Use shared request from utils.js
  });
}

// ============================
// ACTION SYSTEM SETUP
// ============================

function setupActions() {
  // Set chat actions from config
  actionRegistry.setChatActions(CHAT_ACTIONS);

  // Reward actions will be set when rewards are created
  log("✅ Action registry configured");
}

// ============================
// MESSAGE HANDLING
// ============================

async function handleChatMessage(messageData) {
  const { username, message, userId, messageId } = messageData;

  // Display message in UI — unconditional and first on purpose: this is the
  // operator's own private log, not a public side effect, and losing
  // visibility into moderated messages would make it a worse audit trail,
  // not a safer one.
  log(`💬 [TW] ${username}: ${message}`);

  // lore-ok[b19b3181]: fixed — moderation now runs first and returns before
  // sound/Minecraft relay/LLM monitoring; see the block below.
  // Check chat actions BEFORE any side effect that leaves this process:
  // sound and Minecraft relay used to run first, so a message matching a
  // ban/mute rule still played on stream and forwarded into Minecraft chat
  // before moderation ever ran — the exact content the rule exists to
  // suppress. REQUIREMENTS.md/SPEC.md both document moderation as stopping
  // processing; the implementation had it backwards.
  //
  // The self-moderation guard lives in mute()/ban(), NOT here: CHAT_ACTIONS
  // also carries interactive commands like !voice, and gating the whole block
  // on `userId !== currentUserId` silently killed those for the broadcaster in
  // his own channel. Only moderation must refuse to target its own operator.
  if (userId) {
    const context = moduleManager.buildContext();
    const matched = await actionRegistry.executeChatAction(
      message,
      messageData,
      context,
    );

    if (matched) {
      log(`⚡ Chat action executed for: ${message}`);

      // Sync state changes back
      moduleManager.syncStateFromContext(context);
      return; // Don't process further — no sound, no Minecraft, no LLM.
    }
  }

  relayChatLine("TW", username, message);

  // LLM monitoring (if enabled)
  await processLLMMonitoring();
}

/** What a chat line does outside this page's log, whichever chat it came from. */
function relayChatLine(mark, username, message) {
  // Play sound if loud mode is enabled
  if (DOM.loudCheckbox?.checked) {
    mp3("icq");
  }

  // Forward to Minecraft if connected
  const minecraftModule = moduleManager.get("minecraft");
  if (minecraftModule?.isConnected()) {
    minecraftModule.sendMessage(`[${mark}] ${username}`, message);
  }
}

/**
 * A line from the YouTube chat: shown with its mark, sent to the phone and to
 * Minecraft. It runs NO chat action and stays out of the LLM's chat history:
 * those act with the streamer's Twitch rights on a Twitch user, and a YouTube
 * name that looks like a Twitch one is somebody else.
 */
function handleYouTubeMessage({ username, message, userId, messageId }) {
  log(`💬 [YT] ${username}: ${message}`);

  moduleManager.get("obs")?._sendCmd("chat_message", {
    source: "youtube",
    user: username,
    text: message,
    user_id: userId,
    msg_id: messageId,
  });

  // A line that a rule would act on (spam, profanity, a command) goes no
  // further, as on Twitch — only the action itself is left out.
  if (actionRegistry.checkChatActions(message)) return;

  relayChatLine("YT", username, message);
}

async function processLLMMonitoring() {
  if (llmProcessing) {
    llmPendingRun = true; // remember to re-run after current cycle
    return;
  }

  const llmModule = moduleManager.get("llm");
  const chatModule = moduleManager.get("twitch-chat");

  if (!llmModule?.isConnected() || !chatModule?.isConnected()) {
    return;
  }

  llmProcessing = true;
  llmPendingRun = false;

  try {
    const context = moduleManager.buildContext();
    await llmModule.monitorChat(chatModule, context);
  } catch (error) {
    log(`💥 LLM monitoring error: ${error.message}`);
  } finally {
    llmProcessing = false;
    if (llmPendingRun) {
      llmPendingRun = false;
      processLLMMonitoring(); // process accumulated messages
    }
  }
}

// ============================
// REWARD HANDLING
// ============================

async function initializeRewards() {
  const eventSubModule = moduleManager.get("twitch-eventsub");
  if (!eventSubModule?.isConnected()) {
    return;
  }

  log("🎯 Initializing Channel Point Rewards...");

  // Get existing rewards
  const existingRewards = await getCustomRewards();

  // Get reward configs with current nickname
  const rewards = getDefaultRewards();

  // Create missing rewards, match by title prefix or exact title
  for (const [key, config] of Object.entries(rewards)) {
    const prefix = config.title_prefix;
    const exists = existingRewards.find((r) =>
      prefix ? r.title.startsWith(prefix) : r.title === config.title,
    );
    if (!exists) {
      log(`➕ Creating missing reward: ${config.title}`);
      await createCustomReward(key, config);
    } else {
      customRewards[exists.id] = { ...exists, action: config.action, key: key };
      if (exists.title !== config.title) {
        log(`📝 Renaming reward: "${exists.title}" → "${config.title}"`);
        await updateRewardTitle(exists.id, config.title);
      } else {
        log(`✅ Found existing reward: ${exists.title}`);
      }
    }
  }

  // Register reward actions in action registry
  actionRegistry.setRewardActions(customRewards);

  // Update EventSub module with rewards
  eventSubModule.setCustomRewards(customRewards);

  log("🎯 Rewards initialization complete!");
}

async function getCustomRewards() {
  if (!currentUserId) return [];

  try {
    const response = await moduleManager.helpers.request(
      `https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${currentUserId}`,
    );
    const data = await response.json();
    return data.data;
  } catch (error) {
    log(`❌ Error getting rewards: ${error.message}`);
    // Not []: "none exist" makes the caller create every reward again.
    throw error;
  }
}

async function createCustomReward(rewardKey, rewardConfig) {
  if (!currentUserId) return null;

  const actionClosure = rewardConfig.action;
  const { action, ...apiConfig } = rewardConfig;

  try {
    const response = await moduleManager.helpers.request(
      `https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${currentUserId}`,
      {
        method: "POST",
        body: JSON.stringify(apiConfig),
      },
    );

    const data = await response.json();
    const reward = data.data[0];
    customRewards[reward.id] = {
      ...reward,
      action: actionClosure,
      key: rewardKey,
    };
    log(`✅ Created reward: "${reward.title}" (ID: ${reward.id})`);
    return reward;
  } catch (error) {
    log(`❌ Error creating reward: ${error.message}`);
    return null;
  }
}

async function updateRewardTitle(rewardId, newTitle) {
  try {
    await moduleManager.helpers.request(
      `https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${currentUserId}&id=${rewardId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ title: newTitle }),
      },
    );
  } catch (error) {
    log(`❌ Error updating reward title: ${error.message}`);
  }
}

async function handleRedemption(redemption) {
  const rewardId = redemption.reward.id;
  const userName = redemption.user_name;
  const userInput = redemption.user_input || "";

  log(`🎯 Redemption: ${redemption.reward.title} by ${userName}`);

  // Build context
  const context = moduleManager.buildContext();

  // Execute action
  const outcome = await actionRegistry.executeRewardAction(
    rewardId,
    userName,
    userInput,
    context,
  );

  // Sync state changes
  moduleManager.syncStateFromContext(context);

  // A reward we do not own must be left UNTOUCHED. EventSub hands us every
  // redemption on the channel, so PATCHing here at all would cancel and refund
  // rewards the streamer created by hand — and would do it to ALL rewards if
  // initializeRewards() had failed and left the registry empty.
  if (outcome === "UNOWNED") return;

  // Update redemption status
  const eventSubModule = moduleManager.get("twitch-eventsub");
  if (eventSubModule) {
    await eventSubModule.updateRedemptionStatus(
      rewardId,
      redemption.id,
      outcome,
    );
  }
}

// ============================
// UI LISTENERS
// ============================

function setupVoiceActionsMenu() {
  const testBtn = document.querySelector(".test-button");
  if (!testBtn) return;

  // Button
  const menuBtn = document.createElement("button");
  menuBtn.className = "test-button";
  menuBtn.textContent = "🎤";
  menuBtn.title = "Voice Actions";
  testBtn.after(menuBtn);

  // Dropdown
  const menu = document.createElement("div");
  menu.style.cssText = "display:none;position:absolute;background:#222;border:1px solid #444;border-radius:6px;z-index:1000;min-width:160px;box-shadow:0 4px 12px #0008";

  for (const [pattern, action] of Object.entries(VOICE_ACTIONS)) {
    const label = pattern.replace(/[\^$]/g, "").split("|")[0];
    const item = document.createElement("div");
    item.textContent = label;
    item.style.cssText = "padding:8px 12px;cursor:pointer;color:#fff;font-size:13px";
    item.onmouseenter = () => item.style.background = "#444";
    item.onmouseleave = () => item.style.background = "";
    item.onclick = () => {
      menu.style.display = "none";
      const context = moduleManager.buildContext();
      action(context, "manual", label);
    };
    menu.appendChild(item);
  }
  document.body.appendChild(menu);

  menuBtn.onclick = (e) => {
    e.stopPropagation();
    const r = menuBtn.getBoundingClientRect();
    menu.style.left = r.left + "px";
    menu.style.top = (r.bottom + 4) + "px";
    menu.style.display = menu.style.display === "none" ? "block" : "none";
  };
  document.addEventListener("click", () => menu.style.display = "none");
}

function setupUIListeners() {
  window.mp3 = mp3;

  // Page unload handler (flush music queue)
  window.addEventListener("beforeunload", () => {
    const musicModule = moduleManager.get("music-queue");
    if (musicModule?.queue) {
      musicModule.queue.flush();
    }
  });
}

// ============================
// UTILITY FUNCTIONS
// ============================

// lore-ok[3fa41fec]: fixed here, in log() below. The finding was anchored at
// index.js:645 (inside the voice-actions menu, unrelated code) while the
// unbounded append it describes is in log(), so the trim landed here instead
// of at the anchor line.
/** Log lines kept in the panel. Matches mobile.html's MAX_LINES — this page is
 *  the one that stays open for a whole stream, so it needs the cap MORE than
 *  the phone does, not less. Without it #output grew a DOM node per chat
 *  message for the life of the tab. */
const MAX_LOG_LINES = 200;

function log(msg) {
  const div = document.createElement("div");
  div.textContent = msg;
  DOM.output.appendChild(div);
  while (DOM.output.children.length > MAX_LOG_LINES) {
    DOM.output.removeChild(DOM.output.firstChild);
  }
  DOM.output.scrollTop = DOM.output.scrollHeight;
  console.log(msg);
}

function systemLog(msg) {
  console.log(msg);
}

function mp3(name, volume = null) {
  DOM.audio.src = `mp3/${name}.mp3`;
  DOM.audio.volume = volume !== null ? volume : 1.0;
  DOM.audio.play().catch((err) => {
    speak("ACHTUNG");
    console.error("Playback failed:", err);
  });
}

function speak(str) {
  const x = new SpeechSynthesisUtterance(str);
  // `lang`, not `language` — see the note in actions.js voice(). Assigning the
  // wrong name left lang "" and handed the utterance to whatever the engine
  // default was.
  x.lang = "en-US";
  x.rate = 1;
  x.pitch = 1;
  // May be null before the voice list loads; the engine then resolves from lang.
  const voice = pickVoice("en-US");
  if (voice) x.voice = voice;
  speechSynthesis.speak(x);
}

// ============================
// START APPLICATION
// ============================

// Initialize when DOM is ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initialize);
} else {
  initialize();
}
