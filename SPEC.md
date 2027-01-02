# Teammater Specification

## Project Overview

Teammater is a Twitch streaming bot with a modular architecture that integrates:
- Twitch IRC chat (WebSocket)
- Twitch EventSub (channel point redemptions)
- Twitch Helix API (stream management, moderation)
- Minecraft server integration via WebSocket (Minaret)
- Yandex Music queue system (cross-tab communication via UserScript)
- Local LLM integration (Ollama) for AI-powered chat features
- OBS Studio WebSocket for stream monitoring
- Android STT (Speech-to-Text) via Echowire WebSocket

The bot connects to a Twitch channel (default: the authenticated user's own channel; override it in the Twitch Chat module's config panel via the `twitch_channel` field). There is NO `?channel=` URL parameter — it was removed entirely. The bot provides interactive features through channel point rewards, chat commands, and automated moderation.

## Architecture

### Pages

The application serves multiple HTML pages from the Rust server at `https://localhost:8443`:

| Page | URL | Purpose |
|------|-----|---------|
| `index.html` | `/` | Main control panel — streamer's desktop browser |
| `mobile.html` | `/mobile` | Mobile remote control — any device on local network |
| `obs.html` | `/obs.html` | OBS Browser Source overlay (heart rate, now-playing, host CPU, room climate widgets) |
| `neco.html` | `/neco.html` | BRB countdown timer overlay |

The main page shows a QR code in the right panel pointing to `https://<LAN-IP>:8443/mobile` so any device on the same network can connect instantly.

### OBS Integration Architecture

OBS Studio is connected **server-side only**. The Rust server maintains the OBS WebSocket connection (`ws://localhost:4455`) and re-broadcasts all state/events to connected browsers and mobile devices via the `/obs` WebSocket bus.

```
OBS Studio ←→ Rust Server ←→ /obs bus ←→ index.html (browser)
                                        ←→ mobile.html (mobile devices, N connections)
```

The browser OBS module (`modules/obs/module.js`) becomes a thin client: it subscribes to the server's `/obs` bus instead of connecting to OBS directly. Commands (scene switch, record start/stop/pause) travel the same path in reverse: client → `/obs` bus → server → OBS.

### Modular Architecture

The application uses a clean modular architecture with **8 independent modules**:

**Core System Files:**
- `index.html` - Main UI with modules container, global controls, QR code panel
- `index.js` - Application entry point, authentication, module orchestration
- `config.js` - Centralized configuration: presets, rewards, chat actions, API settings
- `actions.js` - Reusable action closures for rewards and chat commands
- `utils.js` - Shared utilities: HTTP requests, PersistentDeck, IRC parsing, language detection

**Core Module System (`core/`):**
- `module-manager.js` - Module lifecycle management (register, initialize, connect, disconnect)
- `ui-builder.js` - Auto-generates UI from config schemas (forms, inputs, panels)
- `action-registry.js` - Centralized action management (chat actions, reward actions)
- `modules/base-module.js` - Base class for all modules with common lifecycle and
  UI logic. NOTE: it lives in `modules/`, not `core/`.
  (`core/context-builder.js` was listed here for a long time and does not exist:
  context building was merged into ModuleManager — see its "Context builder
  state (merged from ContextBuilder)" comment.)

**Modules (`modules/`):**

1. **Echowire Module** (`modules/echowire/module.js`)
   - WebSocket connector for Android STT (Speech-to-Text) service
   - Receives real-time speech recognition from mobile device
   - Voice command integration: "работай"/"роботай" prefix triggers chat injection
   - Messages injected as trusted superuser into Twitch chat system
   - Protocol: Incremental transcription with diff-based partials
   - Reference: `wsformat.md`
   - Auto-reconnection with configurable delay

2. **LLM Module** (`modules/llm/module.js`)
   - Ollama LLM integration for chat monitoring and responses
   - Dynamic model selection with auto-fetch from Ollama API
   - Configurable: base URL, model, system prompt, temperature, max tokens
   - Four-stage decision process: nothing, remember, respond, silence_user
   - "Remember" action: stores internal notes in chat history silently (not sent to Twitch)
   - Enable Echowire checkbox: controls voice command integration
   - Chat monitoring with configurable batch processing

3. **Music Queue Module** (`modules/music-queue/module.js`)
   - Cross-tab Yandex Music control via UserScript
   - Queue management with PersistentDeck (localStorage)
   - Vote skip system with configurable threshold
   - Smart queueing: plays immediately if queue empty, otherwise queues
   - Native Yandex Music "next" button integration when queue empty
   - Control modal with queue display and management buttons
   - Syncs current song name from music player
   - Commands: song, pause, resume, next, prev, query_status
   - Broadcasts `now_playing` to `/obs` bus (title, artist, version, cover, queue_size, **paused**)
   - Handles remote control commands from bus: `music_pause`, `music_resume`, `music_skip`, `music_prev`
   - `pauseMusic()` / `resumeMusic()` / `prevSong()` public methods
   - `_musicPaused` flag tracked and broadcast; reset on track change

4. **Minecraft Module** (`modules/minecraft/module.js`)
   - WebSocket integration with Minecraft server (Minaret plugin)
   - Send chat messages and execute game commands
   - Auto-reconnection with configurable delay
   - Context contribution: sendMessageMinaret, sendCommandMinaret

5. **OBS Module** (`modules/obs/module.js`)
   - **Thin client** — connects to server `/obs` bus, not OBS directly
   - Sends `obs_config` (url + password) to server on WS open — server owns the OBS connection
   - Config fields: `obs_url` (default `ws://localhost:4455`), `obs_password`
   - Receives `obs_state`, `obs_scene`, `obs_streaming`, `obs_recording` from bus
   - Streaming status with dropped frames monitoring and alerts (10s cooldown)
   - Recording status with pause indicator
   - `forwardLog(text)` — sends log lines to bus for mobile relay
   - `pushViewerCount(count)` — sends viewer count to bus
   - Control API: switch scene, start/stop/pause/resume record

6. **Twitch Chat Module** (`modules/twitch-chat/module.js`)
   - IRC WebSocket connection to Twitch chat
   - Message parsing with tags (user-id, message-id)
   - Chat history buffer for LLM monitoring
   - Message handler system for plugins (priority-based)
   - Message types: chat only. whisper/action/announcement are NOT implemented
   - Configurable: IRC URL, reconnect delay, nickname, username
   - Includes Twitch Client ID configuration
   - Internal methods: _addToChatHistory, _notifyMessageHandlers
   - **Friend presence detection**: fetches following list on connect (paginated via `/helix/channels/followed`), enables `twitch.tv/membership` IRC capability, detects friend JOIN/PART events, broadcasts to `/obs` bus
   - Requires `user:read:follows` OAuth scope

7. **Twitch EventSub Module** (`modules/twitch-eventsub/module.js`)
   - WebSocket connection for channel point redemptions
   - Reward management with TEST buttons
   - Redemption status updates (FULFILLED/CANCELED)
   - Rewards list display in config panel
   - Session management with keep-alive pings
   - Auto-reconnection on session timeout

8. **Twitch Stream Module** (`modules/twitch-stream/module.js`)
   - Stream metadata management (title, game, tags)
   - Preset system for quick stream setup
   - Auto-enables/disables rewards based on preset
   - Pinned message management
   - Preset info display in config panel
   - Preset application with reward config sync

9. **YouTube Chat Module** (`modules/youtube-chat/module.js`)
   - Receives the channel's YouTube live chat, read only, as server-sent events from a reader outside the page (its URL has no default); connected = the reader answers, not that a broadcast is on
   - Mixed with Twitch in the log, on the phone and in Minecraft; every line carries its source: `[TW]`/`[YT]`, and `source` in the bus message `chat_message`
   - YouTube lines run no chat action, give no Twitch menu on the phone and stay out of the LLM's chat history; a line a chat rule matches is not sent to Minecraft
   - Its panel stands right above Twitch Chat

**Stream health** (`core/stream-health.js`): the OBS, Twitch Chat and YouTube Chat panels carry the same 📡 badge, colour only, and so does the phone for the two chats. The words (health, live, viewers, duration) are its tooltip.
   - YouTube: its Live Streaming API (`good`/`ok`/`bad` and the issues it names). Needs the owner's sign-in once, `youtube.readonly`: open the reader's `/connect` on this computer
   - Twitch: its API has no health, so the badge joins live/viewers (Helix, every 30 s) with the leg relay → Twitch (kbps Twitch confirmed, dropped frames, time since connect). OBS's own numbers stand in only when OBS streams past the relay and Twitch shows the broadcast
   - Both from a reader outside the page (SSE; its URL is a field of the YouTube Chat config, empty by default: then the badges stay gray, "not configured", and nothing is asked). Unknown = "no data", never green
   - Trouble in two of six readings, or new dropped frames → log line and the 👻 Boo sound; the phone gets `stream_health {platform, level, words}`

## Core Functionality

### Twitch Integration
- [x] OAuth2 authentication with Twitch
- [x] IRC WebSocket connection for chat
- [x] EventSub WebSocket for channel point redemptions
- [x] Twitch Helix API for stream management and moderation
- [x] OAuth scopes required:
  - `chat:read`, `chat:edit` - Chat messaging
  - `channel:manage:broadcast` - Stream metadata updates
  - `moderator:manage:chat_settings` - Chat moderation
  - `user:manage:whispers` - Private messages
  - `channel:manage:redemptions`, `channel:read:redemptions` - Channel points
  - `moderator:manage:banned_users`, `moderator:manage:chat_messages` - Moderation actions
  - `user:read:follows` - Fetch following list for friend presence detection
  - `moderator:manage:shoutouts` - Auto-shoutout on raid and the mobile Shout out button

### Chat Features
- [x] Chat command processing via action registry pattern
- [x] Multiple message types:
  - Regular chat messages
  - ~~Private whispers (via API)~~ — NOT IMPLEMENTED, no /helix/whispers call
  - Public mentions (@username)
  - Action messages (/me format, grayed/italicized)
  - Colored announcements (official Twitch announcements)
- [x] User ID caching system for efficient API calls
- [x] Chat history buffer for LLM monitoring
- [x] IRC tags parsing for user-id and message-id extraction
- [x] Chat marker position tracking for LLM processing

### Channel Point Rewards System
- [x] Custom Reward Creation: Automated setup of default interactive rewards
- [x] Default Rewards:
  - Hate Streamer (300 points): Minecraft lightning (with love protection)
  - Love Streamer (200 points): Protection from hate for 60 seconds
  - Song Request (150 points): Yandex Music URL + queue
  - Voice Message (50 points): TTS with automatic language detection
  - Ask Neuro (100 points): LLM response in chat
  - Vote Skip (30 points): Vote to skip current song
  - What's Playing (30 points): Display current track info
- [x] Reward Management UI with TEST buttons
- [x] Automatic redemption handling and status updates
- [x] Rate limiting per-user and global cooldowns
- [x] Preset-Based Reward Control:
  - Automatically enable/disable rewards based on stream preset
  - Uses `rewards_active` array in preset configuration
  - Updates reward `is_enabled` flag via Twitch API

### Message Moderation System
- [x] Configurable ban rules via CHAT_ACTIONS constant
- [x] Rule-based pattern matching with AND/OR logic:
  - Outer array: rules combined by OR (any rule triggers action)
  - Inner array: first element is action, rest are regexes combined by AND (all must match)
- [x] Three moderation actions:
  - `mute(seconds)`: Timeout user for specified duration
  - `ban()`: Permanently ban user and delete all messages
  - `delete_()`: Delete only the matched message
- [x] Skip moderation for bot's own messages and broadcaster
- [x] Stops message processing after moderation action

### Stream Management
- [x] Stream preset system with title, game, tags
- [ ] Automatic preset application on connection — NOT IMPLEMENTED. `applyPreset()`
      has exactly one caller, the dropdown's `change` listener. On connect the
      stored preset only pre-selects the dropdown and sets `currentPreset`;
      nothing is pushed to Twitch. Deliberate: auto-applying would re-PATCH
      title/category/tags on every reconnect and overwrite manual edits made
      mid-stream. Switch presets in the dropdown to apply one.
- [x] Preset info display (title, game, tags, pinned message)
- [ ] Pinned message management — NOT WIRED UP. `pinMessageById()` exists in
      `modules/twitch-stream/module.js` and has zero callers; `applyPreset()`
      only renders `preset.pinned_message` into the UI. Nothing sends the
      message or captures its id, so nothing is ever pinned.
  - [x] Preset-specific pinned messages (defined in DEFAULT_PRESETS)
  - [ ] Default fallback pinned message
  - [ ] IRC tags integration for message ID capture
  - [ ] Automatic pinning on stream start

### External Integrations

**Echowire (Android STT):**
- [x] WebSocket connection to wss://localhost:8443/echowire
- [x] Real-time speech recognition from mobile device
- [x] Voice command prefix detection: "работай"/"роботай"
- [x] Automatic injection into Twitch chat as trusted superuser
- [x] Incremental transcription with diff-based partials
- [x] Final result with confidence scores and language detection
- [x] Auto-reconnection with configurable delay
- [x] Protocol v1: hello, partial_result, final_result, recognition_error

**Minecraft (Minaret WebSocket):**
- [x] WebSocket connection to localhost:8765
- [x] Send chat messages to Minecraft
- [x] Execute game commands (lightning, heal, etc.)
- [x] Auto-reconnection with configurable delay
- [x] Dynamic command generation based on localStorage username

**Yandex Music (UserScript):**
- [x] Cross-tab communication between Teammater and Yandex Music
- [x] Queue management with localStorage persistence
- [x] Automatic track playback from URLs
- [x] Track end detection and queue advancement
- [x] Vote skip system with native "next" button integration
- [x] Skip from queue when songs queued, or native skip when queue empty
- [x] Current song name synchronization
- [x] Master/client architecture for cross-tab communication
- [x] Commands: song, pause, resume, next, **prev**, query_status
- [x] Smart queueing: play immediately if empty, queue otherwise
- [x] Artist extracted from VibePage `SeparatedArtists_root_variant_breakWord[title]` (v4 redesign)

**LLM (Ollama):**
- [x] HTTP connection to localhost:11434
- [x] Chat monitoring and response system
- [x] Dynamic model selection
- [x] Four-action decision process: nothing, remember, respond, silence_user
- [x] "Remember" action for internal memory (stored in chat history, not sent to Twitch)
- [x] Configurable system prompt, temperature, max tokens
- [x] Integration with channel point rewards (Ask Neuro)
- [x] Echowire voice command integration
- [x] Two-stage LLM workflow: decision → action execution

**OBS Studio (obs-websocket):**
- [x] WebSocket connection to ws://localhost:4455 — **owned by Rust server, not browser**
- [x] OBS WebSocket 5.x protocol support
- [x] Authentication with SHA-256 hash — URL + password pushed from browser on `/obs` connect
- [x] Streaming status monitoring (active, duration, dropped frames, bitrate)
- [x] Recording status with pause detection and cumulative time tracking
- [x] Dropped frames tracking and alerts
- [x] Scene list maintenance and current scene tracking
- [x] Auto-reconnection with configurable delay; reconnects when config changes
      — the browser module watches its own `obs_url`/`obs_password` inputs and
      re-pushes `obs_config` on edit (`_watchConnectionConfig`), and the server
      only acts on a value that actually differs (`send_if_modified`, bus.rs).
      This line described intent rather than behaviour until 2026-09-01: the
      config was sent from `ws.onopen` alone, so a mid-stream edit was ignored
      until a full page reload
- [x] Poll-based status updates (2s default)
- [x] Control API: switch scene, start/stop/pause/resume record
- [x] State broadcast to all `/obs` bus clients on change
- [x] Browser OBS module refactored to thin client (subscribes to `/obs` bus, sends `obs_config`)

### Moderator Rights Enforcement
NOT IMPLEMENTED — none of this exists in the modular codebase. There is no call
to `/helix/moderation/moderators` anywhere, and EventSub and Minecraft connect
unconditionally. Do not rely on any of it as a safety gate.
- [ ] Automatic detection when connected to non-default channel
- [ ] Checks moderator status via Twitch API `/helix/moderation/moderators`
- [ ] EventSub connection disabled if no moderator rights
- [ ] Minecraft connector disabled if no moderator rights
- [ ] Warning messages logged when connecting without permissions
- [ ] Always allows EventSub and Minecraft for authenticated user's own channel

### Audio & TTS
- [x] Audio playback for sound effects (MP3 files)
- [x] Volume control parameter in mp3() function
- [x] Speech synthesis API integration
- [x] Configurable voice selection (Russian/English)
- [x] Language detection for automatic voice selection (Cyrillic vs Latin)
- [x] Volume control ("loud" checkbox)
- [x] Voice types: default, custom voice names

## Key Design Patterns

### BaseModule Pattern
All modules extend `BaseModule`:
```javascript
export class MyModule extends BaseModule {
  getDisplayName() { return '🎯 Module Name'; }
  getConfig() { return { /* config schema */ }; }
  async doConnect() { /* connection logic */ }
  async doDisconnect() { /* cleanup */ }
  getContextContribution() { return { /* context for actions */ }; }
}
```

### Config Schema Auto-Generation
Modules define config schemas, UI auto-generates:
```javascript
getConfig() {
  return {
    section_name: {
      field_name: {
        type: 'text'|'number'|'checkbox'|'select'|'range'|'textarea',
        label: 'Field Label',
        default: 'default_value',
        stored_as: 'localStorage_key', // optional
        placeholder: 'an example',     // optional, text and password
        setup: true,                   // optional: the user's own, no default; see below
        options: [...], // for select
        min/max/step: ... // for range/number
      }
    }
  };
}
```

A module with an empty `setup` field is *unconfigured*: gray dot, no connection tried at startup, no error.
Ticking its checkbox then opens the config panel. Such fields: GLaDOS link's Hub URL, YouTube Chat's reader URL.
The server's Zigbee climate works the same way: no `TEAMMATER_Z2M_URL` in the environment (`make serve` reads `.env`), no task.

### Action Closure System
Actions use closure pattern with configuration parameters:
```javascript
export function actionName(configParam) {
  return (context, user, message) => {
    const { log, send_twitch, ws, llm, minecraft, obs } = context;
    // Implementation using config and context
  };
}
```

### Module Lifecycle
1. `register()` - Add module to manager
2. `initialize()` - Render UI (header, checkbox, config panel)
3. `connect()` - Establish connections, start services
4. `disconnect()` - Cleanup, close connections
5. `buildActionContext()` - Provide context for actions

### Persistence System
- Module enable/disable: `${moduleId}_enabled` in localStorage
- Config fields: Custom `stored_as` or `${moduleId}_${fieldName}`
- `getConfigValue(key, default)` - Schema-aware localStorage read
- `setConfigValue(key, value)` - Schema-aware localStorage write
- All config fields auto-persist on change
- Stored elements system: `[stored_as]` attribute in HTML

### Cross-Module Communication
Modules access each other via `this.moduleManager`:
```javascript
const chatModule = this.moduleManager.get('twitch-chat');
if (chatModule?.isConnected()) {
  chatModule.sendMessage('Hello');
}
```

### Context Building
- `ContextBuilder` creates unified context for actions
- Merges global state, helpers, and module contributions
- Actions always receive full context regardless of module state
- Modules handle disconnected state gracefully in their functions

## Data Flows

### Application Startup
1. `initialize()` - Cache DOM, create managers
2. `registerModules()` - Register all 8 modules
3. `moduleManager.initializeAll()` - Render all module UIs
4. `setupAuthentication()` - Check/request Twitch OAuth token
5. `connectModules()` - Connect enabled modules based on permissions
6. `setupActions()` - Configure chat actions via ActionRegistry
7. `initializeRewards()` - Create/fetch channel point rewards

### Chat Message Processing
1. IRC WebSocket receives PRIVMSG
2. TwitchChatModule parses tags and message
3. Message added to chat history buffer
4. ActionRegistry checks CHAT_ACTIONS rules (AND/OR logic)
5. If match: execute action closure with context, stop processing
6. If no match: forward to Minecraft (if connected) and play sound effect
7. LLM module monitors chat history and processes batch when threshold reached

### Channel Point Redemption
1. EventSub WebSocket receives redemption notification
2. TwitchEventSubModule looks up reward in customRewards map
3. Extract action closure from reward config
4. Build context with contextBuilder
5. Execute action: `await actionClosure(context, userName, userInput)`
6. Update redemption status: FULFILLED or CANCELED via API

### Preset Application
1. User selects preset from TwitchStreamModule dropdown
2. `applyPreset()` updates stream metadata (title, game, tags) via API
3. `_applyRewardConfig()` enables/disables rewards based on `rewards_active` array
4. Each reward updated via Twitch API PATCH request
5. TwitchEventSubModule refreshes rewards list display
6. Preset info display updated in UI

### Music Queue Flow
1. User adds song via reward or command
2. Module calls `musicQueue.smartAdd(url)`
3. Smart add logic: play immediately if queue empty, otherwise enqueue
4. Module sends command to Yandex Music tab via `sendCommandToOtherTabs('song', url)`
5. UserScript in Yandex Music tab receives command
6. Music player starts playing or queues the song
7. Player broadcasts `music_start` event with track info
8. Music Queue module receives event, updates current song name
9. On track end: `music_done` event triggers next song from queue

### LLM Chat Monitoring
1. Chat messages accumulate in buffer (last 50 messages)
2. Chat marker position tracks last processed message
3. When new messages arrive and LLM monitoring enabled:
4. LLM processing flag set (prevent concurrent processing)
5. Stage 1: "Should respond?" prompt sent to LLM with chat history
6. LLM returns decision: nothing, remember, respond, or silence_user
7. Stage 2 (if not "nothing"): Execute action based on decision
   - "remember": Add internal note to chat history (not sent to Twitch)
   - "respond": Generate response and send to Twitch chat
   - "silence_user": Request moderator action
8. Chat marker updated to current position
9. LLM processing flag cleared

### Echowire Voice Command Flow
1. Android device sends speech recognition via WebSocket
2. Echowire module receives incremental partials (diff-based)
3. Accumulates text until final_result message
4. Checks for trigger prefix: "работай" or "роботай"
5. If triggered: extract command text after prefix
6. Forward to Twitch Chat module as trusted superuser
7. Inject into chat history with special user-id: "echowire-superuser"
8. Notify message handlers (triggers actions, LLM monitoring)
9. LLM processes as normal chat message with elevated trust

### OBS Monitoring Flow
1. OBS module connects via WebSocket, authenticates with SHA-256
2. Receives Hello message, sends Identify with auth
3. On Identified: requests initial status (GetStreamStatus, GetRecordStatus)
4. Starts polling timer (default 2s interval)
5. Each poll: requests current status
6. On RequestResponse: updates internal state (streaming, recording, frames)
7. Checks for new dropped frames since last poll
8. If new drops detected and cooldown passed: triggers alert (sound + log)
9. Updates custom UI indicators (streaming icon, recording icon)
10. On events (StreamStateChanged, RecordStateChanged): updates state immediately

## UserScript Integration

**Teammater UserScript** (`teammater.js`):
- Matches: `https://music.yandex.ru/**` and `https://localhost:8443/**`
- Master tab detection: `window.i_am_a_master = true`
- Functions exposed:
  - `sendCommandToOtherTabs(command, data)` - Send commands to music tab
  - `registerReplyListener(eventName, callback)` - Listen for events
- Events:
  - `music_start` - Track info when song starts (contains track name)
  - `music_done` - URL of finished track
  - `status_reply` - Current player status
  - `song` - Play specific URL
  - `pause`, `resume`, `next` - Playback controls
  - `query_status` - Request current status
- Auto-play detection: automatically plays tracks when URL loaded directly
- Hook system: intercepts HTMLMediaElement.play() for event tracking

## Additional Files

### BRB Screen (`neco.html`)
Countdown timer overlay for streaming (OBS Browser Source compatible):
- **Background**: Selectable Neko Arc images via query param `?n=1` (eat) or `?n=2` (WC)
- **Timer**: Configurable via `?t=<seconds>` (default: 600s / 10 minutes)
- **Sound**: Random Neko Arc voice line on timer completion (3 OGG files)
- **Audio unlock**: Requires user interaction (click/key/touch) before sound plays
- **Assets**: `nekoarc/` directory contains images and sounds
- **Size**: ~1.5KB (minified), loads external assets
- **Usage**: `neco.html?n=2&t=300` → WC background, 5 minute timer

### WebSocket Format Documentation (`wsformat.md`)
Protocol specification for Echowire STT service communication:
- Message types: hello, partial_result, final_result, recognition_error
- Incremental partials: only new words sent (diff-based)
- Confidence scores and alternatives in final results
- Language detection (en-US, ru-RU)
- Timing metadata: session start/duration, speech start/duration
- Error code filtering: NO_MATCH (code 7) suppressed

## Mobile Page (`mobile.html`)

### Overview

A remote control page served at `/mobile`, accessible to any device on the local network. Multiple devices can connect simultaneously. Layout assumes **landscape orientation**.

### Layout

```
┌─────────────────────────────────────────────────────────────┐
│  LEFT PANEL (scrollable log feed)  │  RIGHT PANEL (controls)│
│                                    │                         │
│  [12:34:01] [LLM] connected        │  🎬 Gaming Scene    ▼  │
│  [12:34:02] [OBS] streaming        │                         │
│  [12:34:05] chat: user123 hello    │  🩵 72  │ ♪ Song · Ver │
│  ...                               │         │   Artist      │
│                                    │  ⏮  ⏸/▶  ⏭             │
│                                    │                         │
│                                    │  ── STREAMING ──────── │
│                                    │  🔴 LIVE  1:23:45       │
│                                    │  42 viewers             │
│                                    │  ↓3f  6000 kbps         │
│                                    │                         │
│                                    │  [■STOP] 0:45:12 [⏸PAUSE]│
└────────────────────────────────────┴─────────────────────────┘
```

### Log Panel (left)

- Receives `log` messages from `/obs` bus in real time
- Displays last 200 lines, auto-scrolls to bottom
- Monospace font, small text, full width
- Server sends the last 5 log lines immediately on WebSocket connect (ring buffer backlog)

### Controls Panel (right)

#### Scene Section
- Shows current active scene name, large and prominent
- Clicking the scene name opens the **Scene Picker modal**

**Scene Picker Modal:**
- Full-screen overlay, dark background
- Scene list pre-loaded from server (no round-trip on open — server maintains live list)
- Each scene is a large tap target (min 48px height)
- Current scene highlighted
- Sends `cmd_switch_scene` command on tap, closes modal immediately (optimistic)
- Dismiss by tapping outside or pressing back

#### Streaming Section (visible only when streaming)
- Live duration counter (`HH:MM:SS`), updates every second in the client
- Viewer count (updated when main page pushes new value)
- Signal quality: dropped frames count + current bitrate in kbps
  - Color coding: green ≤ 0.5% dropped, yellow ≤ 2%, red > 2%

#### Heart Rate + Song Row
- **Heart rate widget** (hidden until first `heartrate` bus message):
  - Animated 🩵 pulse at actual BPM rate
  - Color zones: ≤100 green, 101–125 yellow, ≥126 red (number + glow)
- **Song section** (ALWAYS visible; shows `—` until the first `now_playing`):
  Kept visible because the transport buttons below it are always visible (see
  "Three buttons always visible"), and a control row floating above nothing
  reads as broken. This line said "hidden until first now_playing" until
  2026-09-01, contradicting both the code and the sentence four lines down.
  - Track title (+ version if present, joined with `·`)
  - Artist name below title
  - Both truncated with ellipsis

#### Music Controls
Three buttons always visible: **⏮ Prev** / **⏸▶ Play-Pause** / **⏭ Skip**
- Sends `music_prev`, `music_pause`/`music_resume`, `music_skip` to bus
- Play/Pause state synced from `now_playing.paused`; toggles optimistically on tap
- Handled by Music Queue module on the main page

#### Friends Watching Section (visible when ≥1 friend present)
- Purple-themed widget, hidden by default
- Two sources of detection:
  - **Watching** (IRC `JOIN` via `twitch.tv/membership`): nick shown **bold** — friend has stream open
  - **Chatting** (PRIVMSG): nick shown normal weight — friend sent a message, no JOIN detected
- When a friend first appears (either source): their nick flashes with bright purple glow for 10 seconds
- Friends stay in list until IRC `PART` (watchers) or session end (chatters)
- **Note**: users in channel before streamer connects may appear via IRC `NAMES` list (small channels, ≤1000 users)

#### Recording Section (always visible)
Single row: **[●REC / ■STOP]** + **timer** + **[⏸PAUSE / ▶RESUME]**
- Start/Stop toggle button (left): red when idle, gray when recording
- **Cumulative recording time** in center — total time across all segments, extrapolated 1s between server polls
- **Pause/Resume button** (right): orange when recording, green when paused, grayed when stopped
- All three elements share one `68px` tall row — large enough to tap reliably

### Connection

Mobile page connects to `wss://<host>/obs` via WebSocket. On connect the server sends:
1. Last 5 log lines as individual `log` messages
2. A full `obs_state` snapshot

Page auto-reconnects with 3s delay. Connection status shown as a small dot in corner.

**Screen Wake Lock:** independent of `/obs` connectivity on purpose (see
`mobile.html`, commit `300d485`) — a server restart, network blip, or a
missing bus token used to let the screen sleep with the page still open, so
the lock now tracks only page visibility, not the socket. Acquired
unconditionally on load, on every `touchstart`, on `visibilitychange`
returning to `visible`, and re-checked by a 30s heartbeat in case iOS
silently dropped it. Falls back to a hidden looping muted video for older
iOS. Silent no-op (tracked in a `wakeErr` badge, not thrown) if the API is
unsupported or the browser rejects the request (e.g. iOS Low Power Mode).

---

## `/obs` Bus Message Protocol

All messages are JSON. Two directions: **server→clients** (broadcasts from server or main page) and **client→server** (commands from any client).

### Server → Clients (broadcast, `sender_id = u64::MAX`)

```jsonc
// Full state snapshot — sent on client connect and after any significant change
{"type": "obs_state",
 "connected": true,
 "scene": "Gaming",
 "scenes": ["Starting", "Gaming", "BRB"],
 "streaming": {"active": true, "timecode": "01:01:01.000", "dropped_frames": 2, "total_frames": 440000, "bitrate_kbps": 6000},
 "recording": {"active": true, "paused": false, "timecode": "00:45:12.000"}}

// Scene changed
{"type": "obs_scene", "scene": "BRB", "scenes": ["Starting", "Gaming", "BRB"]}

// Streaming status update (every 2s while streaming, once on stop).
// The payload is NESTED under "streaming" — it is StreamingInfo from
// server/src/obs.rs, and it is null when OBS has reported nothing yet.
// Elapsed time is OBS's "HH:MM:SS.mmm" outputTimecode string, not a number.
{"type": "obs_streaming", "streaming": null}
{"type": "obs_streaming", "streaming": {"active": true, "timecode": "00:02:00.000", "dropped_frames": 0, "total_frames": 14400, "bitrate_kbps": 5980}}

// Recording status update — likewise nested, RecordingInfo, null until known
{"type": "obs_recording", "recording": {"active": true, "paused": false, "timecode": "00:00:45.000"}}

// Log line from main page (server relays, also buffered as ring buffer of 5)
{"type": "log", "text": "[LLM] Connected", "ts": 1234567890123}

// Viewer count from main page
{"type": "viewer_count", "count": 42}

// ── Server-originated sensor broadcasts (overlay hides each until its first message) ──
// Heart rate from BLE monitor. `type` is REQUIRED — mobile.html dispatches on
// msg.type and dropped every typeless reading; obs.js sniffs the heartrate
// field directly, so it accepts either shape. Emit both fields.
{"type": "heartrate", "heartrate": 72}
// Host CPU usage / temperature from sysinfo task (cpu_temp omitted if unavailable)
{"type": "sysinfo", "cpu_usage": 12.5, "cpu_temp": 47.0}
// Room climate from Zigbee2MQTT sensor T1 (server zigbee task; temperature °C + humidity %)
{"type": "climate", "temperature": 23.4, "humidity": 61.8}
```

The server caches the latest `sysinfo`, `now_playing`, `climate` and `friends_present` and replays them
to every newly-connected client (see `send_welcome`), so a reconnecting overlay shows
current values immediately rather than waiting for the next slow sensor report.

### Authentication

`/obs` requires `?token=<secret>`; the server refuses the upgrade with 401
otherwise. The bus is not a read-only feed — it carries `twitch_timeout`,
`twitch_shoutout` and `cmd_*` record/scene commands that the main page executes
with the streamer's Twitch moderator token, and both listeners bind 0.0.0.0.

- Token is generated on first run and persisted to `server/certs/bus_token.txt`
  (gitignored, and blocked from being served by `deny_sensitive_paths`).
- `GET /api/info` returns `bus_token` **only to loopback callers**, so
  index.html, obs.html and the UserScript fetch it directly.
- Remote devices cannot ask. The phone receives it in the QR URL **fragment**
  (`#token=…`, never sent to the server or its logs) and stores it in
  localStorage. Re-scan the QR code if the token is regenerated.

### Client → Server (intercepted by server, NOT relayed to other clients)

```jsonc
// OBS connection config — browser OBS module sends this on WS open
{"type": "obs_config", "url": "ws://localhost:4455", "password": "secret"}

// Switch OBS scene
{"type": "cmd_switch_scene", "scene": "BRB"}

// Recording controls
{"type": "cmd_start_record"}
{"type": "cmd_stop_record"}
{"type": "cmd_pause_record"}
{"type": "cmd_resume_record"}
```

### Client → Server (relayed to all other clients, sender_id normal)

```jsonc
// Main page pushes viewer count (relayed to mobiles)
{"type": "viewer_count", "count": 42}

// Main page forwards its log output (relayed to mobiles, buffered in ring)
{"type": "log", "text": "[OBS] dropped frame", "ts": 1234567890123}

// Music Queue module broadcasts now-playing (relayed to mobiles)
{"type": "now_playing", "title": "Oblivion", "artist": "Grimes, HANA",
 "version": "", "cover": "https://...", "queue_size": 2, "paused": false}
// Music Queue switched off: the overlay hides its music box, the phone shows "—".
// Cached like any now_playing; the next song shows the box again.
{"type": "now_playing", "off": true, "paused": true}

// Mobile → Main page: music remote controls (relayed to main page's music-queue _obsWs)
{"type": "music_pause"}
{"type": "music_resume"}
{"type": "music_skip"}
{"type": "music_prev"}

// Main page → Mobile: a friend appeared for the first time (triggers 10s flash)
// Sent before friends_present so mobile can mark the new entry
{"type": "friend_appeared", "user": "ninja"}

// Main page → Mobile: full current friend presence state
// watching = IRC JOIN detected → bold; chatting = PRIVMSG only → normal
// Sent after every change and on disconnect (both arrays empty)
{"type": "friends_present", "watching": ["ninja"], "chatting": ["pokimane"]}
```

Server distinguishes commands (type prefix `cmd_` or `obs_config`) from relay messages. OBS commands are executed against OBS and not relayed; `obs_config` updates the OBS connection config. All other messages relay to other clients normally.

---

## Environment & Requirements

### Technical Requirements
- Web-based client-side application
- Served via Rust server on localhost:8443 with TLS (self-signed, SAN includes localhost + LAN IP)
- WebSocket connections:
  - Twitch IRC (wss://irc-ws.chat.twitch.tv:443)
  - Twitch EventSub (wss://eventsub.wss.twitch.tv/ws)
  - Minecraft/Minaret (ws://localhost:8765)
  - Echowire (wss://localhost:8443/echowire)
  - OBS Studio (ws://localhost:4455) — **server-side only**
  - `/obs` bus (wss://localhost:8443/obs) — browser and mobile clients
- HTTP connections:
  - Ollama LLM server (http://localhost:11434)
  - Twitch Helix API (https://api.twitch.tv/helix)
- Audio support for MP3 files
- Speech synthesis API integration
- UserScript manager (Tampermonkey/Greasemonkey) for Yandex Music
- Web Crypto API for OBS authentication

### Optional Services
- Minecraft server with Minaret plugin (localhost:8765)
- Ollama LLM server (localhost:11434)
- OBS Studio with obs-websocket plugin v5.x (localhost:4455)
- Android STT service via Echowire (localhost:8443/echowire)

### URL Parameters
- Default: Connects to authenticated user's channel
- ~~`?channel=name`~~ - REMOVED. Set the channel in the Twitch Chat module config
  panel (`twitch_channel`); the parameter is silently ignored if passed.
- ~~`?wipe`~~ - NOT IMPLEMENTED. No code reads this parameter; it is silently
  ignored. To reset, clear the site's localStorage from browser devtools.

### Module UI Structure
Each module's UI is auto-generated:
```
.module (container)
  .module-header
    .module-enable-checkbox (leftmost)
    .status-indicator (dot: green = connected AND no fault, else red; see "Module dots")
    h3 (module title with emoji)
    .control-toggle (if hasControlPanel(), music note icon)
    .config-toggle (gear icon)
  .config-panel (collapsible)
    [auto-generated config fields from schema]
    [custom content from module's initialize()]
  .control-panel (if hasControlPanel(), modal or inline panel)
```

### Module dots
Green means the component works, not that the module started. `BaseModule.setFault(key, reason|null)` keeps the dot red while
a part behind the link is broken; `isConnected()` is unaffected (actions decide by it). The reason goes to the log once per
change, never to the panel. What is checked beyond the open link:
- OBS Studio: the server has OBS (`obs_state.connected`) and its 2 s reports keep coming (15 s of silence = fault)
- Echowire: the phone's `hello` has come, older than protocol v3 (v3 renamed the results)
- LLM: Ollama has models, the chosen one among them; the last answer did not fail. Ollama may come up after the page
- Music Queue: the UserScript is in the page and a player tab answers (asked every minute)
- Twitch Chat: Twitch let us into the channel (ROOMSTATE); a quiet minute is probed with PING
- Twitch EventSub: every subscription accepted, the rewards loaded; no keepalive for two periods = reconnect
- Twitch Stream: the outcome of every Twitch API call (`onTwitchApi`): unreachable, 5xx or 401 = fault
- YouTube Chat: the reader's `/status`: no error, YouTube answered within 2 minutes (asked every 30 s)
- GLaDOS link: the handshake, and the last clip could be played
- Minaret: the socket alone; the game opens it with the world and closes it with the world

### State Management

**Global State:**
- `moduleManager` - Module registry and lifecycle
- `actionRegistry` - Chat/reward actions
- `contextBuilder` - Action execution context
- `currentUserId` - Authenticated user's Twitch ID
- `CHANNEL` - Target channel name
- `customRewards` - Reward map with actions and keys
- `throttle` - Per-user cooldown tracking for hate command
- `love_timer` - Love protection timer
- `llmProcessing` - LLM processing lock flag

**Persistent State (localStorage):**
- `twitch_token` - OAuth access token
- `twitch_client_id` - Twitch Client ID
- `${moduleId}_enabled` - Module enable state
- All config fields with `stored_as`
- `toplay` - Music queue (PersistentDeck)
- `nick_name` - Display name for rewards
- `twitch_username` - Twitch username
- `minecraft_username` - Minecraft username

## Configuration

### Stream Presets
Defined in `config.js` `DEFAULT_PRESETS`:
```javascript
{
  preset_name: {
    title: "Stream Title",
    game_id: "Twitch Category ID",
    tags: ["Tag1", "Tag2"],
    pinned_message: "Welcome message",
    rewards_active: ["reward_key1", "reward_key2"], // Rewards to enable
  }
}
```

Available presets:
- `loitering` - Pre-stream idle (509658 = Just Chatting)
- `coding` - Programming streams (1469308723 = Science & Technology)
- `gaming` - Minecraft gaming (27471 = Minecraft)
- `social` - Social streams with viewers
- `dooming` - DOOM gameplay (584 = DOOM)
- `talking` - Podcast mode (417752 = Talk Shows & Podcasts)

### Chat Actions
Defined in `config.js` `CHAT_ACTIONS`:
```javascript
[
  [action(), /pattern1/, /pattern2/], // All patterns must match (AND)
  [action(), /pattern/], // Single pattern
  // Rules are OR-combined (any matching rule triggers)
]
```

Example:
```javascript
[
  [ban(), /viewers/i, /nezhna.+\.com/i], // Ban spam with "viewers" + domain
  [mute(30), /zhopa/i, /spam/i],        // 30s timeout for profanity
  [voice(), /^!voice\s+(.+)/i],         // TTS command
]
```

### Channel Point Rewards
Defined in `config.js` `getDefaultRewards()` (dynamic based on nickname):
```javascript
{
  reward_key: {
    title: "Reward Title",
    cost: 100,
    prompt: "What this reward does",
    background_color: "#FF6B6B",
    is_enabled: true,
    is_user_input_required: false,
    is_global_cooldown_enabled: true,
    global_cooldown_seconds: 60,
    action: actionClosure(), // From actions.js
  }
}
```

Available rewards:
- `hate` - Lightning strike (300 pts, 30s cooldown)
- `love` - Protection from hate (200 pts)
- `music` - Song request (150 pts, requires URL)
- `vote_skip` - Vote skip song (30 pts)
- `playing` - Show current song (30 pts)
- `voice` - TTS message (50 pts, 60s cooldown, requires text)
- `neuro` - Ask LLM (100 pts, 45s cooldown, requires text)

## Feature Checklist

### Core Features
- [x] Modular architecture with 8 independent modules
- [x] OAuth2 authentication and token management
- [x] Twitch IRC chat integration
- [x] Channel point rewards system with auto-creation
- [x] Stream preset management with auto-apply
- [x] Reward enable/disable based on preset
- [x] Message moderation with configurable rules (AND/OR logic)
- [ ] Multiple message types — chat AND action (/me) work; whisper and
      announcement were never carried into the modular version. /me is sent by
      `love()` (via `sendAction()`) and by `vote_skip()` / `playing()`; the
      earlier "action was never carried over" claim here contradicted this
      file's own live-feature list a few hundred lines up.
- [x] Minecraft server integration
- [x] Yandex Music queue with cross-tab control
- [x] LLM chat monitoring and responses
- [x] OBS Studio integration with stream monitoring
- [x] Android STT via Echowire WebSocket
- [x] Audio playback and TTS with language detection
- [x] Moderator rights enforcement
- [x] UI auto-generation from config schemas
- [x] Persistent configuration via localStorage
- [x] Cross-module communication
- [x] Test buttons for rewards and actions
- [x] Volume control for audio playback

### UI Features
- [x] Module enable/disable checkboxes
- [x] Collapsible config panels (gear icon)
- [x] Control modals for complex UIs (music queue)
- [x] Status indicators (colored dots: green/red/gray)
- [x] Custom indicators for OBS (streaming/recording status)
- [x] Preset info display
- [x] Rewards list with TEST buttons
- [x] Dynamic content updates (song names, queue, OBS stats)
- [x] No scrollbars in config panels (use main scroll)
- [x] Compact module headers
- [x] Left-aligned checkboxes
- [x] Stored elements system with defaults

### Integration Features
- [x] UserScript for Yandex Music control
- [x] Master tab detection for cross-tab communication
- [x] Music queue persistence with localStorage
- [x] Current song synchronization from player
- [x] Smart queueing: play immediately or enqueue
- [x] Vote skip system
- [x] LLM dynamic model selection
- [x] LLM two-stage workflow (decision + action)
- [x] LLM internal memory system ("remember" action)
- [x] Minecraft auto-reconnection
- [x] IRC tags parsing for message IDs
- [x] User ID caching
- [x] Echowire voice command injection
- [x] OBS frame drop monitoring and alerts
- [x] OBS WebSocket 5.x authentication

### Developer Features
- [x] Easy module creation (extend BaseModule)
- [x] Schema-based config generation
- [x] Action closure pattern with configuration
- [x] Context builder for actions
- [x] Module manager for lifecycle
- [x] Cross-module access via manager
- [x] Comprehensive logging (log vs systemLog)
- [x] Error handling and fallbacks
- [x] Test mode for rewards
- [x] Graceful handling of disconnected modules
- [x] Auto-reconnection patterns
- [x] WebSocket event-driven architecture

## Recent Changes (from git log)

Recent commits show focus on:
1. **Auth error handling improvements** - Better OAuth error handling
2. **Volume control** - Added volume parameter to mp3() function
3. **Module logging** - systemLog for module-level messages
4. **OBS frame drop alerts** - Monitoring stream health
5. **Hate/love logic fixes** - Protection timer logic corrected
6. **Minaret context fixes** - sendCommandMinaret context bug resolved
7. **Documentation** - Comprehensive CLAUDE.md and SPEC.md creation
8. **Architecture refactor** - Complete modular architecture implementation

## Development Notes

### Adding New Modules
1. Create `modules/<name>/module.js` extending `BaseModule`
2. Implement required methods: `getDisplayName()`, `getConfig()`, `doConnect()`, `doDisconnect()`
3. Optionally implement: `getContextContribution()`, `hasControlPanel()`, custom UI in `initialize()`
4. Register in `index.js` `registerModules()` function
5. Add to module count in documentation

### Action Development
1. Define action in `actions.js` using closure pattern
2. Accept configuration parameters in outer function
3. Return closure with signature: `(context, user, message) => result`
4. Use context for dependencies (ws, llm, obs, etc.)
5. Handle disconnected state gracefully
6. Return false on failure, true/void on success

### Configuration Management
- Use `stored_as` for custom localStorage keys
- Provide `default` values in config schema
- Use `getConfigValue(key, default)` for reads
- Use `setConfigValue(key, value)` for writes
- Auto-persistence on UI change events

### Cross-Module Dependencies
- Always check module connection state: `module?.isConnected()`
- Use optional chaining: `moduleManager.get('module-id')?.method()`
- Provide fallback behavior when modules unavailable
- Context includes all enabled modules regardless of connection state
- Functions should handle disconnected state internally
