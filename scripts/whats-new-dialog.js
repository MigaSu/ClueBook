import { ThemeService } from "./services/theme-service.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

export const WHATS_NEW_RELEASE = Object.freeze({
  version: "2.3.0",
  items: Object.freeze([
    Object.freeze({
      icon: "fas fa-pen-nib",
      titleKey: "CLUEBOOK.WhatsNew.V230.InkTitle",
      descKey: "CLUEBOOK.WhatsNew.V230.InkDesc"
    }),
    Object.freeze({
      icon: "fas fa-file-import",
      titleKey: "CLUEBOOK.WhatsNew.V230.ImportTitle",
      descKey: "CLUEBOOK.WhatsNew.V230.ImportDesc"
    }),
    Object.freeze({
      icon: "fas fa-border-all",
      titleKey: "CLUEBOOK.WhatsNew.V230.GridTitle",
      descKey: "CLUEBOOK.WhatsNew.V230.GridDesc"
    }),
    Object.freeze({
      icon: "fas fa-sliders-h",
      titleKey: "CLUEBOOK.WhatsNew.V230.BoardTitle",
      descKey: "CLUEBOOK.WhatsNew.V230.BoardDesc"
    })
  ])
});

/**
 * One-time release highlights modal shown when opening ClueBook after an update.
 */
export class ClueBookWhatsNewDialog extends HandlebarsApplicationMixin(ApplicationV2) {
  static _checkedThisSession = false;
  static _activeInstance = null;

  static DEFAULT_OPTIONS = {
    id: "cluebook-whats-new",
    classes: ["cluebook-window", "cb-whats-new-dialog"],
    position: {
      width: 540,
      height: "auto"
    },
    window: {
      title: "CLUEBOOK.WhatsNew.WindowTitle",
      icon: "fas fa-gift",
      resizable: false,
      minimizable: false
    },
    actions: {
      acknowledge: ClueBookWhatsNewDialog._onAcknowledge
    }
  };

  static PARTS = {
    body: {
      template: "modules/ClueBook/templates/whats-new.hbs"
    }
  };

  constructor(options = {}) {
    super(options);
    this.workspaceId = options.workspaceId || null;
    this.releaseVersion = WHATS_NEW_RELEASE.version;
    this._markedSeen = false;
  }

  get title() {
    return game.i18n.format("CLUEBOOK.WhatsNew.WindowTitle", { version: this.releaseVersion });
  }

  /**
   * Returns true if the current user has not yet seen the current release version.
   * @returns {boolean}
   */
  static shouldShow() {
    const seen = game.user?.getFlag("ClueBook", "lastSeenVersion");
    if (!seen) return true;
    if (seen === WHATS_NEW_RELEASE.version) return false;
    return Boolean(foundry?.utils?.isNewerVersion?.(WHATS_NEW_RELEASE.version, seen));
  }

  /**
   * Checks once per session and displays the What's New dialog if updated.
   * @param {{ workspaceId?: string|null }} [options={}]
   * @returns {boolean}
   */
  static maybeShow({ workspaceId = null } = {}) {
    try {
      if (this._checkedThisSession) return false;
      this._checkedThisSession = true;
      if (!this.shouldShow()) return false;
      this.show({ workspaceId, force: true });
      return true;
    } catch (err) {
      console.error("ClueBook | ClueBookWhatsNewDialog.maybeShow error:", err);
      return false;
    }
  }

  /**
   * Opens the What's New dialog (optionally forced even if already acknowledged).
   * @param {{ workspaceId?: string|null, force?: boolean }} [options={}]
   * @returns {ClueBookWhatsNewDialog|null}
   */
  static show({ workspaceId = null, force = false } = {}) {
    if (!force && !this.shouldShow()) return null;
    if (this._activeInstance?.rendered) {
      this._activeInstance.bringToFront?.();
      return this._activeInstance;
    }
    const dialog = new ClueBookWhatsNewDialog({ workspaceId });
    this._activeInstance = dialog;
    dialog.render({ force: true });
    return dialog;
  }

  async _prepareContext() {
    const changelogUrl = game.i18n.lang === "ru"
      ? "https://github.com/MigaSu/ClueBook/blob/main/CHANGELOG_RU.md"
      : "https://github.com/MigaSu/ClueBook/blob/main/CHANGELOG_EN.md";

    return {
      version: this.releaseVersion,
      changelogUrl,
      items: WHATS_NEW_RELEASE.items.map(item => ({
        icon: item.icon,
        title: game.i18n.localize(item.titleKey),
        description: game.i18n.localize(item.descKey)
      }))
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    ThemeService.applyToElement(this.element, this.workspaceId);
  }

  async _onClose(options) {
    super._onClose(options);
    if (ClueBookWhatsNewDialog._activeInstance === this) {
      ClueBookWhatsNewDialog._activeInstance = null;
    }
    await this._markAsSeen();
  }

  async _markAsSeen() {
    if (this._markedSeen) return;
    this._markedSeen = true;
    try {
      const currentSeen = game.user?.getFlag("ClueBook", "lastSeenVersion");
      if (!currentSeen || (currentSeen !== this.releaseVersion && foundry?.utils?.isNewerVersion?.(this.releaseVersion, currentSeen))) {
        await game.user.setFlag("ClueBook", "lastSeenVersion", this.releaseVersion);
      }
    } catch (err) {
      console.error("ClueBook | Failed to persist lastSeenVersion flag:", err);
    }
  }

  static _onAcknowledge(event) {
    if (event?.preventDefault) event.preventDefault();
    this.close();
  }
}
