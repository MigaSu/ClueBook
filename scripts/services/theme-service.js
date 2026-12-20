import { WorkspaceRepository } from "./workspace-repository.js";

/**
 * Parses a hex color string into RGB components.
 * Kept local to avoid circular imports with UIService.
 * @param {string} hex
 * @returns {{ r: number, g: number, b: number }}
 */
function hexToRgb(hex) {
  if (!hex || typeof hex !== "string") return { r: 123, g: 97, b: 255 };
  const cleaned = hex.trim().replace(/^#/, "");
  const full = cleaned.length === 3
    ? cleaned.split("").map(c => c + c).join("")
    : cleaned;
  if (full.length !== 6) return { r: 123, g: 97, b: 255 };
  const r = parseInt(full.substring(0, 2), 16);
  const g = parseInt(full.substring(2, 4), 16);
  const b = parseInt(full.substring(4, 6), 16);
  return {
    r: Number.isNaN(r) ? 123 : r,
    g: Number.isNaN(g) ? 97 : g,
    b: Number.isNaN(b) ? 255 : b
  };
}

/**
 * Centralized visual theme resolution and application service for ClueBook.
 * Themes strictly override visual CSS tokens/surfaces via `data-cb-theme`
 * without altering layout geometry, board coordinates, or stored card data.
 */
export class ThemeService {
  static THEMES = Object.freeze([
    Object.freeze({
      id: "default",
      nameKey: "CLUEBOOK.Themes.Default.Name",
      descKey: "CLUEBOOK.Themes.Default.Desc",
      icon: "fas fa-gem",
      accent: "#7b61ff",
      accent2: "#4527a0",
      bgRgb: "26, 26, 36",
      surfaceRgb: "18, 20, 28",
      preview: Object.freeze({
        bg: "#1a1a24",
        sidebar: "rgba(0, 0, 0, 0.35)",
        card: "#fff185",
        card2: "#bdebff",
        accent: "#7b61ff",
        border: "rgba(255, 255, 255, 0.2)"
      })
    }),
    Object.freeze({
      id: "noir",
      nameKey: "CLUEBOOK.Themes.Noir.Name",
      descKey: "CLUEBOOK.Themes.Noir.Desc",
      icon: "fas fa-user-secret",
      accent: "#c0392b",
      accent2: "#7a1f16",
      bgRgb: "26, 20, 16",
      surfaceRgb: "20, 15, 12",
      preview: Object.freeze({
        bg: "linear-gradient(135deg, #2b1e16 0%, #1a120d 100%)",
        sidebar: "rgba(12, 8, 6, 0.72)",
        card: "#e8d5a8",
        card2: "#e2b4ab",
        accent: "#c0392b",
        border: "rgba(214, 181, 136, 0.4)"
      })
    }),
    Object.freeze({
      id: "cthulhu",
      nameKey: "CLUEBOOK.Themes.Cthulhu.Name",
      descKey: "CLUEBOOK.Themes.Cthulhu.Desc",
      icon: "fas fa-eye",
      accent: "#2ea88e",
      accent2: "#16594c",
      bgRgb: "12, 22, 21",
      surfaceRgb: "9, 17, 16",
      preview: Object.freeze({
        bg: "linear-gradient(135deg, #152b29 0%, #0a1413 100%)",
        sidebar: "rgba(6, 12, 12, 0.78)",
        card: "#dcd9be",
        card2: "#bed1c6",
        accent: "#2ea88e",
        border: "rgba(181, 154, 91, 0.45)"
      })
    }),
    Object.freeze({
      id: "fantasy",
      nameKey: "CLUEBOOK.Themes.Fantasy.Name",
      descKey: "CLUEBOOK.Themes.Fantasy.Desc",
      icon: "fas fa-dragon",
      accent: "#d4a243",
      accent2: "#8b1e2d",
      bgRgb: "38, 24, 15",
      surfaceRgb: "28, 17, 10",
      preview: Object.freeze({
        bg: "linear-gradient(135deg, #3c2616 0%, #22140b 100%)",
        sidebar: "rgba(22, 12, 7, 0.8)",
        card: "#f4e5be",
        card2: "#e8c4be",
        accent: "#d4a243",
        border: "rgba(212, 162, 67, 0.55)"
      })
    }),
    Object.freeze({
      id: "steampunk",
      nameKey: "CLUEBOOK.Themes.Steampunk.Name",
      descKey: "CLUEBOOK.Themes.Steampunk.Desc",
      icon: "fas fa-cogs",
      accent: "#d98a36",
      accent2: "#9c4a1a",
      bgRgb: "26, 30, 36",
      surfaceRgb: "19, 23, 28",
      preview: Object.freeze({
        bg: "linear-gradient(135deg, #16324a 0%, #141920 100%)",
        sidebar: "rgba(14, 17, 22, 0.85)",
        card: "#ead8b5",
        card2: "#c2d8e4",
        accent: "#d98a36",
        border: "rgba(217, 138, 54, 0.55)"
      })
    }),
    Object.freeze({
      id: "cyber",
      nameKey: "CLUEBOOK.Themes.Cyber.Name",
      descKey: "CLUEBOOK.Themes.Cyber.Desc",
      icon: "fas fa-microchip",
      accent: "#00e5ff",
      accent2: "#ff2a6d",
      bgRgb: "8, 13, 24",
      surfaceRgb: "6, 10, 19",
      preview: Object.freeze({
        bg: "linear-gradient(135deg, #0b1629 0%, #050912 100%)",
        sidebar: "rgba(4, 7, 14, 0.9)",
        card: "linear-gradient(135deg, #161d2e 0%, #242112 100%)",
        card2: "linear-gradient(135deg, #1a1224 0%, #2b1020 100%)",
        accent: "#00e5ff",
        border: "rgba(0, 229, 255, 0.55)"
      })
    })
  ]);

  static ROOT_SELECTOR = [
    ".cluebook-window",
    ".cb-tracker-widget",
    "#cluebook-widget",
    "#cb-share-overlay",
    "#cb-hover-preview-popover",
    ".cb-date-picker-dialog",
    ".cb-context-menu",
    ".cb-quest-floating-menu",
    ".cb-mention-dropdown",
    ".cb-lightbox-overlay",
    ".cluebook-scene-dialog",
    ".cb-whats-new-dialog"
  ].join(", ");

  /**
   * Returns a theme definition by ID, falling back to `"default"`.
   * @param {string} [id="default"]
   * @returns {Object}
   */
  static getTheme(id = "default") {
    return this.THEMES.find(t => t.id === id) || this.THEMES[0];
  }

  /**
   * Returns all registered themes with localized names and descriptions.
   * @returns {Array<Object>}
   */
  static getAvailableThemes() {
    return this.THEMES.map(theme => ({
      ...theme,
      name: game.i18n?.localize ? game.i18n.localize(theme.nameKey) : theme.id,
      description: game.i18n?.localize ? game.i18n.localize(theme.descKey) : ""
    }));
  }

  /**
   * Determines the currently active workspace ID from an open ClueBookApp window or user flag.
   * @returns {string}
   */
  static getActiveWorkspaceId() {
    const instances = foundry?.applications?.instances?.values?.();
    if (instances) {
      for (const app of instances) {
        if (app?.constructor?.name === "ClueBookApp" && app.state?.activeWorkspace) {
          return app.state.activeWorkspace;
        }
      }
    }
    return game.user?.getFlag?.("ClueBook", "lastWorkspace") || "personal";
  }

  /**
   * Resolves the effective visual theme for the given workspace and current user settings.
   * @param {string|null} [workspaceId=null]
   * @returns {{
   *   id: string,
   *   definition: Object,
   *   personalPreset: string,
   *   boardPreset: string,
   *   followBoardTheme: boolean,
   *   isUsingBoardTheme: boolean,
   *   opacity: number,
   *   useCustomAccent: boolean,
   *   customAccent: string,
   *   accent: string,
   *   accentRgb: string
   * }}
   */
  static resolveTheme(workspaceId = null) {
    const wsId = workspaceId || this.getActiveWorkspaceId();
    const localTheme = game.user?.getFlag?.("ClueBook", "settings")?.theme || {};
    const target = WorkspaceRepository.resolveTarget(wsId);
    const wsTheme = target.isShared ? (WorkspaceRepository.getSettings(wsId)?.theme || {}) : {};

    const personalPreset = this.getTheme(localTheme.preset || "default").id;
    const rawBoardPreset = (target.isShared && wsTheme.boardPreset) ? String(wsTheme.boardPreset) : "";
    const boardPreset = rawBoardPreset ? this.getTheme(rawBoardPreset).id : "";
    const followBoardTheme = localTheme.followBoardTheme !== false;
    const isUsingBoardTheme = Boolean(followBoardTheme && boardPreset);
    const activePresetId = isUsingBoardTheme ? boardPreset : personalPreset;
    const definition = this.getTheme(activePresetId);

    const opacity = Math.min(100, Math.max(40, Number(localTheme.opacity ?? 85) || 85));

    const hasLegacyCustomAccent = localTheme.useCustomAccent === undefined
      && Boolean(localTheme.accent)
      && String(localTheme.accent).toLowerCase() !== "#7b61ff";
    const useCustomAccent = localTheme.useCustomAccent !== undefined
      ? Boolean(localTheme.useCustomAccent)
      : hasLegacyCustomAccent;

    const customAccent = localTheme.accent || definition.accent;
    const accent = useCustomAccent ? customAccent : definition.accent;
    const { r, g, b } = hexToRgb(accent);

    const hasCustomWidget1 = Boolean(localTheme.widgetColor) && String(localTheme.widgetColor).toLowerCase() !== "#7b61ff";
    const hasCustomWidget2 = Boolean(localTheme.widgetColor2) && String(localTheme.widgetColor2).toLowerCase() !== "#4527a0";
    const widgetColor = hasCustomWidget1 ? localTheme.widgetColor : accent;
    const widgetColor2 = hasCustomWidget2 ? localTheme.widgetColor2 : definition.accent2;

    const defaultBoardBg = typeof localTheme.defaultBoardBg === "string" ? localTheme.defaultBoardBg.trim() : "";
    const defaultBoardGrid = ["none", "dots", "squares"].includes(localTheme.defaultBoardGrid)
      ? localTheme.defaultBoardGrid
      : "dots";
    const bgRgb = hexToRgb(defaultBoardBg || "#181a24");
    const isLightBoardBg = (0.299 * bgRgb.r + 0.587 * bgRgb.g + 0.114 * bgRgb.b) > 145;

    return {
      id: definition.id,
      definition,
      personalPreset,
      boardPreset,
      followBoardTheme,
      isUsingBoardTheme,
      opacity,
      useCustomAccent,
      customAccent,
      accent,
      accentRgb: `${r}, ${g}, ${b}`,
      widgetColor,
      widgetColor2,
      defaultBoardBg,
      defaultBoardGrid,
      isLightBoardBg
    };
  }

  /**
   * Ensures styles/themes.css is present in document.head even if Foundry's server
   * has not been restarted since module.json was updated.
   */
  static ensureStylesheetLoaded() {
    if (typeof document === "undefined" || !document.head) return;
    const alreadyLoaded = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
      .some(link => (link.getAttribute("href") || "").includes("ClueBook/styles/themes.css"));
    if (alreadyLoaded) return;

    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.id = "cluebook-themes-stylesheet";
    link.href = foundry?.utils?.getRoute
      ? foundry.utils.getRoute("modules/ClueBook/styles/themes.css")
      : "modules/ClueBook/styles/themes.css";
    document.head.appendChild(link);
  }

  /**
   * Applies theme data-attribute and CSS custom properties to a single root HTMLElement.
   * @param {HTMLElement} el
   * @param {Object|string|null} [resolvedOrWorkspaceId=null]
   */
  static applyToElement(el, resolvedOrWorkspaceId = null) {
    if (!el || !(el instanceof HTMLElement)) return;
    this.ensureStylesheetLoaded();
    const resolved = (resolvedOrWorkspaceId && typeof resolvedOrWorkspaceId === "object" && resolvedOrWorkspaceId.id)
      ? resolvedOrWorkspaceId
      : this.resolveTheme(typeof resolvedOrWorkspaceId === "string" ? resolvedOrWorkspaceId : null);

    el.dataset.cbTheme = resolved.id;
    el.style.setProperty("--cb-bg-opacity", (resolved.opacity / 100).toFixed(2));

    if (resolved.useCustomAccent) {
      el.style.setProperty("--cb-accent", resolved.accent);
      el.style.setProperty("--cb-accent-rgb", resolved.accentRgb);
      el.style.setProperty("--cb-accent-glow", `rgba(${resolved.accentRgb}, 0.4)`);
    } else {
      el.style.removeProperty("--cb-accent");
      el.style.removeProperty("--cb-accent-rgb");
      el.style.removeProperty("--cb-accent-glow");
    }

    if (resolved.id === "default") {
      el.dataset.cbBoardGrid = resolved.defaultBoardGrid || "dots";
      el.dataset.cbGridTone = resolved.isLightBoardBg ? "dark" : "light";
      if (resolved.defaultBoardBg) {
        el.style.setProperty("--cb-default-board-bg", resolved.defaultBoardBg);
      } else {
        el.style.removeProperty("--cb-default-board-bg");
      }
    } else {
      delete el.dataset.cbBoardGrid;
      delete el.dataset.cbGridTone;
      el.style.removeProperty("--cb-default-board-bg");
    }

    if (el.id === "cluebook-widget") {
      el.style.setProperty("--cb-widget-color", resolved.widgetColor);
      el.style.setProperty("--cb-widget-color2", resolved.widgetColor2);
    }
  }

  /**
   * Synchronizes the resolved theme across every mounted ClueBook window, widget, and overlay.
   * @param {string|null} [workspaceId=null]
   * @returns {Object} The resolved theme object.
   */
  static syncAllRoots(workspaceId = null) {
    this.ensureStylesheetLoaded();
    const resolved = this.resolveTheme(workspaceId);
    document.querySelectorAll(this.ROOT_SELECTOR).forEach(el => {
      this.applyToElement(el, resolved);
    });
    return resolved;
  }
}
