import { BoardInkService } from "./services/board-ink-service.js";
import { ThemeService } from "./services/theme-service.js";
import { WorkspaceRepository } from "./services/workspace-repository.js";

const SAVE_DEBOUNCE_MS = 1500;
const CHUNK_THROTTLE_MS = 45;
const REMOTE_STALE_MS = 10000;
const MAX_UNDO_STEPS = 40;
const CTX_PALETTE = Object.freeze([
  "#f8fafc",
  "#1c1c1e",
  "#ef5350",
  "#42a5f5",
  "#66bb6a",
  "#ffca28",
  "#ab47bc",
  "#8d6e63"
]);

/**
 * Self-contained controller for the ClueBook Board Vector Ink Layer.
 * Renders directly over the board canvas using a single viewport-culled <canvas>
 * with cached Path2D geometry, supporting Pen, Straight Line (Shift), Select & Move,
 * Eraser, undo, live WebSocket sync, GM-offline blocking, and per-board JSON file storage.
 */
export class BoardInkController {
  /** @type {{ strokes: Array<Object>, bounds: Object, sourceWsId: string, pasteCount: number }|null} */
  static #clipboard = null;

  static hasClipboard() {
    return Boolean(this.#clipboard?.strokes?.length);
  }

  constructor({ app, boardEl, workspaceId }) {
    this.app = app;
    this.boardEl = boardEl;
    this.workspaceId = workspaceId || "personal";

    // Preserve UI preferences across ClueBook partial re-renders
    if (!app._boardInkUiState) {
      const themeId = ThemeService.resolveTheme(this.workspaceId)?.id || "default";
      app._boardInkUiState = {
        active: false,
        visible: true,
        layer: "above",
        tool: "pen",
        color: themeId === "fantasy" ? "#1c1c1e" : "#f8fafc",
        size: 4
      };
    }
    this.uiState = app._boardInkUiState;
    const savedLayer = this.app?._getWorkspaceData?.()?.inkMeta?.layer;
    if (savedLayer === "above" || savedLayer === "below") {
      this.uiState.layer = savedLayer;
    }

    this.strokes = [];
    this.selectedIds = new Set();
    this.remoteLiveStrokes = new Map();
    this.undoStack = [];

    this.camera = { panX: 0, panY: 0, zoom: 1 };
    this._raf = null;
    this._dirty = false;
    this._saveTimer = null;
    this._saving = false;
    this._abort = null;
    this._resizeObserver = null;
    this._socketHandler = null;
    this._userConnectedHookId = null;

    this._activeDraw = null;
    this._activeErase = null;
    this._activeSelect = null;
    this._eraserCursor = null;
    this._lassoBaseIds = null;
    this._extMove = null;
    this._customColorPrev = null;
    this._lastChunkAt = 0;
    this._lastLoadedVersion = null;
  }

  mount() {
    if (!this.boardEl) return;
    this.canvas = this.boardEl.querySelector(".cb-board-ink-canvas");
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.className = "cb-board-ink-canvas";
      this.boardEl.appendChild(this.canvas);
    }
    this.entriesList = this.boardEl.querySelector(".entries-list");
    this.ctx = this.canvas.getContext("2d");
    this.toolbar = this.boardEl.querySelector(".cb-board-ink-bar");
    this.toggleBtn = this.boardEl.querySelector(".cb-board-ink-toggle-btn");
    this.visBtn = this.boardEl.querySelector(".cb-board-ink-vis-btn");
    this.gmOfflineBanner = this.boardEl.querySelector(".cb-board-ink-offline-note");

    if (this._abort) this._abort.abort();
    this._abort = new AbortController();
    const { signal } = this._abort;

    this._syncCanvasSize();
    if (typeof ResizeObserver !== "undefined") {
      this._resizeObserver = new ResizeObserver(() => {
        this._syncCanvasSize();
        this.scheduleRender();
      });
      this._resizeObserver.observe(this.boardEl);
    }

    // Load strokes from file (non-blocking)
    this._lastLoadedVersion = this._currentMetaVersion();
    this._loadInitialStrokes();

    // Sync initial toolbar UI & GM-offline enforcement
    this._refreshPermissionUI();
    this._syncToolbarUI();
    this._bindUIEvents(signal);
    this._bindCanvasEvents(signal);
    this._bindKeyboardEvents(signal);
    this._attachSocket();
    this._attachUserConnectedHook();

    this.scheduleRender();
  }

  _currentMetaVersion() {
    const meta = this.app?._getWorkspaceData?.()?.inkMeta;
    return meta?.version ?? null;
  }

  async _loadInitialStrokes() {
    const loaded = await BoardInkService.loadStrokes(this.workspaceId);
    if (!this._abort || this._abort.signal.aborted) return;
    if (!this._dirty) {
      this.strokes = loaded;
    }
    this.scheduleRender();
  }

  syncMetaVersion() {
    this._lastLoadedVersion = this._currentMetaVersion();
  }

  _setBoardInteracting(active) {
    if (!this.app?.state) return;
    this.app.state.isBoardInteracting = Boolean(active);
    if (!active && this.app.state.pendingRender && !this.uiState.active) {
      this.app.state.pendingRender = false;
      this.app.render({ parts: ["content"] });
    }
  }

  syncViewport(panX, panY, zoom, { immediate = false } = {}) {
    this.camera.panX = Number(panX) || 0;
    this.camera.panY = Number(panY) || 0;
    this.camera.zoom = Math.max(0.05, Number(zoom) || 1);
    if (immediate) {
      if (this._raf) {
        cancelAnimationFrame(this._raf);
        this._raf = null;
      }
      this.render();
    } else {
      this.scheduleRender();
    }
  }

  _syncCanvasSize() {
    if (!this.canvas || !this.boardEl) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, this.boardEl.clientWidth);
    const h = Math.max(1, this.boardEl.clientHeight);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
  }

  _refreshPermissionUI() {
    const perm = BoardInkService.canUserDraw(this.workspaceId);
    const isDisabled = !perm.allowed && perm.reason === "disabled";
    const isGmOffline = !perm.allowed && perm.reason === "gmOffline";

    if (!perm.allowed && this.uiState.active) {
      this.uiState.active = false;
      this._clearActiveInteractions();
    }
    if (isDisabled) {
      this.selectedIds.clear();
    }

    if (this.toggleBtn) {
      this.toggleBtn.style.display = isDisabled ? "none" : "";
      this.toggleBtn.classList.toggle("is-disabled", isGmOffline);
      this.toggleBtn.classList.toggle("is-active", this.uiState.active && perm.allowed);
      this.toggleBtn.title = isGmOffline
        ? game.i18n.localize("CLUEBOOK.BoardInk.GmOfflineHint")
        : game.i18n.localize("CLUEBOOK.BoardInk.ToggleDraw");
    }

    if (this.gmOfflineBanner) {
      this.gmOfflineBanner.style.display = (!isDisabled && isGmOffline) ? "inline-flex" : "none";
    }

    this._syncCanvasInteractionMode();
    this._syncLayerUI();
    if (this.toolbar) {
      this.toolbar.style.display = (!isDisabled && this.uiState.active && perm.allowed) ? "flex" : "none";
    }
  }

  _syncCanvasInteractionMode() {
    if (!this.canvas) return;
    const active = Boolean(this.uiState.active);
    this.canvas.classList.toggle("is-drawing-active", active);
    this.canvas.dataset.tool = this.uiState.tool;
    this.canvas.style.pointerEvents = active ? "auto" : "none";
    this.boardEl?.classList.toggle("is-ink-drawing", active);
  }

  _syncLayerUI() {
    const isBelow = this.uiState.layer === "below";
    if (this.canvas) {
      this.canvas.classList.toggle("is-below-cards", isBelow);
    }
    const layerBtn = this.toolbar?.querySelector(".cb-ink-layer-btn");
    if (layerBtn) {
      layerBtn.classList.toggle("is-active", isBelow);
      layerBtn.title = game.i18n.localize(
        isBelow ? "CLUEBOOK.BoardInk.LayerBelow" : "CLUEBOOK.BoardInk.LayerAbove"
      );
    }
  }

  toggleLayer() {
    if (!BoardInkService.canUserDraw(this.workspaceId).allowed) return;
    this.uiState.layer = this.uiState.layer === "below" ? "above" : "below";
    this._syncLayerUI();
    BoardInkService.emitLayer(this.workspaceId, this.uiState.layer);
    this._markDirtyAndScheduleSave();
  }

  _syncToolbarUI() {
    if (!this.visBtn) return;
    this.visBtn.classList.toggle("is-muted", !this.uiState.visible);
    const icon = this.visBtn.querySelector("i");
    if (icon) {
      icon.className = this.uiState.visible ? "fas fa-eye" : "fas fa-eye-slash";
    }

    if (!this.toolbar) return;
    this.toolbar.querySelectorAll(".cb-ink-tool-btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.tool === this.uiState.tool);
    });
    this.toolbar.querySelectorAll(".cb-ink-swatch").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.color?.toLowerCase() === this.uiState.color?.toLowerCase());
    });
    const customColor = this.toolbar.querySelector(".cb-ink-color-custom");
    if (customColor && this.uiState.color) customColor.value = this.uiState.color;
    this.toolbar.querySelectorAll(".cb-ink-size-btn").forEach((b) => {
      b.classList.toggle("is-active", Number(b.dataset.size) === Number(this.uiState.size));
    });
    this._syncCanvasInteractionMode();
  }

  _bindUIEvents(signal) {
    this.toggleBtn?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const perm = BoardInkService.canUserDraw(this.workspaceId);
      if (!perm.allowed) {
        if (perm.reason === "gmOffline") {
          ui.notifications.warn(game.i18n.localize("CLUEBOOK.BoardInk.GmOfflineHint"));
        } else {
          ui.notifications.warn(game.i18n.localize("CLUEBOOK.AppActions.ReadOnlyBoard"));
        }
        return;
      }
      this.uiState.active = !this.uiState.active;
      if (this.uiState.active && !this.uiState.visible) {
        this.uiState.visible = true;
      }
      if (!this.uiState.active) {
        this.selectedIds.clear();
        this._clearActiveInteractions();
      }
      this._refreshPermissionUI();
      this._syncToolbarUI();
      this.scheduleRender();
    }, { signal });

    this.visBtn?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.uiState.visible = !this.uiState.visible;
      if (!this.uiState.visible && this.uiState.active) {
        this.uiState.active = false;
        this.selectedIds.clear();
        this._clearActiveInteractions();
        this._refreshPermissionUI();
      }
      this._syncToolbarUI();
      this.scheduleRender();
    }, { signal });

    if (!this.toolbar) return;

    this.moreMenu = this.toolbar.querySelector(".cb-ink-more-menu");
    this.clearBtn = this.toolbar.querySelector(".cb-ink-clear-btn");
    const canClearAll = WorkspaceRepository.isBoardCreator(this.workspaceId, game.user);
    const moreWrap = this.toolbar.querySelector(".cb-ink-more-wrap");
    if (moreWrap) moreWrap.style.display = canClearAll ? "inline-flex" : "none";

    // Prevent board drag/context menu from triggering on toolbar clicks
    this.toolbar.addEventListener("mousedown", (ev) => ev.stopPropagation(), { signal });
    this.toolbar.addEventListener("pointerdown", (ev) => ev.stopPropagation(), { signal });

    const closeMoreMenu = () => {
      if (this.moreMenu) this.moreMenu.style.display = "none";
    };

    this.toolbar.querySelector(".cb-ink-more-btn")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!this.moreMenu) return;
      const isOpen = this.moreMenu.style.display === "flex";
      this.moreMenu.style.display = isOpen ? "none" : "flex";
    }, { signal });

    document.addEventListener("click", (ev) => {
      if (this.moreMenu && !ev.target.closest(".cb-ink-more-wrap")) {
        closeMoreMenu();
      }
    }, { signal });

    this.toolbar.querySelectorAll(".cb-ink-tool-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.uiState.tool = btn.dataset.tool || "pen";
        if (this.uiState.tool !== "select") this.selectedIds.clear();
        this._eraserCursor = null;
        this._syncToolbarUI();
        this.scheduleRender();
      }, { signal });
    });

    const customColor = this.toolbar.querySelector(".cb-ink-color-custom");
    this.toolbar.querySelectorAll(".cb-ink-swatch").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextColor = btn.dataset.color || "#f8fafc";
        this.uiState.color = nextColor;
        this.uiState.userPickedColor = true;
        if (customColor) customColor.value = nextColor;
        if (this.selectedIds.size > 0 && BoardInkService.canUserDraw(this.workspaceId).allowed) {
          this.recolorSelected(nextColor);
        }
        this._syncToolbarUI();
      }, { signal });
    });
    customColor?.addEventListener("input", () => {
      const nextColor = customColor.value || "#f8fafc";
      this.uiState.color = nextColor;
      this.uiState.userPickedColor = true;
      if (this.selectedIds.size > 0 && BoardInkService.canUserDraw(this.workspaceId).allowed) {
        if (!this._customColorPrev) {
          this._customColorPrev = this.strokes
            .filter(s => this.selectedIds.has(s.id))
            .map(s => ({ id: s.id, prevColor: s.color || "#f8fafc" }));
        }
        for (const s of this.strokes) {
          if (this.selectedIds.has(s.id)) s.color = nextColor;
        }
        this.scheduleRender();
      }
      this._syncToolbarUI();
    }, { signal });
    customColor?.addEventListener("change", () => {
      const nextColor = customColor.value || "#f8fafc";
      if (this._customColorPrev?.length) {
        const prev = this._customColorPrev.filter(e => e.prevColor !== nextColor);
        this._customColorPrev = null;
        if (prev.length > 0) {
          this._pushUndo({ type: "recolor", prev });
          BoardInkService.emitRecolor(this.workspaceId, prev.map(p => p.id), nextColor);
          this._markDirtyAndScheduleSave();
        }
      }
    }, { signal });

    this.toolbar.querySelector(".cb-ink-layer-btn")?.addEventListener("click", () => {
      this.toggleLayer();
    }, { signal });

    this.toolbar.querySelectorAll(".cb-ink-size-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.uiState.size = Number(btn.dataset.size) || 4;
        this._syncToolbarUI();
      }, { signal });
    });

    this.toolbar.querySelector(".cb-ink-undo-btn")?.addEventListener("click", () => {
      this.undo();
    }, { signal });

    this.toolbar.querySelector(".cb-ink-clear-btn")?.addEventListener("click", async () => {
      closeMoreMenu();
      await this.clearAll();
    }, { signal });

    this.toolbar.querySelector(".cb-ink-close-btn")?.addEventListener("click", () => {
      closeMoreMenu();
      this.uiState.active = false;
      this.selectedIds.clear();
      this._clearActiveInteractions();
      this._refreshPermissionUI();
      this.scheduleRender();
    }, { signal });
  }

  _bindCanvasEvents(signal) {
    if (!this.canvas) return;

    this.canvas.addEventListener("pointerdown", (ev) => {
      if (!this.uiState.active) return;
      // Only handle primary LMB; let MMB/RMB pass through for panning!
      if (ev.button !== 0) return;

      const perm = BoardInkService.canUserDraw(this.workspaceId);
      if (!perm.allowed) {
        this._refreshPermissionUI();
        if (perm.reason === "gmOffline") {
          ui.notifications.warn(game.i18n.localize("CLUEBOOK.BoardInk.GmOfflineHint"));
        }
        return;
      }

      ev.preventDefault();
      ev.stopPropagation();

      try { this.canvas.setPointerCapture(ev.pointerId); } catch (_) {}

      const pt = this._screenToWorld(ev);
      const tool = this.uiState.tool;
      this._setBoardInteracting(true);

      if (tool === "select") {
        this._startSelectOrMove(ev, pt);
      } else if (tool === "eraser") {
        this._activeErase = { pointerId: ev.pointerId, removed: [] };
        this._eraserCursor = pt;
        this._eraseAt(pt);
        this.scheduleRender();
      } else {
        const isHighlighter = tool === "highlighter";
        const effTool = isHighlighter
          ? "highlighter"
          : ((tool === "line" || ev.shiftKey) ? "line" : "pen");
        const effSize = isHighlighter ? Math.round(this.uiState.size * 3.2) : this.uiState.size;
        this._activeDraw = {
          pointerId: ev.pointerId,
          strokeId: foundry.utils.randomID(),
          baseTool: tool,
          tool: effTool,
          color: this.uiState.color,
          size: effSize,
          startPoint: pt,
          lastPoint: pt,
          shiftHeld: Boolean(ev.shiftKey),
          rawPoints: [pt],
          previewPoints: [pt]
        };
        this._lastChunkAt = 0;
        this.scheduleRender();
      }
    }, { signal });

    // Prevent LMB mousedown from initiating board lasso underneath
    this.canvas.addEventListener("mousedown", (ev) => {
      if (this.uiState.active && ev.button === 0) {
        ev.stopPropagation();
      }
    }, { signal });

    this.canvas.addEventListener("pointermove", (ev) => {
      const pt = this._screenToWorld(ev);
      if (this.uiState.active && this.uiState.tool === "eraser") {
        this._eraserCursor = pt;
        if (!this._activeErase) this.scheduleRender();
      }

      if (this._activeDraw && ev.pointerId === this._activeDraw.pointerId) {
        this._updateDrawPoint(pt, Boolean(ev.shiftKey));
      } else if (this._activeErase && ev.pointerId === this._activeErase.pointerId) {
        this._eraseAt(pt);
        this.scheduleRender();
      } else if (this._activeSelect && ev.pointerId === this._activeSelect.pointerId) {
        this._updateSelectOrMove(pt);
      }
    }, { signal });

    const finishPointer = (ev) => {
      if (this._activeDraw && ev.pointerId === this._activeDraw.pointerId) {
        this._finishDraw(ev);
      } else if (this._activeErase && ev.pointerId === this._activeErase.pointerId) {
        this._finishErase(ev);
      } else if (this._activeSelect && ev.pointerId === this._activeSelect.pointerId) {
        this._finishSelectOrMove(ev);
      }
    };

    this.canvas.addEventListener("pointerup", finishPointer, { signal });
    this.canvas.addEventListener("pointercancel", finishPointer, { signal });
    this.canvas.addEventListener("pointerleave", () => {
      if (this._eraserCursor && !this._activeErase) {
        this._eraserCursor = null;
        this.scheduleRender();
      }
    }, { signal });
  }

  isDrawModeActive() {
    return Boolean(this.uiState?.active);
  }

  isVisible() {
    return Boolean(this.uiState?.visible);
  }

  getAllBounds() {
    if (!this.uiState?.visible || this.strokes.length === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of this.strokes) {
      const b = s.bounds || BoardInkService.computeStrokeBounds(s.points, s.size);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  }

  copySelected() {
    if (this.selectedIds.size === 0) return 0;
    const copied = this.strokes
      .filter(s => this.selectedIds.has(s.id))
      .map(s => ({
        userId: s.userId,
        tool: s.tool,
        color: s.color,
        size: s.size,
        points: s.points.map(([x, y]) => [x, y])
      }));
    if (copied.length === 0) return 0;
    const bounds = this._getSelectionBounds();
    BoardInkController.#clipboard = {
      strokes: copied,
      bounds,
      sourceWsId: this.workspaceId,
      pasteCount: 0
    };
    ui.notifications.info(game.i18n.format("CLUEBOOK.BoardInk.CopiedToast", { count: copied.length }));
    return copied.length;
  }

  pasteClipboard({ worldPoint = null } = {}) {
    const clip = BoardInkController.#clipboard;
    if (!clip?.strokes?.length) return 0;
    if (!BoardInkService.canUserDraw(this.workspaceId).allowed) return 0;
    if (this.strokes.length >= BoardInkService.MAX_STROKES) {
      ui.notifications.warn(game.i18n.localize("CLUEBOOK.BoardInk.LimitReached"));
      return 0;
    }

    const cb = clip.bounds || { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    const cx = (cb.minX + cb.maxX) / 2;
    const cy = (cb.minY + cb.maxY) / 2;
    let dx = 0;
    let dy = 0;

    if (worldPoint && Number.isFinite(worldPoint[0]) && Number.isFinite(worldPoint[1])) {
      dx = Math.round(worldPoint[0] - cx);
      dy = Math.round(worldPoint[1] - cy);
    } else {
      const { zoom } = this.camera;
      const { originX, originY } = this._getTransformOrigin();
      const dpr = window.devicePixelRatio || 1;
      const cw = this.canvas ? this.canvas.width / dpr : 800;
      const ch = this.canvas ? this.canvas.height / dpr : 600;
      const vMinX = -originX / zoom;
      const vMinY = -originY / zoom;
      const vMaxX = (cw - originX) / zoom;
      const vMaxY = (ch - originY) / zoom;
      const overlapsView = clip.sourceWsId === this.workspaceId
        && cb.maxX >= vMinX && cb.minX <= vMaxX && cb.maxY >= vMinY && cb.minY <= vMaxY;

      if (overlapsView) {
        clip.pasteCount += 1;
        dx = 24 * clip.pasteCount;
        dy = 24 * clip.pasteCount;
      } else {
        dx = Math.round((vMinX + vMaxX) / 2 - cx);
        dy = Math.round((vMinY + vMaxY) / 2 - cy);
        clip.pasteCount = 0;
      }
    }

    const created = [];
    const avail = BoardInkService.MAX_STROKES - this.strokes.length;
    for (let i = 0; i < Math.min(clip.strokes.length, avail); i++) {
      const src = clip.strokes[i];
      const pts = src.points.map(([x, y]) => [x + dx, y + dy]);
      const st = {
        id: foundry.utils.randomID(),
        userId: game.user?.id || "",
        tool: src.tool,
        color: src.color,
        size: src.size,
        points: pts,
        bounds: BoardInkService.computeStrokeBounds(pts, src.size),
        _path2d: null
      };
      this.strokes.push(st);
      created.push(st);
      BoardInkService.emitAdd(this.workspaceId, st);
    }

    if (created.length > 0) {
      this.selectedIds = new Set(created.map(s => s.id));
      if (!this.uiState.visible) {
        this.uiState.visible = true;
        this._syncToolbarUI();
      }
      this._pushUndo({ type: "addBatch", strokes: created });
      this._markDirtyAndScheduleSave();
      this.scheduleRender();
    }
    return created.length;
  }

  hasSelection() {
    return this.selectedIds.size > 0;
  }

  deleteSelected() {
    if (!BoardInkService.canUserDraw(this.workspaceId).allowed) return;
    this._deleteSelected();
  }

  async confirmDeleteSelected() {
    if (this._confirmingDelete || this.selectedIds.size === 0) return;
    if (!BoardInkService.canUserDraw(this.workspaceId).allowed) return;
    this._confirmingDelete = true;
    try {
      const confirmed = await foundry.applications.api.DialogV2.confirm({
        classes: ["cluebook-window"],
        window: {
          title: game.i18n.localize("CLUEBOOK.BoardInk.DeleteSelectedTitle"),
          icon: "fas fa-trash-alt"
        },
        content: `<p>${game.i18n.format("CLUEBOOK.BoardInk.DeleteSelectedConfirm", { count: this.selectedIds.size })}</p>`,
        render: (ev, dialog) => {
          const el = dialog?.element || ev?.target?.element;
          if (el) ThemeService.applyToElement(el, this.workspaceId);
        },
        rejectClose: false
      });
      if (confirmed) {
        this._deleteSelected();
      }
    } finally {
      this._confirmingDelete = false;
    }
  }

  isPointInSelection(ev) {
    if (this.selectedIds.size === 0 || !this.canvas) return false;
    const pt = this._screenToWorld(ev);
    const selBox = this._getSelectionBounds();
    const pad = 10 / Math.max(0.2, this.camera.zoom);
    if (selBox && pt[0] >= selBox.minX - pad && pt[0] <= selBox.maxX + pad
      && pt[1] >= selBox.minY - pad && pt[1] <= selBox.maxY + pad) {
      return true;
    }
    const tol = 8 / Math.max(0.2, this.camera.zoom);
    for (const s of this.strokes) {
      if (this.selectedIds.has(s.id) && BoardInkService.hitTestStroke(s, pt[0], pt[1], tol)) {
        return true;
      }
    }
    return false;
  }

  recolorSelected(nextColor) {
    if (!nextColor || this.selectedIds.size === 0) return;
    if (!BoardInkService.canUserDraw(this.workspaceId).allowed) return;
    const prev = BoardInkService.recolorStrokes(this.strokes, this.selectedIds, nextColor);
    if (prev.length === 0) return;
    this._pushUndo({ type: "recolor", prev });
    BoardInkService.emitRecolor(this.workspaceId, prev.map(p => p.id), nextColor);
    this._markDirtyAndScheduleSave();
    this.scheduleRender();
  }

  showSelectionContextMenu(ev) {
    const existing = document.querySelector(".cb-context-menu");
    if (existing) existing.remove();

    const canEdit = BoardInkService.canUserDraw(this.workspaceId).allowed;
    const isBelow = this.uiState.layer === "below";
    const layerLabel = game.i18n.localize(isBelow ? "CLUEBOOK.BoardInk.LayerAbove" : "CLUEBOOK.BoardInk.LayerBelow");
    const count = this.selectedIds.size;

    const swatchesHTML = CTX_PALETTE.map(
      c => `<button type="button" class="cb-ink-ctx-swatch" data-color="${c}" style="--swatch-color:${c};" title="${c}"></button>`
    ).join("");

    const menu = document.createElement("div");
    menu.className = "cb-context-menu";
    const rawHTML = `
      ${canEdit ? `
        <div class="cb-ink-ctx-label">${game.i18n.localize("CLUEBOOK.BoardInk.ContextRecolor")}</div>
        <div class="cb-ink-ctx-colors">${swatchesHTML}</div>
        <div class="cb-menu-separator"></div>
        <div class="cb-menu-item" data-action="copy-ink"><i class="fas fa-copy"></i> ${game.i18n.localize("CLUEBOOK.BoardInk.ContextCopy")}</div>
        <div class="cb-menu-item" data-action="toggle-layer"><i class="fas fa-layer-group"></i> ${layerLabel}</div>
        <div class="cb-menu-item danger" data-action="delete-ink"><i class="fas fa-trash"></i> ${game.i18n.format("CLUEBOOK.BoardInk.ContextDeleteSelected", { count })}</div>
        <div class="cb-menu-separator"></div>
      ` : ""}
      <div class="cb-menu-item" data-action="deselect-ink"><i class="fas fa-times"></i> ${game.i18n.localize("CLUEBOOK.BoardInk.ContextDeselect")}</div>
    `;
    menu.replaceChildren(...new DOMParser().parseFromString(rawHTML, "text/html").body.childNodes);
    document.body.appendChild(menu);
    ThemeService.applyToElement(menu, this.workspaceId);

    const rect = menu.getBoundingClientRect();
    let left = ev.clientX;
    let top = ev.clientY;
    if (left + rect.width > window.innerWidth) left = window.innerWidth - rect.width - 8;
    if (top + rect.height > window.innerHeight) top = window.innerHeight - rect.height - 8;
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;

    const closeMenu = () => {
      menu.remove();
      document.removeEventListener("mousedown", onOutside);
    };
    const onOutside = (e) => {
      if (!menu.contains(e.target)) closeMenu();
    };
    setTimeout(() => document.addEventListener("mousedown", onOutside), 0);

    menu.querySelectorAll(".cb-ink-ctx-swatch").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.recolorSelected(btn.dataset.color);
        closeMenu();
      });
    });

    menu.querySelector('[data-action="copy-ink"]')?.addEventListener("click", () => {
      this.copySelected();
      closeMenu();
    });

    menu.querySelector('[data-action="toggle-layer"]')?.addEventListener("click", () => {
      this.toggleLayer();
      closeMenu();
    });

    menu.querySelector('[data-action="delete-ink"]')?.addEventListener("click", () => {
      this._deleteSelected();
      closeMenu();
    });

    menu.querySelector('[data-action="deselect-ink"]')?.addEventListener("click", () => {
      this.clearSelection();
      closeMenu();
    });
  }

  clearSelection() {
    if (this.selectedIds.size === 0) return;
    this.selectedIds.clear();
    this.scheduleRender();
  }

  beginLasso(additive = false) {
    if (!this.uiState?.visible || BoardInkService.canUserDraw(this.workspaceId).reason === "disabled") {
      this._lassoBaseIds = null;
      return;
    }
    this._lassoBaseIds = additive ? new Set(this.selectedIds) : new Set();
    if (!additive) {
      this.selectedIds.clear();
      this.scheduleRender();
    }
  }

  updateLassoRect(rect) {
    if (!this.uiState?.visible || !rect || BoardInkService.canUserDraw(this.workspaceId).reason === "disabled") return 0;
    const next = new Set(this._lassoBaseIds || []);
    for (let i = 0; i < this.strokes.length; i++) {
      const s = this.strokes[i];
      if (BoardInkService.strokeIntersectsRect(s, rect)) {
        next.add(s.id);
      }
    }
    this.selectedIds = next;
    this.scheduleRender();
    return this.selectedIds.size;
  }

  endLasso() {
    this._lassoBaseIds = null;
    this.scheduleRender();
  }

  beginExternalMove() {
    if (this.selectedIds.size === 0 || !BoardInkService.canUserDraw(this.workspaceId).allowed) {
      this._extMove = null;
      return;
    }
    this._extMove = { lastDx: 0, lastDy: 0, totalDx: 0, totalDy: 0 };
  }

  updateExternalMove(totalDx, totalDy) {
    if (!this._extMove || this.selectedIds.size === 0) return;
    const rdx = Math.round(Number(totalDx) || 0);
    const rdy = Math.round(Number(totalDy) || 0);
    const stepX = rdx - this._extMove.lastDx;
    const stepY = rdy - this._extMove.lastDy;
    if (!stepX && !stepY) return;
    BoardInkService.translateStrokes(this.strokes, this.selectedIds, stepX, stepY);
    this._extMove.lastDx = rdx;
    this._extMove.lastDy = rdy;
    this._extMove.totalDx = rdx;
    this._extMove.totalDy = rdy;
    this.scheduleRender();
  }

  commitExternalMove() {
    if (!this._extMove) return;
    const { totalDx, totalDy } = this._extMove;
    this._extMove = null;
    if ((totalDx || totalDy) && this.selectedIds.size > 0) {
      const ids = Array.from(this.selectedIds);
      this._pushUndo({ type: "move", ids, dx: totalDx, dy: totalDy });
      BoardInkService.emitMove(this.workspaceId, ids, totalDx, totalDy);
      this._markDirtyAndScheduleSave();
    }
  }

  _getTransformOrigin() {
    if (this.entriesList && this.canvas) {
      const eRect = this.entriesList.getBoundingClientRect();
      const cRect = this.canvas.getBoundingClientRect();
      return {
        originX: eRect.left - cRect.left,
        originY: eRect.top - cRect.top
      };
    }
    return {
      originX: this.camera.panX,
      originY: this.camera.panY
    };
  }

  _bindKeyboardEvents(signal) {
    const isAppActiveOrHovered = () => this.uiState.active || Boolean(
      this.app?.rendered && this.app?.element && (
        document.activeElement === this.app.element ||
        this.app.element.contains(document.activeElement) ||
        this.app.element.matches(":hover") ||
        this.app._isAppWindowActive
      )
    );

    window.addEventListener("keydown", (ev) => {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT" || document.activeElement?.isContentEditable) return;

      const isCopyKey = ev.code === "KeyC" || ev.key.toLowerCase() === "c" || ev.key.toLowerCase() === "с";
      if ((ev.ctrlKey || ev.metaKey) && isCopyKey && this.selectedIds.size > 0 && isAppActiveOrHovered()) {
        if (this.uiState.active || !this.app?.state?.selectedEntries?.size) {
          ev.preventDefault();
          ev.stopPropagation();
          this.copySelected();
          return;
        }
      }

      if ((ev.key === "Delete" || ev.key === "Backspace") && this.selectedIds.size > 0 && isAppActiveOrHovered()) {
        if (this.uiState.active || !this.app?.state?.selectedEntries?.size) {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          this.confirmDeleteSelected();
          return;
        }
      }

      if (!this.uiState.active) return;

      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        if (this.moreMenu && this.moreMenu.style.display === "flex") {
          this.moreMenu.style.display = "none";
        } else if (this.selectedIds.size > 0) {
          this.selectedIds.clear();
        } else {
          this.uiState.active = false;
          this._clearActiveInteractions();
          this._refreshPermissionUI();
        }
        this.scheduleRender();
      } else if (ev.key === "Shift" && this._activeDraw) {
        this._updateDrawPoint(this._activeDraw.lastPoint, true);
      }
    }, { signal, capture: true });

    window.addEventListener("paste", (ev) => {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT" || document.activeElement?.isContentEditable) return;
      if (!BoardInkController.hasClipboard() || !isAppActiveOrHovered()) return;
      const items = ev.clipboardData?.items;
      if (items) {
        for (const item of items) {
          if (item.type?.startsWith("image/")) return;
        }
      }
      if (!BoardInkService.canUserDraw(this.workspaceId).allowed) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.pasteClipboard();
    }, { signal, capture: true });

    window.addEventListener("keyup", (ev) => {
      if (ev.key === "Shift" && this._activeDraw) {
        this._updateDrawPoint(this._activeDraw.lastPoint, false);
      }
    }, { signal });
  }

  _screenToWorld(ev) {
    if (this.entriesList) {
      const rect = this.entriesList.getBoundingClientRect();
      return [
        Math.round((ev.clientX - rect.left) / this.camera.zoom),
        Math.round((ev.clientY - rect.top) / this.camera.zoom)
      ];
    }
    const rect = this.canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    return [
      Math.round((sx - this.camera.panX) / this.camera.zoom),
      Math.round((sy - this.camera.panY) / this.camera.zoom)
    ];
  }

  _updateDrawPoint(pt, shiftKey) {
    const d = this._activeDraw;
    if (!d) return;
    d.lastPoint = pt;
    d.shiftHeld = shiftKey;
    const isStraight = d.baseTool === "line" || shiftKey;
    d.tool = d.baseTool === "highlighter" ? "highlighter" : (isStraight ? "line" : "pen");

    if (isStraight) {
      const snap15 = d.baseTool === "line" && shiftKey;
      d.previewPoints = [d.startPoint, BoardInkService.snapLineEnd(d.startPoint, pt, snap15)];
    } else {
      const prev = d.rawPoints[d.rawPoints.length - 1];
      if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) >= 1.2 / Math.max(0.25, this.camera.zoom)) {
        d.rawPoints.push(pt);
      }
      d.previewPoints = d.rawPoints;
    }

    this.scheduleRender();

    const now = performance.now();
    if (now - this._lastChunkAt >= CHUNK_THROTTLE_MS) {
      this._lastChunkAt = now;
      BoardInkService.emitChunk(this.workspaceId, {
        strokeId: d.strokeId,
        userId: game.user?.id,
        userName: game.user?.name || "",
        userColor: game.user?.color?.css || game.user?.color || d.color,
        tool: d.tool,
        color: d.color,
        size: d.size,
        points: isStraight ? d.previewPoints : BoardInkService.simplifyPoints(d.previewPoints, 0.9)
      });
    }
  }

  _finishDraw(ev) {
    const d = this._activeDraw;
    this._activeDraw = null;
    this._setBoardInteracting(false);
    try { this.canvas?.releasePointerCapture(ev.pointerId); } catch (_) {}

    if (this.strokes.length >= BoardInkService.MAX_STROKES) {
      ui.notifications.warn(game.i18n.localize("CLUEBOOK.BoardInk.LimitReached"));
      this.scheduleRender();
      return;
    }

    const isStraight = d.baseTool === "line" || d.shiftHeld;
    const finalPoints = isStraight
      ? (d.previewPoints.length >= 2 ? [d.previewPoints[0], d.previewPoints[1]] : [d.startPoint])
      : BoardInkService.simplifyPoints(d.rawPoints, 0.9);

    const stroke = {
      id: d.strokeId,
      userId: game.user?.id || "",
      tool: d.tool,
      color: d.color,
      size: d.size,
      points: finalPoints,
      bounds: BoardInkService.computeStrokeBounds(finalPoints, d.size),
      _path2d: null
    };

    this.strokes.push(stroke);
    this._pushUndo({ type: "add", stroke });
    BoardInkService.emitAdd(this.workspaceId, stroke);
    this._markDirtyAndScheduleSave();
    this.scheduleRender();
  }

  _eraseAt(pt) {
    const radius = Math.max(8, this.uiState.size * 2.5) / Math.max(0.2, this.camera.zoom);
    const remaining = [];
    for (let i = 0; i < this.strokes.length; i++) {
      const s = this.strokes[i];
      if (BoardInkService.hitTestStroke(s, pt[0], pt[1], radius)) {
        this._activeErase.removed.push(s);
        this.selectedIds.delete(s.id);
      } else {
        remaining.push(s);
      }
    }
    if (remaining.length !== this.strokes.length) {
      this.strokes = remaining;
    }
  }

  _finishErase(ev) {
    const e = this._activeErase;
    this._activeErase = null;
    this._setBoardInteracting(false);
    try { this.canvas?.releasePointerCapture(ev.pointerId); } catch (_) {}

    if (e.removed.length > 0) {
      this._pushUndo({ type: "erase", strokes: e.removed });
      BoardInkService.emitErase(this.workspaceId, e.removed.map(s => s.id));
      this._markDirtyAndScheduleSave();
    }
    this.scheduleRender();
  }

  _getSelectionBounds() {
    if (this.selectedIds.size === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of this.strokes) {
      if (!this.selectedIds.has(s.id)) continue;
      const b = s.bounds || BoardInkService.computeStrokeBounds(s.points, s.size);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    if (!Number.isFinite(minX)) return null;
    return { minX, minY, maxX, maxY };
  }

  _startSelectOrMove(ev, pt) {
    const selBox = this._getSelectionBounds();
    const pad = 8 / Math.max(0.2, this.camera.zoom);
    const inSelBox = selBox
      && pt[0] >= selBox.minX - pad && pt[0] <= selBox.maxX + pad
      && pt[1] >= selBox.minY - pad && pt[1] <= selBox.maxY + pad;

    if (inSelBox) {
      this._activeSelect = {
        mode: "move",
        pointerId: ev.pointerId,
        startPt: pt,
        lastPt: pt,
        totalDx: 0,
        totalDy: 0
      };
      return;
    }

    // Check direct click on a stroke
    const hitTol = 8 / Math.max(0.2, this.camera.zoom);
    let hit = null;
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      if (BoardInkService.hitTestStroke(this.strokes[i], pt[0], pt[1], hitTol)) {
        hit = this.strokes[i];
        break;
      }
    }

    if (hit) {
      if (!ev.shiftKey && !this.selectedIds.has(hit.id)) {
        this.selectedIds.clear();
      }
      this.selectedIds.add(hit.id);
      this._activeSelect = {
        mode: "move",
        pointerId: ev.pointerId,
        startPt: pt,
        lastPt: pt,
        totalDx: 0,
        totalDy: 0
      };
      this.scheduleRender();
      return;
    }

    if (!ev.shiftKey) this.selectedIds.clear();
    this._activeSelect = {
      mode: "marquee",
      pointerId: ev.pointerId,
      additive: Boolean(ev.shiftKey),
      startPt: pt,
      endPt: pt
    };
    this.scheduleRender();
  }

  _updateSelectOrMove(pt) {
    const sel = this._activeSelect;
    if (!sel) return;
    if (sel.mode === "move") {
      const dx = pt[0] - sel.lastPt[0];
      const dy = pt[1] - sel.lastPt[1];
      if (dx || dy) {
        BoardInkService.translateStrokes(this.strokes, this.selectedIds, dx, dy);
        sel.lastPt = pt;
        sel.totalDx += dx;
        sel.totalDy += dy;
        this.scheduleRender();
      }
    } else {
      sel.endPt = pt;
      this.scheduleRender();
    }
  }

  _finishSelectOrMove(ev) {
    const sel = this._activeSelect;
    this._activeSelect = null;
    this._setBoardInteracting(false);
    try { this.canvas?.releasePointerCapture(ev.pointerId); } catch (_) {}

    if (sel.mode === "move") {
      if (sel.totalDx || sel.totalDy) {
        const ids = Array.from(this.selectedIds);
        this._pushUndo({ type: "move", ids, dx: sel.totalDx, dy: sel.totalDy });
        BoardInkService.emitMove(this.workspaceId, ids, sel.totalDx, sel.totalDy);
        this._markDirtyAndScheduleSave();
      }
    } else {
      const rect = {
        minX: Math.min(sel.startPt[0], sel.endPt[0]),
        minY: Math.min(sel.startPt[1], sel.endPt[1]),
        maxX: Math.max(sel.startPt[0], sel.endPt[0]),
        maxY: Math.max(sel.startPt[1], sel.endPt[1])
      };
      if (rect.maxX - rect.minX >= 3 || rect.maxY - rect.minY >= 3) {
        for (const s of this.strokes) {
          if (BoardInkService.strokeIntersectsRect(s, rect)) {
            this.selectedIds.add(s.id);
          }
        }
      }
    }
    this.scheduleRender();
  }

  _deleteSelected() {
    if (this.selectedIds.size === 0) return;
    const removed = [];
    this.strokes = this.strokes.filter((s) => {
      if (this.selectedIds.has(s.id)) {
        removed.push(s);
        return false;
      }
      return true;
    });
    this.selectedIds.clear();
    if (removed.length > 0) {
      this._pushUndo({ type: "erase", strokes: removed });
      BoardInkService.emitErase(this.workspaceId, removed.map(s => s.id));
      this._markDirtyAndScheduleSave();
    }
    this.scheduleRender();
  }

  _pushUndo(action) {
    this.undoStack.push(action);
    if (this.undoStack.length > MAX_UNDO_STEPS) {
      this.undoStack.shift();
    }
  }

  undo() {
    if (this.undoStack.length === 0) return;
    const act = this.undoStack.pop();
    if (act.type === "add") {
      const idx = this.strokes.findIndex(s => s.id === act.stroke.id);
      if (idx !== -1) this.strokes.splice(idx, 1);
      this.selectedIds.delete(act.stroke.id);
      BoardInkService.emitErase(this.workspaceId, [act.stroke.id]);
    } else if (act.type === "addBatch") {
      const rmSet = new Set(act.strokes.map(s => s.id));
      this.strokes = this.strokes.filter(s => !rmSet.has(s.id));
      rmSet.forEach(id => this.selectedIds.delete(id));
      BoardInkService.emitErase(this.workspaceId, Array.from(rmSet));
    } else if (act.type === "erase") {
      const known = new Set(this.strokes.map(s => s.id));
      for (const s of act.strokes) {
        if (!known.has(s.id)) {
          this.strokes.push(s);
          BoardInkService.emitAdd(this.workspaceId, s);
        }
      }
    } else if (act.type === "move") {
      const idSet = new Set(act.ids);
      BoardInkService.translateStrokes(this.strokes, idSet, -act.dx, -act.dy);
      BoardInkService.emitMove(this.workspaceId, act.ids, -act.dx, -act.dy);
    } else if (act.type === "recolor") {
      const byColor = new Map();
      for (const entry of act.prev) {
        const s = this.strokes.find(st => st.id === entry.id);
        if (s) {
          s.color = entry.prevColor;
          if (!byColor.has(entry.prevColor)) byColor.set(entry.prevColor, []);
          byColor.get(entry.prevColor).push(entry.id);
        }
      }
      for (const [col, ids] of byColor.entries()) {
        BoardInkService.emitRecolor(this.workspaceId, ids, col);
      }
    } else if (act.type === "clear") {
      this.strokes = act.strokes;
      for (const s of act.strokes) {
        BoardInkService.emitAdd(this.workspaceId, s);
      }
    }
    this._markDirtyAndScheduleSave();
    this.scheduleRender();
  }

  async clearAll() {
    if (this.strokes.length === 0) return;
    if (!WorkspaceRepository.isBoardCreator(this.workspaceId, game.user)) return;
    const confirmed = await foundry.applications.api.DialogV2.confirm({
      classes: ["cluebook-window"],
      window: { title: game.i18n.localize("CLUEBOOK.BoardInk.ClearTitle"), icon: "fas fa-trash-alt" },
      content: `<p>${game.i18n.format("CLUEBOOK.BoardInk.ClearConfirmCount", { count: this.strokes.length })}</p>`,
      render: (ev, dialog) => {
        const el = dialog?.element || ev?.target?.element;
        if (el) ThemeService.applyToElement(el, this.workspaceId);
      },
      rejectClose: false
    });
    if (!confirmed) return;

    this._pushUndo({ type: "clear", strokes: [...this.strokes] });
    this.strokes = [];
    this.selectedIds.clear();
    BoardInkService.emitClear(this.workspaceId);
    this._markDirtyAndScheduleSave();
    this.scheduleRender();
  }

  _buildPath2D(stroke) {
    if (typeof Path2D === "undefined") return null;
    const p = new Path2D();
    const pts = stroke.points;
    if (!pts?.length) return p;

    if (pts.length === 1) {
      p.arc(pts[0][0], pts[0][1], Math.max(0.5, (stroke.size || 4) / 2), 0, Math.PI * 2);
    } else if (stroke.tool === "line" || pts.length === 2) {
      p.moveTo(pts[0][0], pts[0][1]);
      p.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
    } else {
      p.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length - 1; i++) {
        const prev = pts[i - 1];
        const curr = pts[i];
        const next = pts[i + 1];
        const v1x = curr[0] - prev[0];
        const v1y = curr[1] - prev[1];
        const v2x = next[0] - curr[0];
        const v2y = next[1] - curr[1];
        const len1 = Math.hypot(v1x, v1y);
        const len2 = Math.hypot(v2x, v2y);
        const cosTheta = (len1 > 0 && len2 > 0) ? ((v1x * v2x + v1y * v2y) / (len1 * len2)) : 1;

        if (cosTheta < 0.5) {
          // Sharp corner (>60° turn): keep vertex crisp for letters (A, M, Z) and arrows
          p.lineTo(curr[0], curr[1]);
        } else {
          const midX = (curr[0] + next[0]) / 2;
          const midY = (curr[1] + next[1]) / 2;
          p.quadraticCurveTo(curr[0], curr[1], midX, midY);
        }
      }
      const last = pts[pts.length - 1];
      p.lineTo(last[0], last[1]);
    }
    return p;
  }

  _drawStroke(ctx, stroke, isSelected = false) {
    if (!stroke?.points?.length) return;
    if (!stroke._path2d && typeof Path2D !== "undefined") {
      stroke._path2d = this._buildPath2D(stroke);
    }
    const path = stroke._path2d;
    const size = Math.max(1, Number(stroke.size) || 4);

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (stroke.tool === "highlighter") {
      ctx.globalAlpha = 0.32;
    }

    if (isSelected && path) {
      ctx.save();
      ctx.strokeStyle = "rgba(56, 189, 248, 0.55)";
      ctx.lineWidth = size + 6 / Math.max(0.25, this.camera.zoom);
      if (stroke.points.length === 1) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.55)";
        ctx.fill(path);
      } else {
        ctx.stroke(path);
      }
      ctx.restore();
    }

    if (stroke.points.length === 1) {
      ctx.fillStyle = stroke.color || "#f8fafc";
      if (path) {
        ctx.fill(path);
      } else {
        ctx.beginPath();
        ctx.arc(stroke.points[0][0], stroke.points[0][1], size / 2, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      ctx.strokeStyle = stroke.color || "#f8fafc";
      ctx.lineWidth = size;
      if (path) {
        ctx.stroke(path);
      } else {
        ctx.beginPath();
        ctx.moveTo(stroke.points[0][0], stroke.points[0][1]);
        for (let i = 1; i < stroke.points.length; i++) {
          ctx.lineTo(stroke.points[i][0], stroke.points[i][1]);
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  scheduleRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this.render();
    });
  }

  _syncEmptyState() {
    const emptyEl = this.boardEl?.querySelector(".cb-empty-state-wrapper");
    if (!emptyEl) return;
    const hasVisibleInk = Boolean(this.uiState?.visible && (this.strokes.length > 0 || this._activeDraw));
    emptyEl.classList.toggle("is-ink-hidden", hasVisibleInk);
  }

  render() {
    const ctx = this.ctx;
    const canvas = this.canvas;
    if (!ctx || !canvas) return;
    this._syncEmptyState();

    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.width / dpr;
    const ch = canvas.height / dpr;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (!this.uiState.visible) return;

    const { zoom } = this.camera;
    const { originX, originY } = this._getTransformOrigin();
    const viewMinX = -originX / zoom - 20;
    const viewMinY = -originY / zoom - 20;
    const viewMaxX = (cw - originX) / zoom + 20;
    const viewMaxY = (ch - originY) / zoom + 20;

    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * originX, dpr * originY);

    // 1. Committed visible strokes (viewport culled)
    for (let i = 0; i < this.strokes.length; i++) {
      const s = this.strokes[i];
      const b = s.bounds || (s.bounds = BoardInkService.computeStrokeBounds(s.points, s.size));
      if (b.maxX < viewMinX || b.minX > viewMaxX || b.maxY < viewMinY || b.minY > viewMaxY) continue;
      this._drawStroke(ctx, s, this.selectedIds.has(s.id));
    }

    // 2. Remote live strokes
    const now = Date.now();
    const remoteLabels = [];
    for (const [sid, r] of this.remoteLiveStrokes.entries()) {
      if (now - r.updatedAt > REMOTE_STALE_MS) {
        this.remoteLiveStrokes.delete(sid);
        continue;
      }
      this._drawStroke(ctx, { ...r, _path2d: null }, false);
      const tip = r.points[r.points.length - 1];
      if (tip && r.userName) {
        remoteLabels.push({ x: tip[0] * zoom + originX, y: tip[1] * zoom + originY, name: r.userName, color: r.userColor });
      }
    }

    // 3. Active local drawing preview
    if (this._activeDraw) {
      this._drawStroke(ctx, {
        tool: this._activeDraw.tool,
        color: this._activeDraw.color,
        size: this._activeDraw.size,
        points: this._activeDraw.previewPoints,
        _path2d: null
      }, false);
    }

    // 4. Selection bounding box
    const selBox = this._getSelectionBounds();
    if (selBox) {
      ctx.save();
      ctx.strokeStyle = "rgba(56, 189, 248, 0.9)";
      ctx.lineWidth = 1.5 / zoom;
      ctx.setLineDash([6 / zoom, 4 / zoom]);
      ctx.strokeRect(selBox.minX - 6, selBox.minY - 6, selBox.maxX - selBox.minX + 12, selBox.maxY - selBox.minY + 12);
      ctx.restore();
    }

    // 5. Active marquee selection box
    if (this._activeSelect?.mode === "marquee") {
      const mx = Math.min(this._activeSelect.startPt[0], this._activeSelect.endPt[0]);
      const my = Math.min(this._activeSelect.startPt[1], this._activeSelect.endPt[1]);
      const mw = Math.abs(this._activeSelect.endPt[0] - this._activeSelect.startPt[0]);
      const mh = Math.abs(this._activeSelect.endPt[1] - this._activeSelect.startPt[1]);
      ctx.save();
      ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
      ctx.strokeStyle = "rgba(56, 189, 248, 0.9)";
      ctx.lineWidth = 1.5 / zoom;
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeRect(mx, my, mw, mh);
      ctx.restore();
    }

    // 6. Eraser cursor circle
    if (this._eraserCursor && this.uiState.active && this.uiState.tool === "eraser") {
      const erR = Math.max(8, this.uiState.size * 2.5) / zoom;
      ctx.save();
      ctx.strokeStyle = "rgba(255, 82, 82, 0.9)";
      ctx.lineWidth = 1.5 / zoom;
      ctx.setLineDash([4 / zoom, 4 / zoom]);
      ctx.beginPath();
      ctx.arc(this._eraserCursor[0], this._eraserCursor[1], erR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // 7. Remote author badges in screen space
    if (remoteLabels.length) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = "600 11px Inter, sans-serif";
      for (const lbl of remoteLabels) {
        const tw = ctx.measureText(lbl.name).width + 10;
        ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
        ctx.fillRect(lbl.x + 10, lbl.y - 20, tw, 17);
        ctx.fillStyle = lbl.color || "#fff";
        ctx.fillText(lbl.name, lbl.x + 15, lbl.y - 7);
      }
    }
  }

  _markDirtyAndScheduleSave() {
    this._dirty = true;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this.flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  async flushSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    if (!this._dirty || this._saving) return;
    if (!BoardInkService.canUserDraw(this.workspaceId).allowed) return;

    this._saving = true;
    this._dirty = false;
    try {
      const ok = await BoardInkService.saveStrokes(this.workspaceId, this.strokes, {
        layer: this.uiState.layer
      });
      if (ok) {
        this._lastLoadedVersion = this._currentMetaVersion();
      } else {
        this._dirty = true;
        ui.notifications?.warn?.(game.i18n.localize("CLUEBOOK.BoardInk.SaveFailedWarn"));
      }
    } finally {
      this._saving = false;
      if (this._dirty && this._abort && !this._abort.signal.aborted) {
        this._markDirtyAndScheduleSave();
      }
    }
  }

  _attachSocket() {
    if (this._socketHandler || !game.socket) return;
    this._socketHandler = (data) => {
      try {
        if (!data || data.workspaceId !== this.workspaceId) return;
        const selfId = game.user?.id;
        if (data.senderId === selfId) return;

        switch (data.action) {
          case "boardInkChunk": {
            if (!data.strokeId || !Array.isArray(data.points)) return;
            this.remoteLiveStrokes.set(data.strokeId, {
              id: data.strokeId,
              userName: data.userName || "",
              userColor: data.userColor || data.color || "#38bdf8",
              tool: data.tool || "pen",
              color: data.color || "#f8fafc",
              size: Number(data.size) || 4,
              points: data.points,
              updatedAt: Date.now()
            });
            this.scheduleRender();
            break;
          }
          case "boardInkAdd": {
            const parsed = BoardInkService.deserializeDocument({ s: [data.stroke] });
            const st = parsed[0];
            if (!st) return;
            this.remoteLiveStrokes.delete(st.id);
            if (!this.strokes.some(s => s.id === st.id)) {
              this.strokes.push(st);
            }
            this.scheduleRender();
            break;
          }
          case "boardInkErase": {
            if (!Array.isArray(data.ids) || !data.ids.length) return;
            const rmSet = new Set(data.ids);
            this.strokes = this.strokes.filter(s => !rmSet.has(s.id));
            data.ids.forEach(id => this.selectedIds.delete(id));
            this.scheduleRender();
            break;
          }
          case "boardInkMove": {
            if (!Array.isArray(data.ids) || !data.ids.length) return;
            BoardInkService.translateStrokes(this.strokes, new Set(data.ids), data.dx, data.dy);
            this.scheduleRender();
            break;
          }
          case "boardInkRecolor": {
            if (!Array.isArray(data.ids) || !data.ids.length || !data.color) return;
            BoardInkService.recolorStrokes(this.strokes, new Set(data.ids), data.color);
            this.scheduleRender();
            break;
          }
          case "boardInkLayer": {
            if (data.layer === "above" || data.layer === "below") {
              this.uiState.layer = data.layer;
              this._syncLayerUI();
            }
            break;
          }
          case "boardInkClear": {
            this.strokes = [];
            this.selectedIds.clear();
            this.remoteLiveStrokes.clear();
            this.scheduleRender();
            break;
          }
        }
      } catch (err) {
        console.error("ClueBook | BoardInkController socket handler error:", err);
      }
    };
    game.socket.on("module.ClueBook", this._socketHandler);
  }

  _attachUserConnectedHook() {
    if (typeof Hooks === "undefined") return;
    this._userConnectedHookId = Hooks.on("userConnected", () => {
      try {
        const wasActive = this.uiState.active;
        this._refreshPermissionUI();
        if (wasActive && !this.uiState.active && !game.user?.isGM && !game.users?.activeGM) {
          ui.notifications.warn(game.i18n.localize("CLUEBOOK.BoardInk.GmDisconnectedWarn"));
        }
      } catch (err) {
        console.error("ClueBook | BoardInkController userConnected error:", err);
      }
    });
  }

  _clearActiveInteractions() {
    this._activeDraw = null;
    this._activeErase = null;
    this._activeSelect = null;
    this._eraserCursor = null;
  }

  destroy() {
    // Fire-and-forget flush so unsaved ink is persisted when switching boards/closing
    if (this._dirty) {
      this.flushSave();
    }
    clearTimeout(this._saveTimer);
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._socketHandler && game.socket) {
      game.socket.off("module.ClueBook", this._socketHandler);
      this._socketHandler = null;
    }
    if (this._userConnectedHookId !== null && typeof Hooks !== "undefined") {
      Hooks.off("userConnected", this._userConnectedHookId);
      this._userConnectedHookId = null;
    }
    if (this._abort) {
      this._abort.abort();
      this._abort = null;
    }
    this._clearActiveInteractions();
  }
}
