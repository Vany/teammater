/**
 * Base Module Class
 *
 * All Teammater modules extend this base class.
 * Provides common functionality for:
 * - UI rendering (status indicator, config panel, control modal)
 * - Connection lifecycle
 * - Config persistence via localStorage
 * - Event handling
 *
 * Subclasses must implement:
 * - getConfig() - Return module config schema
 * - async doConnect() - Establish connection
 * - async doDisconnect() - Close connection
 * - getContextContribution() - Return object to merge into action context
 */

/** setFault's reason while the first word has not come yet: not green, and nothing to log. */
export const WAITING = "waiting";

export class BaseModule {
  constructor() {
    this.moduleId = null;
    this.connected = false;
    this._faults = new Map(); // what keeps the dot from green: key -> reason, see setFault
    this.enabled = true; // Default enabled state
    this.log = console.log;
    this.moduleManager = null; // Reference to ModuleManager

    // UI elements (created during initialize)
    this.ui = {
      container: null, // Module container div
      statusIndicator: null, // Connection status dot
      configToggle: null, // Config panel toggle button
      configPanel: null, // Config panel container
      controlToggle: null, // Control modal toggle button (if hasControlPanel)
      controlModal: null, // Control modal (if hasControlPanel)
    };

    // WebSocket reconnect state (shared by WS modules)
    this.ws = null;
    this.shouldReconnect = true;
    this.reconnectTimer = null;
  }

  /**
   * Set module ID (called by ModuleManager)
   * @param {string} id - Unique module identifier
   */
  setModuleId(id) {
    this.moduleId = id;
  }

  /**
   * Set logger function
   * @param {Function} logFn - Logging function
   */
  setLogger(logFn) {
    this.log = logFn;
  }

  /**
   * Get module display name
   * Override in subclass to customize
   * @returns {string} - Display name
   */
  getDisplayName() {
    return this.moduleId || "Unknown Module";
  }

  /**
   * Get module configuration schema
   * Override in subclass
   * @returns {Object} - Config schema object
   */
  getConfig() {
    return {};
  }

  /**
   * Check if module has a control panel (modal)
   * Override in subclass if module needs a control modal
   * @returns {boolean}
   */
  hasControlPanel() {
    return false;
  }

  /**
   * Get icon for the control panel toggle button
   * Override in subclass to customize
   * @returns {string}
   */
  getControlPanelIcon() {
    return "🎵";
  }

  /**
   * Render control panel content
   * Override in subclass if hasControlPanel() returns true
   * @returns {HTMLElement|null}
   */
  renderControlPanel() {
    return null;
  }

  /**
   * Get context contribution for action execution
   * Override in subclass to provide module-specific context
   * @returns {Object} - Object to merge into action context
   */
  getContextContribution() {
    return {};
  }

  /**
   * Initialize module (render UI, setup event listeners)
   * @param {HTMLElement} container - Parent container for module UI
   */
  async initialize(container) {
    // Import UI builder
    const { UIBuilder } = await import("../core/ui-builder.js");
    const builder = new UIBuilder();

    // Create module container
    this.ui.container = builder.createModuleContainer(
      this.moduleId,
      this.getDisplayName(),
    );

    // Create status indicator
    this.ui.statusIndicator = builder.createStatusIndicator();
    this.ui.container
      .querySelector(".module-header")
      .prepend(this.ui.statusIndicator);

    // Create enable checkbox
    this.ui.enableCheckbox = builder.createEnableCheckbox(
      this.moduleId,
      this.enabled,
      (enabled) => {
        this.handleEnableChange(enabled);
      },
    );
    this.ui.container
      .querySelector(".module-header")
      .appendChild(this.ui.enableCheckbox);

    // Create control panel toggle button and modal if needed (add first)
    if (this.hasControlPanel()) {
      this.ui.controlToggle = builder.createControlToggle(() => {
        this.toggleControlModal();
      }, this.getControlPanelIcon());
      this.ui.container
        .querySelector(".module-header")
        .appendChild(this.ui.controlToggle);

      // Create control modal
      this.ui.controlModal = builder.createControlModal(
        this.moduleId,
        this.getDisplayName(),
        this.renderControlPanel.bind(this),
      );
      document.body.appendChild(this.ui.controlModal);
    }

    // Create config panel toggle button (add after control toggle)
    this.ui.configToggle = builder.createConfigToggle(() => {
      this.toggleConfigPanel();
    });
    this.ui.container
      .querySelector(".module-header")
      .appendChild(this.ui.configToggle);

    // Create config panel from schema
    const config = this.getConfig();
    this.ui.configPanel = builder.createConfigPanel(config, this.moduleId);
    this.ui.container.appendChild(this.ui.configPanel);

    // Check if module should be enabled (from localStorage checkbox if exists)
    const enabledKey = `${this.moduleId}_enabled`;
    const storedEnabled = localStorage.getItem(enabledKey);
    if (storedEnabled !== null) {
      this.enabled = storedEnabled === "true";
    }

    // Append to container
    container.appendChild(this.ui.container);

    // Update initial status
    this.updateStatus(this.connected);
  }

  /**
   * Toggle config panel visibility
   */
  toggleConfigPanel() {
    if (!this.ui.configPanel) return;
    this.ui.configPanel.classList.toggle("collapsed");
  }

  /**
   * Toggle control modal visibility
   */
  toggleControlModal() {
    if (!this.ui.controlModal) return;

    const isHidden = this.ui.controlModal.style.display === "none";
    this.ui.controlModal.style.display = isHidden ? "flex" : "none";
  }

  /**
   * Update connection status (updates UI indicator)
   * @param {boolean} connected - Connection status
   */
  updateStatus(connected) {
    this.connected = connected;

    if (this.ui.statusIndicator) {
      const unset = !connected && this.isUnconfigured();
      this.ui.statusIndicator.classList.toggle("unconfigured", unset);
      this.ui.statusIndicator.title = unset ? "Not configured: fill in ⚙️" : "";
      if (connected && this._faults.size === 0) {
        this.ui.statusIndicator.classList.add("connected");
        this.ui.statusIndicator.classList.remove("disconnected");
      } else {
        this.ui.statusIndicator.classList.remove("connected");
        this.ui.statusIndicator.classList.add("disconnected");
      }
    }
  }

  /**
   * Say that something the module needs does not work (or works again). The dot
   * is green only when the module is connected AND has no fault: an open link
   * to a bridge says nothing about what stands behind the bridge.
   *
   * isConnected() does not change: actions and the other modules decide by it.
   * The reason goes to the log once per change, never to the panel.
   * @param {string} key - which part, e.g. "models"
   * @param {string|null} reason - null: that part works
   */
  setFault(key, reason) {
    const before = this._faults.get(key) ?? null;
    if (before === reason) return;
    if (reason) this._faults.set(key, reason);
    else this._faults.delete(key);
    this.updateStatus(this.connected);
    if (reason === WAITING || (before === WAITING && !reason)) return;
    if (reason) this.log(`⚠️ ${this.getDisplayName()}: ${reason}`);
    else this.log(`✅ ${this.getDisplayName()}: works again (was: ${before})`);
  }

  /**
   * Is a field marked `setup: true` in the schema still empty? Such a module needs
   * something of the user's own and has no default: until it is filled in, the dot
   * is gray and the page does not try to connect it at startup.
   * @returns {boolean}
   */
  isUnconfigured() {
    return Object.values(this.getConfig()).some((section) =>
      Object.entries(section).some(([key, field]) => field.setup && !this.getConfigValue(key, "").trim()),
    );
  }

  /**
   * Validate all required config fields have non-empty values in localStorage.
   * Required fields are those with `required: true` in config schema.
   * If no fields are marked required, all fields are considered required.
   * @returns {string[]} - List of missing field labels
   */
  validateConfig() {
    const config = this.getConfig();
    const missing = [];

    for (const [sectionName, section] of Object.entries(config)) {
      for (const [fieldName, fieldConfig] of Object.entries(section)) {
        if (fieldConfig.required === false) continue;
        if (fieldConfig.type === "checkbox") continue;
        const storageKey =
          fieldConfig.stored_as || `${this.moduleId}_${fieldName}`;
        const value = localStorage.getItem(storageKey);
        if (!value || !value.trim()) {
          missing.push(fieldConfig.label || fieldName);
        }
      }
    }

    return missing;
  }

  /**
   * Connect to external service
   * Validates config, then calls doConnect() which must be implemented by subclass
   */
  async connect() {
    if (this.connected) {
      this.log(`⚠️ Module ${this.moduleId} already connected`);
      return;
    }

    // Validate config before connecting
    const missing = this.validateConfig();
    if (missing.length > 0) {
      this.log(
        `❌ ${this.getDisplayName()} missing config: ${missing.join(", ")}`,
      );
      this.setEnabled(false);
      // ui.enableCheckbox is the wrapping <label> that createEnableCheckbox
      // returns, NOT the input — `label.checked = false` just set a property
      // nothing reads, so the box stayed visually ticked while the module was
      // off and `*_enabled=false` was already persisted. Reach the real input.
      const enableInput = this.ui.enableCheckbox?.querySelector(
        "input[type=checkbox]",
      );
      if (enableInput) enableInput.checked = false;
      if (this.ui.configPanel)
        this.ui.configPanel.classList.remove("collapsed");
      this.updateStatus(false);
      return;
    }

    this._faults.clear(); // a new start: each module says again what does not work
    try {
      await this.doConnect();
      this.updateStatus(true);
    } catch (error) {
      this.updateStatus(false);
      throw error;
    }
  }

  /**
   * Disconnect from external service
   * Calls doDisconnect() which must be implemented by subclass
   */
  async disconnect() {
    if (!this.connected) {
      // Not connected does NOT mean nothing to stop: a module sitting in its
      // reconnect backoff has an armed timer, and that timer's connect() has
      // no enabled check — so returning here brought the module back online
      // with its checkbox off. Kill the pending retry before leaving.
      this._cleanupReconnect();
      return;
    }

    try {
      await this.doDisconnect();
      this.updateStatus(false);
    } catch (error) {
      this.updateStatus(false);
      throw error;
    }
  }

  /**
   * Check if module is connected
   * @returns {boolean}
   */
  isConnected() {
    return this.connected;
  }

  /**
   * Check if module is enabled
   * @returns {boolean}
   */
  isEnabled() {
    return this.enabled;
  }

  /**
   * Set module enabled state
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    this.enabled = enabled;
    const enabledKey = `${this.moduleId}_enabled`;
    localStorage.setItem(enabledKey, enabled.toString());
  }

  /**
   * Handle enable checkbox change
   * @param {boolean} enabled
   */
  async handleEnableChange(enabled) {
    this.setEnabled(enabled);

    if (enabled) {
      this.log(`✅ ${this.getDisplayName()} enabled`);
      try {
        await this.connect();
      } catch (error) {
        this.log(`❌ Failed to connect: ${error.message}`);
      }
    } else {
      this.log(`⚠️ ${this.getDisplayName()} disabled`);
      try {
        await this.disconnect();
      } catch (error) {
        this.log(`❌ Failed to disconnect: ${error.message}`);
      }
    }
  }

  /**
   * Establish connection - OVERRIDE IN SUBCLASS
   */
  async doConnect() {
    throw new Error(`Module ${this.moduleId} must implement doConnect()`);
  }

  /**
   * Close connection - OVERRIDE IN SUBCLASS
   */
  async doDisconnect() {
    throw new Error(`Module ${this.moduleId} must implement doDisconnect()`);
  }

  /**
   * Wait for WebSocket connection to establish
   * Shared helper for WebSocket-based modules
   * @param {WebSocket} ws - WebSocket instance to wait for
   * @param {number} timeoutMs - Timeout in milliseconds (default: 10000)
   * @returns {Promise<void>} - Resolves on OPEN, rejects on CLOSED or timeout
   */
  _waitForWebSocket(ws, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Connection timeout"));
      }, timeoutMs);

      const checkConnection = () => {
        if (ws.readyState === WebSocket.OPEN) {
          clearTimeout(timeout);
          resolve();
        } else if (
          ws.readyState === WebSocket.CLOSED ||
          ws.readyState === WebSocket.CLOSING
        ) {
          clearTimeout(timeout);
          reject(new Error("Connection failed"));
        } else {
          setTimeout(checkConnection, 100);
        }
      };

      checkConnection();
    });
  }

  /**
   * Schedule WebSocket reconnection
   * Shared helper for WebSocket-based modules
   * @param {string} delayConfigKey - Config key for reconnect delay (without module prefix)
   * @param {number} defaultDelay - Default delay in milliseconds
   */
  _scheduleReconnect(delayConfigKey = "reconnect_delay", defaultDelay = 5000) {
    if (!this.shouldReconnect || !this.enabled) {
      return;
    }

    const reconnectDelay = this.getConfigInt(delayConfigKey, defaultDelay);

    this.log(`🔄 Reconnecting in ${reconnectDelay}ms...`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Re-check at fire time, not only at schedule time: the module can be
      // disabled during the backoff, and reconnecting a disabled module is
      // exactly the bug the checkbox is supposed to prevent.
      if (!this.shouldReconnect || !this.enabled) {
        this.log(`⏹️ Reconnect canceled — module disabled`);
        return;
      }
      this.connect().catch((err) => {
        this.log(`💥 Reconnect failed: ${err.message}`);
      });
    }, reconnectDelay);
  }

  /**
   * Cleanup WebSocket reconnect state
   * Shared helper for WebSocket-based modules
   */
  _cleanupReconnect() {
    this.shouldReconnect = false;

    // Clear reconnect timer
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Close WebSocket
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Get config value from localStorage
   * @param {string} key - Config key (without module prefix)
   * @param {*} defaultValue - Default value if not found
   * @returns {*} - Stored value or default
   */
  getConfigValue(key, defaultValue = null) {
    // Check if field has custom stored_as in config schema
    const storageKey = this._getStorageKey(key);
    const stored = localStorage.getItem(storageKey);
    return stored !== null ? stored : defaultValue;
  }

  /**
   * Get a numeric (integer) config value, falling back to defaultValue if
   * the stored value is missing, empty, or not a valid number.
   *
   * localStorage always stores strings, and a cleared type="number" input
   * stores "" rather than being removed — plain `parseInt(getConfigValue(...))`
   * turns both into NaN, which then breaks silently and differently
   * depending on where it flows: setTimeout clamps a NaN delay to 0 (tight
   * reconnect loops hammering a server), a threshold check like `n < 1` is
   * always false with NaN (a feature that can never trigger), and
   * JSON.stringify turns NaN into null inside an API request body.
   *
   * @param {string} key - Config key (without module prefix)
   * @param {number} defaultValue - Fallback when unset/empty/invalid
   * @returns {number}
   */
  getConfigInt(key, defaultValue) {
    const parsed = parseInt(this.getConfigValue(key, ""), 10);
    return Number.isNaN(parsed) ? defaultValue : parsed;
  }

  /**
   * Same as getConfigInt, but for fields that need fractional values
   * (e.g. LLM temperature).
   *
   * @param {string} key - Config key (without module prefix)
   * @param {number} defaultValue - Fallback when unset/empty/invalid
   * @returns {number}
   */
  getConfigFloat(key, defaultValue) {
    const parsed = parseFloat(this.getConfigValue(key, ""));
    return Number.isNaN(parsed) ? defaultValue : parsed;
  }

  /**
   * Read a checkbox config field as a real boolean.
   *
   * THE TRAP THIS EXISTS TO CLOSE: localStorage stores strings, so a checkbox
   * that is OFF comes back as the STRING "false" — and `!"false"` is `false`,
   * i.e. an off switch that reads as on. That has shipped twice: the "Enable
   * Echowire" toggle was a no-op for months, and index.html's announce hook
   * broke the same way. Every site had to remember to write `=== "true"` by
   * hand, in two different idioms, which is a convention rather than a
   * guarantee — the same shape of problem `getConfigInt`/`getConfigFloat`
   * already solved for NaN.
   *
   * Accepts a real boolean too, since a caller may pass a default of `true`.
   *
   * @param {string} key - Config key (without module prefix)
   * @param {boolean} defaultValue - Fallback when unset or empty
   * @returns {boolean}
   */
  getConfigBool(key, defaultValue) {
    const raw = this.getConfigValue(key, "");
    if (raw === true || raw === false) return raw;
    if (raw === "true") return true;
    if (raw === "false") return false;
    return defaultValue;
  }

  /**
   * Set config value in localStorage
   * @param {string} key - Config key (without module prefix)
   * @param {*} value - Value to store
   */
  setConfigValue(key, value) {
    // Check if field has custom stored_as in config schema
    const storageKey = this._getStorageKey(key);
    localStorage.setItem(storageKey, value.toString());
  }

  /**
   * Get the localStorage key for a config field
   * Checks config schema for custom stored_as, falls back to moduleId_key
   * @private
   */
  _getStorageKey(key) {
    const config = this.getConfig();

    // Search all sections for the field
    for (const section of Object.values(config)) {
      if (section[key] && section[key].stored_as) {
        return section[key].stored_as;
      }
    }

    // No custom stored_as, use default pattern
    return `${this.moduleId}_${key}`;
  }
}
