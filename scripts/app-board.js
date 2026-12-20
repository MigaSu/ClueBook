import { ClueBookEditDialog } from "./edit-dialog.js";
import { assignDeletion, getRandomPhotoTilt, isEntryTab } from "./data-models.js";
import { WorkspaceRepository } from "./services/workspace-repository.js";
import { WorkspaceAccessService } from "./services/workspace-access-service.js";
import { ThemeService } from "./services/theme-service.js";
import { BoardInkController } from "./board-ink-controller.js";
import { BoardInkService } from "./services/board-ink-service.js";

export const ClueBookBoardMixin = (Base) => class extends Base {
  _setupBoardInteractivity(html) {
    const board = html.querySelector('.board-canvas');
    if (!board) return;
    
    const entriesList = board.querySelector('.entries-list');
    if (!entriesList) return;

    // --- Fast In-Memory Index Structures (Zero-Reflow Engine) ---
    const cardMap = new Map();       // cardId -> { id, el, tab, x, y, w, h, isPinned }
    const linkRecords = [];          // array of LinkRecords
    const linksByCard = new Map();   // cardId -> Set<LinkRecord>

    if (!this._topGalleryZIndex) this._topGalleryZIndex = 4;
    if (!this._topNoteZIndex) this._topNoteZIndex = 10;

    // 1. Index Cards & Pre-calculate Dimensions (Batched Read)
    const cardElements = board.querySelectorAll('.cluebook-entry');
    cardElements.forEach(el => {
      const id = el.dataset.entryId;
      if (!id) return;
      const x = parseInt(el.style.left) || 0;
      const y = parseInt(el.style.top) || 0;
      const w = el.offsetWidth || 300;
      const h = el.offsetHeight || 180;
      cardMap.set(id, {
        id,
        el,
        tab: el.dataset.sourceTab,
        x,
        y,
        w,
        h,
        isPinned: el.dataset.pinned === "true"
      });
    });

    // 2. Index Links & Labels (O(1) Linking Graph)
    const linkGroups = board.querySelectorAll('.board-link');
    linkGroups.forEach(g => {
      const sourceId = g.dataset.source;
      const targetId = g.dataset.target;
      if (!sourceId || !targetId) return;

      const lines = Array.from(g.querySelectorAll('line'));
      const labelEl = board.querySelector(`.board-link-label[data-source="${sourceId}"][data-target="${targetId}"]`);
      const record = { g, sourceId, targetId, lines, labelEl };
      linkRecords.push(record);

      if (!linksByCard.has(sourceId)) linksByCard.set(sourceId, new Set());
      if (!linksByCard.has(targetId)) linksByCard.set(targetId, new Set());
      linksByCard.get(sourceId).add(record);
      linksByCard.get(targetId).add(record);
    });

    // 3. Fast Line Rendering Primitives (Zero DOM Queries during animation)
    const updateLinkRecord = (record) => {
      const s = cardMap.get(record.sourceId);
      const t = cardMap.get(record.targetId);
      if (s && t) {
        const sX = Math.round(s.x + (s.w / 2));
        const sY = Math.round(s.y + (s.h / 2));
        const tX = Math.round(t.x + (t.w / 2));
        const tY = Math.round(t.y + (t.h / 2));
        if (record.g) record.g.style.display = "";
        for (let i = 0; i < record.lines.length; i++) {
          const line = record.lines[i];
          line.setAttribute('x1', sX);
          line.setAttribute('y1', sY);
          line.setAttribute('x2', tX);
          line.setAttribute('y2', tY);
          line.setAttribute('opacity', '1');
        }
        if (record.labelEl) {
          record.labelEl.style.display = "";
          record.labelEl.style.left = `${(sX + tX) / 2}px`;
          record.labelEl.style.top = `${(sY + tY) / 2}px`;
        }
      } else {
        if (record.g) record.g.style.display = "none";
        for (let i = 0; i < record.lines.length; i++) {
          record.lines[i].setAttribute('opacity', '0');
        }
        if (record.labelEl) {
          record.labelEl.style.display = "none";
        }
      }
    };

    const updateAllLines = () => {
      for (let i = 0; i < linkRecords.length; i++) {
        updateLinkRecord(linkRecords[i]);
      }
    };

    const updateLinesForCards = (cardIds) => {
      const affectedLinks = new Set();
      for (let i = 0; i < cardIds.length; i++) {
        const set = linksByCard.get(cardIds[i]);
        if (set) {
          set.forEach(l => affectedLinks.add(l));
        }
      }
      affectedLinks.forEach(updateLinkRecord);
    };

    // Initial line positioning
    updateAllLines();

    // Store references for external helper calls
    this._boardIndex = { cardMap, linkRecords, linksByCard, updateAllLines, updateLinkRecord };

    // --- Pan & Zoom State ---
    let currentZoom = 1;
    let currentPanX = 0;
    let currentPanY = 0;
    let isPanning = false;
    let panStartX = 0, panStartY = 0;
    let rAF_frame = null;
    let wheelInteractionTimeout = null;

    const activeWs = this.state.activeWorkspace || "personal";
    const cameras = game.user.getFlag("ClueBook", "boardCameras") || {};
    const savedCam = this.state.camera || cameras[activeWs] || (activeWs === "personal" ? game.user.getFlag("ClueBook", "boardCamera") : null) || { zoom: 1, panX: 0, panY: 0 };
    
    this.state.camera = savedCam;
    currentZoom = Number(this.state.camera.zoom) || 1;
    currentPanX = Math.round(Number(this.state.camera.panX) || 0);
    currentPanY = Math.round(Number(this.state.camera.panY) || 0);

    const syncCameraToState = () => {
      this.state.camera = { zoom: currentZoom, panX: currentPanX, panY: currentPanY };
    };
    syncCameraToState();

    const applyTransform = () => {
      const px = Math.round(currentPanX);
      const py = Math.round(currentPanY);
      entriesList.style.transformOrigin = "0 0";
      entriesList.style.transform = `translate(${px}px, ${py}px) scale(${currentZoom})`;
      let gridZoom = currentZoom;
      while (gridZoom < 0.5) gridZoom *= 2;
      board.style.setProperty("--cb-board-pan-x", `${px}px`);
      board.style.setProperty("--cb-board-pan-y", `${py}px`);
      board.style.setProperty("--cb-board-zoom", String(currentZoom));
      board.style.setProperty("--cb-board-grid-zoom", String(gridZoom));
      this._boardInkController?.syncViewport(px, py, currentZoom, { immediate: true });
    };
    if (this._boardInkController) {
      this._boardInkController.destroy();
      this._boardInkController = null;
    }
    this._boardInkController = new BoardInkController({
      app: this,
      boardEl: board,
      workspaceId: activeWs
    });
    this._boardInkController.mount();
    applyTransform();

    const persistCameraState = foundry.utils.debounce(() => {
      if (this.state.camera) {
        const ws = this.state.activeWorkspace || "personal";
        const allCameras = { ...(game.user.getFlag("ClueBook", "boardCameras") || {}), [ws]: this.state.camera };
        game.user.update({
          "flags.ClueBook.boardCameras": allCameras,
          "flags.ClueBook.boardCamera": this.state.camera
        });
      }
    }, 600);

    // Zoom (Wheel) with smooth geometric scaling and live-sync deferral
    board.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const direction = ev.deltaY < 0 ? 1 : -1;
      const zoomFactor = direction > 0 ? 1.1 : 0.90909;
      let newZoom = Math.min(3.0, Math.max(0.1, Number((currentZoom * zoomFactor).toFixed(4))));

      if (Math.abs(newZoom - currentZoom) > 0.0001) {
        const rect = board.getBoundingClientRect();
        const mouseX = ev.clientX - rect.left;
        const mouseY = ev.clientY - rect.top;

        const scaleRatio = newZoom / currentZoom;
        currentPanX = Math.round(mouseX - (mouseX - currentPanX) * scaleRatio);
        currentPanY = Math.round(mouseY - (mouseY - currentPanY) * scaleRatio);
        currentZoom = newZoom;

        syncCameraToState();
        applyTransform();
        persistCameraState();

        this.state.isBoardInteracting = true;
        clearTimeout(wheelInteractionTimeout);
        wheelInteractionTimeout = setTimeout(() => {
          this.state.isBoardInteracting = false;
          if (this.state.pendingRender) {
            this.state.pendingRender = false;
            this.render({ parts: ["content"] });
          }
        }, 500);
      }
    }, { passive: false });

    let rightClickStartX = 0;
    let rightClickStartY = 0;
    let isDraggingInkOnly = false;
    let inkDragStartX = 0;
    let inkDragStartY = 0;

    // Context menu on empty board, selected drawings, or on single gallery image (e.g. map)
    board.addEventListener('contextmenu', ev => {
      const clickedEntry = ev.target.closest('.cluebook-entry');
      if (clickedEntry && !board.classList.contains('is-ink-drawing')) {
        // If a group of entries is selected (>1), let the card mass-selection context menu handle it
        if (this.state.selectedEntries.size > 1 && this.state.selectedEntries.has(clickedEntry.dataset.entryId)) {
          return;
        }
        // If clicked on gallery card (image / map), allow opening the creation context menu!
        if (clickedEntry.dataset.sourceTab !== "gallery") {
          return;
        }
      }
      ev.preventDefault();
      if (Math.abs(ev.clientX - rightClickStartX) > 5 || Math.abs(ev.clientY - rightClickStartY) > 5) return;
      if (this._boardInkController?.hasSelection() && this._boardInkController.isPointInSelection(ev)) {
        this._boardInkController.showSelectionContextMenu(ev);
        return;
      }
      this._showBoardCreateContextMenu(ev, currentZoom, currentPanX, currentPanY);
    });

    // Pan Start & Deselect
    board.addEventListener('mousedown', (ev) => {
      if (ev.button === 2) {
        rightClickStartX = ev.clientX;
        rightClickStartY = ev.clientY;
      }
      
      if (ev.button === 2 || ev.button === 1) {
        isPanning = true;
        this.state.isBoardInteracting = true;
        panStartX = ev.clientX - currentPanX;
        panStartY = ev.clientY - currentPanY;
        ev.preventDefault();
      }
      
      // Alt + Left Click -> Instant Pin Drop!
      if (ev.button === 0 && ev.altKey) {
        const clickedCard = ev.target.closest('.cluebook-entry');
        if (!clickedCard || clickedCard.dataset.sourceTab === "gallery") {
          ev.preventDefault();
          ev.stopPropagation();
          if (this.state.isReadOnly) return;

          const rect = entriesList.getBoundingClientRect();
          const boardX = Math.round((ev.clientX - rect.left) / currentZoom);
          const boardY = Math.round((ev.clientY - rect.top) / currentZoom);

          const id = foundry.utils.randomID();
          const newEntry = this._getEmptyEntryForTab("pins");
          newEntry.id = id;
          newEntry.name = "";
          newEntry.onBoard = true;
          newEntry.boardX = boardX;
          newEntry.boardY = boardY;

          this._updateWorkspaceData({
            [`flags.ClueBook.data.pins.${id}`]: newEntry
          }).then(() => {
            this.render({ parts: ["content"] });
            new ClueBookEditDialog({
              entry: newEntry,
              sourceTab: "pins",
              entryId: id,
              workspace: this.state.activeWorkspace,
              onSave: async (updated) => {
                await this._updateWorkspaceData({ [`flags.ClueBook.data.pins.${id}`]: updated });
                this.render({ parts: ["content"] });
              }
            }).render(true);
          });
          return;
        }
      }

      // Left click on empty board -> drag selected ink OR deselect/lasso, and close pin popovers
      if (ev.button === 0 && ev.target.closest('.cluebook-entry') === null && ev.target.closest('.entry-controls') === null) {
        board.querySelectorAll('.is-pin-card.is-popover-open').forEach(el => el.classList.remove('is-popover-open'));
        if (!ev.shiftKey && this._boardInkController?.hasSelection() && this._boardInkController.isPointInSelection(ev)) {
          isDraggingInkOnly = true;
          inkDragStartX = ev.clientX;
          inkDragStartY = ev.clientY;
          this.state.isBoardInteracting = true;
          this._boardInkController.beginExternalMove();
          ev.preventDefault();
          return;
        }
        if (!ev.shiftKey) {
          this.state.selectedEntries.clear();
          this.state.selectedEntryId = null;
          html.querySelectorAll('.cluebook-entry.is-selected').forEach(el => el.classList.remove('is-selected'));
          this._boardInkController?.clearSelection();
          this._updateSelectionHUD();
        }
        
        const rect = entriesList.getBoundingClientRect();
        this.isLasso = true;
        this.state.isBoardInteracting = true;
        this._boardInkController?.beginLasso(Boolean(ev.shiftKey));
        this.lassoStartX = (ev.clientX - rect.left) / currentZoom;
        this.lassoStartY = (ev.clientY - rect.top) / currentZoom;
        
        this.lassoBox = document.createElement('div');
        this.lassoBox.className = 'cb-lasso-box';
        entriesList.appendChild(this.lassoBox);
        ev.preventDefault();
      }
    });

    // Board Drag & Drop for Image Files and Actors/Items
    board.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    });

    board.addEventListener('drop', async (ev) => {
      if (this.state.isReadOnly) return;
      ev.preventDefault();
      ev.stopPropagation();

      const rect = entriesList.getBoundingClientRect();
      const boardX = Math.round((ev.clientX - rect.left) / currentZoom);
      const boardY = Math.round((ev.clientY - rect.top) / currentZoom);

      // 1. Files dropped from desktop (single or multiple)
      if (ev.dataTransfer?.files?.length > 0) {
        const { MediaService } = await import("./services/media-service.js");
        const uploaded = await MediaService.uploadFiles(ev.dataTransfer.files);
        if (uploaded.length > 0) {
          const items = uploaded.map(u => ({ imgPath: u.path, title: u.name }));
          await this._createQuickMediaBatch(items, true, boardX, boardY);
          ui.notifications.info(game.i18n.format("CLUEBOOK.Gallery.BatchUploaded", { count: items.length }));
        }
        return;
      }

      // 2. Foundry documents (Actor / Item / Scene / Journal)
      try {
        const TE = foundry.applications?.ux?.TextEditor?.implementation ?? TextEditor;
        const data = TE.getDragEventData ? TE.getDragEventData(ev) : JSON.parse(ev.dataTransfer.getData('text/plain') || '{}');
        if (data?.uuid) {
          const doc = await fromUuid(data.uuid);
          if (doc) {
            let imgPath = null;
            let title = doc.name || "Entity";

            if (doc.documentName === "Scene") {
              imgPath = doc.background?.src || doc.thumb || doc.img;
            } else if (doc.documentName === "JournalEntryPage" && doc.type === "image") {
              imgPath = doc.src;
            } else if (doc.documentName === "JournalEntry") {
              const imagePage = doc.pages?.find(p => p.type === "image");
              imgPath = imagePage?.src || doc.img || doc.thumb;
            } else if (doc.img && doc.img !== CONST.DEFAULT_TOKEN) {
              imgPath = doc.img;
            } else if (doc.thumb) {
              imgPath = doc.thumb;
            }

            if (imgPath) {
              await this._createQuickMediaBatch([{
                imgPath,
                title,
                sceneUuid: doc.documentName === "Scene" ? doc.uuid : undefined,
                actorUuid: doc.documentName === "Actor" ? doc.uuid : undefined
              }], true, boardX, boardY);
            }
          }
        }
      } catch (e) {
        console.error("ClueBook | Board drop document error:", e);
      }
    });

    // Recenter Button (Fit all cards & visible drawings)
    const recenterBtn = this.element.querySelector('[data-action="recenterBoard"]');
    if (recenterBtn) {
      recenterBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        cardMap.forEach(item => {
          if (item.x < minX) minX = item.x;
          if (item.y < minY) minY = item.y;
          if (item.x + item.w > maxX) maxX = item.x + item.w;
          if (item.y + item.h > maxY) maxY = item.y + item.h;
        });
        const inkBounds = this._boardInkController?.getAllBounds?.();
        if (inkBounds) {
          if (inkBounds.minX < minX) minX = inkBounds.minX;
          if (inkBounds.minY < minY) minY = inkBounds.minY;
          if (inkBounds.maxX > maxX) maxX = inkBounds.maxX;
          if (inkBounds.maxY > maxY) maxY = inkBounds.maxY;
        }
        if (minX !== Infinity) {
          const boardW = board.offsetWidth || 800;
          const boardH = board.offsetHeight || 600;
          const contentW = (maxX - minX) + 160;
          const contentH = (maxY - minY) + 160;

          const scaleX = boardW / contentW;
          const scaleY = boardH / contentH;
          let newZoom = Math.min(1.2, Math.max(0.15, Math.min(scaleX, scaleY)));
          newZoom = Number(newZoom.toFixed(2));

          const contentCenterX = minX + (maxX - minX) / 2;
          const contentCenterY = minY + (maxY - minY) / 2;

          currentZoom = newZoom;
          currentPanX = Math.round((boardW / 2) - (contentCenterX * currentZoom));
          currentPanY = Math.round((boardH / 2) - (contentCenterY * currentZoom));
        } else {
          currentPanX = 0;
          currentPanY = 0;
          currentZoom = 1;
        }
        syncCameraToState();
        applyTransform();
        persistCameraState();
      });
    }

    // --- Interactive Linking State ---
    let linkingSource = null;
    let tempLine = null;

    const startInteractiveLinking = (sourceEntry) => {
      if (this.state.isReadOnly || !sourceEntry) return;
      linkingSource = sourceEntry;
      this.state.isBoardInteracting = true;
      sourceEntry.classList.add('linking-source');

      const entryId = sourceEntry.dataset.entryId;
      const card = cardMap.get(entryId);
      const svg = board.querySelector('.board-svg') || board.querySelector('svg');
      if (card && svg) {
        const x1 = Math.round(card.x + card.w / 2);
        const y1 = Math.round(card.y + card.h / 2);
        if (tempLine) tempLine.remove();
        tempLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
        tempLine.setAttribute("x1", x1);
        tempLine.setAttribute("y1", y1);
        tempLine.setAttribute("x2", x1);
        tempLine.setAttribute("y2", y1);
        tempLine.setAttribute("stroke", "#ff3333");
        tempLine.setAttribute("stroke-width", "3");
        tempLine.setAttribute("stroke-dasharray", "6,6");
        tempLine.setAttribute("class", "temp-linking-thread");
        svg.appendChild(tempLine);
        svg.style.zIndex = "9999";
      }
    };

    board.querySelectorAll('.btn-link').forEach(btn => {
      btn.addEventListener('mousedown', (ev) => {
        if (this.state.isReadOnly) return;
        ev.stopPropagation();
        const entry = ev.currentTarget.closest('.cluebook-entry');
        if (entry) startInteractiveLinking(entry);
      });

      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const entry = ev.currentTarget.closest('.cluebook-entry');
        if (linkingSource === entry && !tempLine) {
          linkingSource.classList.remove('linking-source');
          linkingSource = null;
          this.state.isBoardInteracting = false;
          return;
        }
        if (!linkingSource) {
          startInteractiveLinking(entry);
        } else if (linkingSource !== entry) {
          const targetId = entry.dataset.entryId;
          const sourceId = linkingSource.dataset.entryId;
          if (tempLine) {
            tempLine.remove();
            tempLine = null;
          }
          const svg = board.querySelector('.board-svg');
          if (svg) svg.style.zIndex = "1";
          linkingSource.classList.remove('linking-source');
          linkingSource = null;
          this.state.isBoardInteracting = false;
          if (sourceId && targetId && sourceId !== targetId) {
            this._createLink(sourceId, targetId);
          }
        }
      });
    });

    board.querySelectorAll('.board-link').forEach(link => {
      link.addEventListener('dblclick', async (ev) => {
        if (this.state.isReadOnly) return;
        ev.preventDefault();
        ev.stopPropagation();
        await this._editConnectionSettings(link.dataset.source, link.dataset.target);
      });
    });

    board.querySelectorAll('.board-link-label').forEach(lbl => {
      lbl.addEventListener('dblclick', async (ev) => {
        if (this.state.isReadOnly) return;
        ev.preventDefault();
        ev.stopPropagation();
        await this._editConnectionSettings(lbl.dataset.source, lbl.dataset.target);
      });
    });

    board.querySelectorAll('.entry-controls, .cb-backdrop-menu-handle').forEach(ctrl => {
      ctrl.addEventListener('mousedown', (ev) => ev.stopPropagation());
    });

    // Content Resize Observer / Mouseup
    board.querySelectorAll('.entry-content').forEach(content => {
      content.addEventListener('mouseup', (ev) => {
        if (this.state.isReadOnly) return;
        if (content.style.width || content.style.height) {
          const entry = content.closest('.cluebook-entry');
          const w = content.style.width ? parseInt(content.style.width) : null;
          const h = content.style.height ? parseInt(content.style.height) : null;
          const t = entry.dataset.sourceTab;
          if (t === "labels" || t === "pins") return;
          const id = entry.dataset.entryId;
          if (w && w !== parseInt(entry.dataset.lastW)) {
            this._saveDataRaw(t, id, "boardW", w);
            entry.dataset.lastW = w;
            const item = cardMap.get(id);
            if (item) { item.w = w; updateLinesForCards([id]); }
          }
          if (h && h !== parseInt(entry.dataset.lastH)) {
            this._saveDataRaw(t, id, "boardH", h);
            entry.dataset.lastH = h;
            const item = cardMap.get(id);
            if (item) { item.h = h; updateLinesForCards([id]); }
          }
        }
      });
    });

    // --- Card Dragging & Interaction ---
    let draggedEntry = null;
    let startX = 0, startY = 0;
    let activeDragItems = null;
    let movingCardIds = null;

    cardElements.forEach(entry => {
      const entryId = entry.dataset.entryId;

      entry.addEventListener('contextmenu', (ev) => {
        if (this.state.isReadOnly) return;
        ev.preventDefault();
        ev.stopPropagation();

        // If right-clicked entry is not part of multi-selection, select only this entry
        if (!this.state.selectedEntries.has(entryId) || this.state.selectedEntries.size <= 1) {
          this.state.selectedEntries.clear();
          this.state.selectedEntries.add(entryId);
          this.state.selectedEntryId = entryId;
          cardElements.forEach(el => el.classList.toggle('is-selected', el.dataset.entryId === entryId));
        }

        this._showBoardContextMenu(ev, entry);
      });

      // --- Pin-specific Interactions (Hover Grace Delay & Clickable Links) ---
      if (entry.classList.contains('is-pin-card')) {
        const popover = entry.querySelector('.cb-pin-popover');
        if (popover) {
          let pinHideTimeout = null;
          entry.addEventListener('mouseenter', () => {
            if (draggedEntry || isPanning || this.isLasso) return;
            if (pinHideTimeout) {
              clearTimeout(pinHideTimeout);
              pinHideTimeout = null;
            }
            entry.classList.add('is-popover-hover');
          });

          entry.addEventListener('mouseleave', () => {
            if (pinHideTimeout) clearTimeout(pinHideTimeout);
            pinHideTimeout = setTimeout(() => {
              entry.classList.remove('is-popover-hover');
            }, 1000);
          });

          const badge = entry.querySelector('.cb-pin-badge');
          badge?.addEventListener('click', (ev) => {
            if (draggedEntry || this.state.isBoardInteracting) return;
            entry.classList.toggle('is-popover-open');
          });

          popover.addEventListener('mousedown', (ev) => ev.stopPropagation());
          popover.addEventListener('click', async (ev) => {
            const link = ev.target.closest('a.content-link, .cb-mention-link, [data-uuid]');
            if (!link) return;
            ev.stopPropagation();
            const uuid = link.dataset.uuid;
            if (uuid) {
              const doc = await fromUuid(uuid);
              doc?.sheet?.render(true);
            } else if (link.dataset.mentionId) {
              this._navigateToEntryTab(link.dataset.mentionId);
            }
          });
        }
      }

      entry.addEventListener('mouseenter', () => {
        if (!this.getSettings().theme.hoverHighlight) return;
        if (draggedEntry || isPanning || this.isLasso || linkingSource) return;
        
        if (this._hoverTimer) clearTimeout(this._hoverTimer);
        if (this._hoverHideTimer) clearTimeout(this._hoverHideTimer);
        
        this._hoverTimer = setTimeout(() => {
          if (draggedEntry || isPanning || this.isLasso || linkingSource) return;
          this._highlightConnections(entryId);
        }, this.getSettings().theme.hoverDelay || 1000);
      });

      entry.addEventListener('mouseleave', () => {
        if (this._hoverTimer) clearTimeout(this._hoverTimer);
        if (board.classList.contains('is-dimmed')) {
          this._hoverHideTimer = setTimeout(() => {
            this._resetHighlight();
          }, 100);
        }
      });

      entry.addEventListener('mousedown', (ev) => {
        if (this.state.isReadOnly) return;
        if (ev.button !== 0) return;
        if (ev.target.closest('.entry-controls') || ev.target.closest('.cb-pin-popover') || ev.target.closest('.cb-backdrop-menu-handle') || ev.target.closest('.cb-backlinks-details') || ev.target.closest('.cb-link-chip') || ev.target.closest('.cb-mention-link')) {
          ev.stopPropagation();
          return;
        }
        if (entry.classList.contains('is-inline-editing')) return;
        
        if (this._hoverTimer) clearTimeout(this._hoverTimer);
        this._resetHighlight();
        
        // Ctrl / Meta + Drag: Connect cards with thread
        if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !this.state.isReadOnly) {
          ev.preventDefault();
          ev.stopPropagation();
          startInteractiveLinking(entry);
          return;
        }

        // Shift+Click: Toggle Multi-select
        if (ev.shiftKey) {
          if (this.state.selectedEntries.has(entryId)) {
            this.state.selectedEntries.delete(entryId);
            entry.classList.remove('is-selected');
          } else {
            this.state.selectedEntries.add(entryId);
            entry.classList.add('is-selected');
          }
          this._updateSelectionHUD();
          ev.preventDefault();
          return;
        }

        if (linkingSource) return;
        if (entry.dataset.pinned === "true") return;
        
        // Check resize handle exclusion
        const content = entry.querySelector('.entry-content');
        if (content) {
          const rect = content.getBoundingClientRect();
          const handleSize = 40 * currentZoom;
          if (ev.clientX > rect.right - handleSize && ev.clientY > rect.bottom - handleSize) {
            return;
          }
        }
        
        if (!this.state.selectedEntries.has(entryId)) {
          this.state.selectedEntries.clear();
          board.querySelectorAll('.cluebook-entry.is-selected').forEach(el => el.classList.remove('is-selected'));
          this.state.selectedEntries.add(entryId);
          entry.classList.add('is-selected');
          this._updateSelectionHUD();
        }

        // Bring to front on select (only for unpinned cards)
        if (entry.dataset.pinned !== "true") {
          const galleryBelow = this.getSettings()?.features?.galleryAlwaysBelow;
          if (galleryBelow) {
            const isGallery = entry.dataset.sourceTab === "gallery";
            const newZ = isGallery ? (++this._topGalleryZIndex) : (++this._topNoteZIndex);
            entry.style.zIndex = String(newZ);
          } else {
            if (!this._topGlobalZIndex) this._topGlobalZIndex = 20;
            entry.style.zIndex = String(++this._topGlobalZIndex);
          }
        }

        // Build active drag items from cache (Zero Reflows during drag!)
        activeDragItems = [];
        this.state.selectedEntries.forEach(sId => {
          const item = cardMap.get(sId);
          if (item && !item.isPinned) {
            activeDragItems.push({
              item,
              initialLeft: item.x,
              initialTop: item.y
            });
          }
        });

        movingCardIds = activeDragItems.map(d => d.item.id);
        draggedEntry = entry;
        if (this._boardInkController?.hasSelection()) {
          this._boardInkController.beginExternalMove();
        }
        this.state.isBoardInteracting = true;
        startX = ev.clientX;
        startY = ev.clientY;
        
        ev.preventDefault();
      });

      // Click to toggle sticky popover for interactive pins
      entry.addEventListener('click', (ev) => {
        const pinBadge = ev.target.closest('.cb-pin-badge');
        if (pinBadge) {
          ev.stopPropagation();
          entry.classList.toggle('is-popover-open');
        }
      });
    });

    if (this._boardMoveHandler) document.removeEventListener('mousemove', this._boardMoveHandler);
    if (this._boardUpHandler) document.removeEventListener('mouseup', this._boardUpHandler);

    this._boardMoveHandler = (ev) => {
      if (rAF_frame) return;

      rAF_frame = requestAnimationFrame(() => {
        rAF_frame = null;

        if (isPanning) {
          currentPanX = ev.clientX - panStartX;
          currentPanY = ev.clientY - panStartY;
          syncCameraToState();
          applyTransform();
          persistCameraState();
        } else if (isDraggingInkOnly) {
          const dx = (ev.clientX - inkDragStartX) / currentZoom;
          const dy = (ev.clientY - inkDragStartY) / currentZoom;
          this._boardInkController?.updateExternalMove(dx, dy);
        } else if (this.isLasso) {
          const rect = entriesList.getBoundingClientRect();
          const endX = (ev.clientX - rect.left) / currentZoom;
          const endY = (ev.clientY - rect.top) / currentZoom;
          
          const left = Math.min(this.lassoStartX, endX);
          const top = Math.min(this.lassoStartY, endY);
          const width = Math.abs(endX - this.lassoStartX);
          const height = Math.abs(endY - this.lassoStartY);
          const right = left + width;
          const bottom = top + height;
          
          if (this.lassoBox) {
            this.lassoBox.style.left = `${left}px`;
            this.lassoBox.style.top = `${top}px`;
            this.lassoBox.style.width = `${width}px`;
            this.lassoBox.style.height = `${height}px`;
          }

          // High-Performance In-Memory AABB Intersection Test (<0.1ms for 1000 cards)
          cardMap.forEach(card => {
            if (card.x < right && card.x + card.w > left && card.y < bottom && card.y + card.h > top) {
              if (!this.state.selectedEntries.has(card.id)) {
                this.state.selectedEntries.add(card.id);
                card.el.classList.add('is-selected');
              }
            } else {
              if (this.state.selectedEntries.has(card.id)) {
                this.state.selectedEntries.delete(card.id);
                card.el.classList.remove('is-selected');
              }
            }
          });

          if (this._boardInkController?.isVisible()) {
            this._boardInkController.updateLassoRect({ minX: left, minY: top, maxX: right, maxY: bottom });
          }

        } else if (draggedEntry && activeDragItems && activeDragItems.length > 0) {
          const dx = (ev.clientX - startX) / currentZoom;
          const dy = (ev.clientY - startY) / currentZoom;
          const snap = ev.shiftKey || this.getSettings().theme.snapToGrid;
          
          for (let i = 0; i < activeDragItems.length; i++) {
            const dragInfo = activeDragItems[i];
            let newX = dragInfo.initialLeft + dx;
            let newY = dragInfo.initialTop + dy;
            
            if (snap) {
              newX = Math.round(newX / 20) * 20;
              newY = Math.round(newY / 20) * 20;
            }
            
            dragInfo.item.x = newX;
            dragInfo.item.y = newY;
            dragInfo.item.el.style.left = `${newX}px`;
            dragInfo.item.el.style.top = `${newY}px`;
          }

          // Incremental update: update ONLY lines connected to moving cards!
          updateLinesForCards(movingCardIds);

          if (this._boardInkController?.hasSelection()) {
            const first = activeDragItems[0];
            this._boardInkController.updateExternalMove(first.item.x - first.initialLeft, first.item.y - first.initialTop);
          }

        } else if (linkingSource && tempLine) {
          const rect = entriesList.getBoundingClientRect();
          const x = Math.round((ev.clientX - rect.left) / currentZoom);
          const y = Math.round((ev.clientY - rect.top) / currentZoom);
          tempLine.setAttribute("x2", x);
          tempLine.setAttribute("y2", y);
        }
      });
    };

    this._boardUpHandler = async (ev) => {
      let handled = false;

      if (isPanning) {
        handled = true;
        isPanning = false;
        currentPanX = ev.clientX - panStartX;
        currentPanY = ev.clientY - panStartY;
        syncCameraToState();
        persistCameraState();
      }

      if (isDraggingInkOnly) {
        handled = true;
        isDraggingInkOnly = false;
        this.state.isBoardInteracting = false;
        this._boardInkController?.commitExternalMove();
      }

      if (linkingSource) {
        handled = true;
        if (tempLine) {
          tempLine.remove();
          tempLine = null;
        }
        const svg = board.querySelector('.board-svg');
        if (svg) svg.style.zIndex = "1";

        linkingSource.classList.remove('linking-source');
        
        const targetEntry = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.cluebook-entry');
        if (targetEntry && targetEntry !== linkingSource) {
          const sourceId = linkingSource.dataset.entryId;
          const targetId = targetEntry.dataset.entryId;
          if (sourceId && targetId) {
            this._createLink(sourceId, targetId);
          }
        }
        linkingSource = null;
        this.state.isBoardInteracting = false;
      }

      if (this.isLasso) {
        handled = true;
        this.isLasso = false;
        if (this.lassoBox) {
          this.lassoBox.remove();
          this.lassoBox = null;
        }
        this._boardInkController?.endLasso();
        this._updateSelectionHUD();
      }

      if (draggedEntry && activeDragItems && activeDragItems.length > 0) {
        handled = true;
        const updates = {};
        const snap = ev.shiftKey || this.getSettings().theme.snapToGrid;

        for (let i = 0; i < activeDragItems.length; i++) {
          const dragInfo = activeDragItems[i];
          let newX = Math.round(dragInfo.item.x);
          let newY = Math.round(dragInfo.item.y);

          if (snap) {
            newX = Math.round(newX / 20) * 20;
            newY = Math.round(newY / 20) * 20;
          }
          dragInfo.item.x = newX;
          dragInfo.item.y = newY;
          dragInfo.item.el.style.left = `${newX}px`;
          dragInfo.item.el.style.top = `${newY}px`;

          if (!dragInfo.item.isPinned) {
            updates[`flags.ClueBook.data.${dragInfo.item.tab}.${dragInfo.item.id}.sort`] = Date.now();
          }
          updates[`flags.ClueBook.data.${dragInfo.item.tab}.${dragInfo.item.id}.boardX`] = newX;
          updates[`flags.ClueBook.data.${dragInfo.item.tab}.${dragInfo.item.id}.boardY`] = newY;
        }

        updateLinesForCards(movingCardIds);
        this._boardInkController?.commitExternalMove();
        activeDragItems = null;
        movingCardIds = null;
        draggedEntry = null;

        if (Object.keys(updates).length > 0) {
          await this._updateWorkspaceData(updates);
        }
      }

      if (!handled) return;

      this.state.isBoardInteracting = false;
      this._isAppWindowActive = true;
      const isInputActive = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
      if (this.element && !isInputActive) {
        this.element.focus({ preventScroll: true });
      }
      if (this.state.pendingRender) {
        this.state.pendingRender = false;
        this.render({ parts: ["content"] });
      }
    };

    document.addEventListener('mousemove', this._boardMoveHandler);
    document.addEventListener('mouseup', this._boardUpHandler);
  }

  _highlightConnections(entryId) {
    const board = this.element?.querySelector('.board-canvas');
    if (!board || !this._boardIndex) return;

    const connectedLinks = this._boardIndex.linksByCard.get(entryId);
    if (!connectedLinks || connectedLinks.size === 0) return;

    board.classList.add('is-dimmed');
    const sourceCard = this._boardIndex.cardMap.get(entryId);
    if (sourceCard) sourceCard.el.classList.add('is-highlighted-node');

    connectedLinks.forEach(record => {
      record.lines.forEach(l => l.classList.add('is-highlighted-link'));
      if (record.labelEl) record.labelEl.classList.add('is-highlighted-link');
      const otherId = record.sourceId === entryId ? record.targetId : record.sourceId;
      const otherCard = this._boardIndex.cardMap.get(otherId);
      if (otherCard) otherCard.el.classList.add('is-highlighted-node');
    });
  }

  _resetHighlight() {
    const board = this.element?.querySelector('.board-canvas');
    if (!board) return;
    
    board.classList.remove('is-dimmed');
    board.querySelectorAll('.is-highlighted-node').forEach(el => el.classList.remove('is-highlighted-node'));
    board.querySelectorAll('.is-highlighted-link').forEach(el => el.classList.remove('is-highlighted-link'));
  }

  _showBoardContextMenu(ev, clickedEntry) {
    const existingMenu = document.querySelector('.cb-context-menu');
    if (existingMenu) existingMenu.remove();

    const selectedCount = this.state.selectedEntries.size;
    const entryId = clickedEntry?.dataset?.entryId || Array.from(this.state.selectedEntries)[0];
    const sourceTab = clickedEntry?.dataset?.sourceTab;
    const entryData = this._getWorkspaceData()?.[sourceTab]?.[entryId];

    const menu = document.createElement('div');
    menu.className = 'cb-context-menu';

    let rawHTML = '';

    if (selectedCount > 1) {
      if (this.state.isReadOnly) return;
      const isGM = game.user.isGM;
      rawHTML = `
        <div class="cb-menu-item" data-action="mass-edit"><i class="fas fa-palette"></i> ${game.i18n.localize("CLUEBOOK.MassEdit.Edit")} (${selectedCount})</div>
        ${isGM ? `<div class="cb-menu-item" data-action="toggle-visibility"><i class="fas fa-eye-slash"></i> ${game.i18n.localize("CLUEBOOK.MassEdit.Visibility")}</div>` : ''}
        <div class="cb-menu-separator"></div>
        <div class="cb-menu-item" data-action="align-left"><i class="fas fa-align-left"></i> ${game.i18n.localize("CLUEBOOK.Board.AlignLeft")}</div>
        <div class="cb-menu-item" data-action="align-center"><i class="fas fa-align-center"></i> ${game.i18n.localize("CLUEBOOK.Board.AlignCenter")}</div>
        <div class="cb-menu-item" data-action="align-right"><i class="fas fa-align-right"></i> ${game.i18n.localize("CLUEBOOK.Board.AlignRight")}</div>
        <div class="cb-menu-item" data-action="distribute-vertical"><i class="fas fa-arrows-alt-v"></i> ${game.i18n.localize("CLUEBOOK.Board.DistributeVertical")}</div>
        <div class="cb-menu-separator"></div>
        <div class="cb-menu-item" data-action="align-top"><i class="fas fa-arrow-up"></i> ${game.i18n.localize("CLUEBOOK.Board.AlignTop")}</div>
        <div class="cb-menu-item" data-action="align-middle"><i class="fas fa-grip-lines"></i> ${game.i18n.localize("CLUEBOOK.Board.AlignMiddle")}</div>
        <div class="cb-menu-item" data-action="align-bottom"><i class="fas fa-arrow-down"></i> ${game.i18n.localize("CLUEBOOK.Board.AlignBottom")}</div>
        <div class="cb-menu-item" data-action="distribute-horizontal"><i class="fas fa-arrows-alt-h"></i> ${game.i18n.localize("CLUEBOOK.Board.DistributeHorizontal")}</div>
        <div class="cb-menu-separator"></div>
        <div class="cb-menu-item" data-action="pin-group"><i class="fas fa-thumbtack"></i> ${game.i18n.localize("CLUEBOOK.Board.PinGroup")}</div>
        <div class="cb-menu-item" data-action="unpin-group"><i class="fas fa-unlock"></i> ${game.i18n.localize("CLUEBOOK.Board.UnpinGroup")}</div>
        <div class="cb-menu-item" data-action="reset-rotation-group"><i class="fas fa-square"></i> ${game.i18n.localize("CLUEBOOK.Board.ResetRotationGroup")}</div>
        <div class="cb-menu-separator"></div>
        <div class="cb-menu-item" data-action="remove-board"><i class="fas fa-times"></i> ${game.i18n.localize("CLUEBOOK.Entry.RemoveFromBoard")} (${selectedCount})</div>
        <div class="cb-menu-item danger" data-action="delete"><i class="fas fa-trash"></i> ${game.i18n.localize("CLUEBOOK.Entry.Delete")} (${selectedCount}) [Del]</div>
      `;
    } else if (entryData) {
      // Single Card Context Menu
      const isPinned = entryData.pinned;
      const isHidden = entryData.isHidden;
      const isGM = game.user.isGM;
      const readOnly = Boolean(this.state.isReadOnly);

      if (!readOnly) {
        rawHTML += `<div class="cb-menu-item" data-action="edit"><i class="fas fa-pencil-alt"></i> ${game.i18n.localize("CLUEBOOK.Entry.Edit")}</div>`;
        rawHTML += `<div class="cb-menu-item" data-action="toggle-pin"><i class="fas ${isPinned ? 'fa-unlock' : 'fa-thumbtack'}"></i> ${isPinned ? game.i18n.localize("CLUEBOOK.Entry.Unpin") : game.i18n.localize("CLUEBOOK.Entry.Pin")}</div>`;

        if (sourceTab === "gallery" || entryData.rotation !== undefined) {
          const hasTilt = entryData.rotation !== undefined && entryData.rotation !== 0;
          rawHTML += `<div class="cb-menu-item" data-action="toggle-rotation"><i class="fas ${hasTilt ? 'fa-square' : 'fa-sync-alt'}"></i> ${hasTilt ? game.i18n.localize("CLUEBOOK.Board.ResetRotation") : game.i18n.localize("CLUEBOOK.Board.RandomTilt")}</div>`;
        }
      }

      if (isGM) {
        rawHTML += `<div class="cb-menu-item" data-action="toggle-visibility"><i class="fas ${isHidden ? 'fa-eye' : 'fa-eye-slash'}"></i> ${isHidden ? game.i18n.localize("CLUEBOOK.Entry.Show") : game.i18n.localize("CLUEBOOK.Entry.Hide")}</div>`;
        if (sourceTab !== "labels" && sourceTab !== "pins") {
          rawHTML += `<div class="cb-menu-item" data-action="share-overlay"><i class="fas fa-broadcast-tower"></i> ${game.i18n.localize("CLUEBOOK.Entry.ShareOverlay")}</div>`;
        }
      }

      if (entryData.actorUuid) {
        rawHTML += `<div class="cb-menu-item" data-action="open-actor"><i class="fas fa-user-ninja"></i> ${game.i18n.localize("CLUEBOOK.Entry.ActorSheet")}</div>`;
      }

      if (entryData.sceneUuid) {
        rawHTML += `<div class="cb-menu-item" data-action="activate-scene"><i class="fas fa-map"></i> ${game.i18n.localize("CLUEBOOK.Entry.ViewScene")}</div>`;
      }

      if (!readOnly) {
        rawHTML += `<div class="cb-menu-separator"></div>`;
        rawHTML += `<div class="cb-menu-item" data-action="remove-board"><i class="fas fa-times"></i> ${game.i18n.localize("CLUEBOOK.Entry.RemoveFromBoard")}</div>`;
        rawHTML += `<div class="cb-menu-item danger" data-action="delete"><i class="fas fa-trash"></i> ${game.i18n.localize("CLUEBOOK.Entry.Delete")}</div>`;
      }
    }

    if (!rawHTML) return;

    menu.replaceChildren(...new DOMParser().parseFromString(rawHTML, "text/html").body.childNodes);
    document.body.appendChild(menu);
    ThemeService.applyToElement(menu, this.state.activeWorkspace);

    menu.style.left = `${ev.clientX}px`;
    menu.style.top = `${ev.clientY}px`;

    const closeMenu = (e) => {
      if (e && e.target && e.target.closest && e.target.closest('.cb-context-menu')) return;
      menu.remove();
      document.removeEventListener('click', closeMenu);
      document.removeEventListener('contextmenu', closeMenu);
    };

    setTimeout(() => {
      document.addEventListener('click', closeMenu);
      document.addEventListener('contextmenu', closeMenu);
    }, 10);

    menu.addEventListener('click', async (menuEv) => {
      menuEv.stopPropagation();
      const actionEl = menuEv.target.closest('.cb-menu-item');
      if (!actionEl) return;
      
      const action = actionEl.dataset.action;
      closeMenu();
      await this._executeBoardContextMenuAction(action, clickedEntry, menuEv);
    });
  }

  async _executeBoardContextMenuAction(action, clickedEntry = null, event = null) {
    if (this.state.isReadOnly && action !== "open-actor" && action !== "activate-scene") return;
    const board = this.element.querySelector('.board-canvas');
    if (!board || !this._boardIndex) return;

    const selectedIds = Array.from(this.state.selectedEntries);
    const isSingle = selectedIds.length <= 1;
    const entryId = isSingle ? (clickedEntry?.dataset?.entryId || selectedIds[0]) : null;
    const sourceTab = clickedEntry?.dataset?.sourceTab;
    const entryData = (entryId && sourceTab) ? this._getWorkspaceData()?.[sourceTab]?.[entryId] : null;

    if (isSingle && entryId && sourceTab && entryData) {
      const entryEl = clickedEntry || this.element?.querySelector(`.cluebook-entry[data-entry-id="${entryId}"]`);

      if (action === 'edit') {
        new ClueBookEditDialog({
          entry: entryData,
          sourceTab: sourceTab,
          entryId: entryId,
          workspace: this.state.activeWorkspace,
          onSave: async (savedData) => {
            const flagUpdates = {};
            for (const [key, value] of Object.entries(savedData)) {
              flagUpdates[`flags.ClueBook.data.${sourceTab}.${entryId}.${key}`] = value;
            }
            await this._updateWorkspaceData(flagUpdates);
            this.render({ parts: ["content"] });
          }
        }).render(true);
        return;
      } else if (action === 'toggle-pin') {
        const isPinned = !!entryData.pinned;
        await this._updateWorkspaceData({
          [`flags.ClueBook.data.${sourceTab}.${entryId}.pinned`]: !isPinned
        });
        this.render({ parts: ["content"] });
        return;
      } else if (action === 'toggle-rotation') {
        const hasTilt = entryData.rotation !== undefined && entryData.rotation !== 0;
        const newRot = hasTilt ? 0 : getRandomPhotoTilt();
        await this._updateWorkspaceData({
          [`flags.ClueBook.data.${sourceTab}.${entryId}.rotation`]: newRot
        });
        this.render({ parts: ["content"] });
        return;
      } else if (action === 'toggle-visibility') {
        if (entryEl) {
          return this.constructor._onToggleVisibility.call(this, event, entryEl);
        }
      } else if (action === 'share-overlay') {
        if (entryEl) {
          return this.constructor._onShareOverlay.call(this, event, entryEl);
        }
      } else if (action === 'open-actor') {
        if (entryData.actorUuid) {
          const actor = await fromUuid(entryData.actorUuid);
          if (actor?.sheet) actor.sheet.render(true);
        }
        return;
      } else if (action === 'activate-scene') {
        if (entryData.sceneUuid) {
          const scene = await fromUuid(entryData.sceneUuid);
          if (scene) scene.view();
        }
        return;
      } else if (action === 'remove-board') {
        if (entryEl) {
          return this.constructor._onRemoveFromBoard.call(this, event, entryEl);
        }
      } else if (action === 'delete') {
        if (entryEl) {
          return this.constructor._onDeleteEntry.call(this, event, entryEl);
        }
      }
    } else {
      if (action === 'mass-edit') {
        return this._onMassEditDialog(selectedIds);
      } else if (action === 'toggle-visibility') {
        return this._onMassToggleVisibility(selectedIds, event);
      } else if (action === 'delete') {
        return this._onDeleteGroup();
      }
    }

    // Multi-selection operations
    const elements = selectedIds.map(id => this._boardIndex.cardMap.get(id)).filter(item => item);
    if (elements.length < 2) return;

    const updates = {};
    const gap = 20;

    if (action === 'align-left') {
      const minX = Math.min(...elements.map(item => item.x));
      elements.forEach(item => {
        item.x = minX;
        item.el.style.left = `${minX}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardX`] = minX;
      });
    } else if (action === 'align-right') {
      const maxX = Math.max(...elements.map(item => item.x + item.w));
      elements.forEach(item => {
        const newX = maxX - item.w;
        item.x = newX;
        item.el.style.left = `${newX}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardX`] = newX;
      });
    } else if (action === 'align-center') {
      let minX = Infinity, maxX = -Infinity;
      elements.forEach(item => {
        if (item.x < minX) minX = item.x;
        if (item.x + item.w > maxX) maxX = item.x + item.w;
      });
      const centerX = minX + (maxX - minX) / 2;
      elements.forEach(item => {
        const newX = Math.round(centerX - item.w / 2);
        item.x = newX;
        item.el.style.left = `${newX}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardX`] = newX;
      });
    } else if (action === 'distribute-vertical') {
      const sorted = [...elements].sort((a, b) => a.y - b.y);
      let currentY = sorted[0].y;
      sorted.forEach(item => {
        item.y = currentY;
        item.el.style.top = `${currentY}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardY`] = currentY;
        currentY += item.h + gap;
      });
    } else if (action === 'align-top') {
      const minY = Math.min(...elements.map(item => item.y));
      elements.forEach(item => {
        item.y = minY;
        item.el.style.top = `${minY}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardY`] = minY;
      });
    } else if (action === 'align-bottom') {
      const maxY = Math.max(...elements.map(item => item.y + item.h));
      elements.forEach(item => {
        const newY = maxY - item.h;
        item.y = newY;
        item.el.style.top = `${newY}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardY`] = newY;
      });
    } else if (action === 'align-middle') {
      let minY = Infinity, maxY = -Infinity;
      elements.forEach(item => {
        if (item.y < minY) minY = item.y;
        if (item.y + item.h > maxY) maxY = item.y + item.h;
      });
      const centerY = minY + (maxY - minY) / 2;
      elements.forEach(item => {
        const newY = Math.round(centerY - item.h / 2);
        item.y = newY;
        item.el.style.top = `${newY}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardY`] = newY;
      });
    } else if (action === 'distribute-horizontal') {
      const sorted = [...elements].sort((a, b) => a.x - b.x);
      let currentX = sorted[0].x;
      sorted.forEach(item => {
        item.x = currentX;
        item.el.style.left = `${currentX}px`;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.boardX`] = currentX;
        currentX += item.w + gap;
      });
    } else if (action === 'pin-group') {
      elements.forEach(item => {
        item.isPinned = true;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.pinned`] = true;
      });
    } else if (action === 'unpin-group') {
      elements.forEach(item => {
        item.isPinned = false;
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.pinned`] = false;
      });
    } else if (action === 'reset-rotation-group') {
      elements.forEach(item => {
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.rotation`] = 0;
      });
    } else if (action === 'remove-board') {
      const nonPinnedElements = elements.filter(item => !item.isPinned);
      if (nonPinnedElements.length === 0) {
        ui.notifications.warn(game.i18n.localize("CLUEBOOK.Board.AllPinnedWarn"));
        return;
      }

      const proceed = await foundry.applications.api.DialogV2.confirm({
        window: { title: game.i18n.localize("CLUEBOOK.Entry.RemoveFromBoard") },
        content: game.i18n.format("CLUEBOOK.Board.RemoveGroupPrompt", { count: nonPinnedElements.length }),
        rejectClose: false
      });
      if (!proceed) return;

      nonPinnedElements.forEach(item => {
        updates[`flags.ClueBook.data.${item.tab}.${item.id}.onBoard`] = false;
      });
      this.state.selectedEntries.clear();
    }

    if (this._boardIndex) {
      this._boardIndex.updateAllLines();
    }

    if (Object.keys(updates).length > 0) {
      await this._updateWorkspaceData(updates);
      this.render({ parts: ["content"] });
    }
  }

  async _navigateToEntryTab(targetId) {
    if (!targetId) return;
    const data = this._getWorkspaceData();
    const folders = data.folders || {};
    let targetEntry = null;
    let targetTab = null;

    for (const [tabKey, tabData] of Object.entries(data)) {
      if (!isEntryTab(tabKey)) continue;
      if (tabData?.[targetId]) {
        if (!WorkspaceAccessService.canUserViewEntry(tabData[targetId], folders, game.user, Boolean(this.state.isShared))) {
          return;
        }
        targetEntry = tabData[targetId];
        targetTab = tabKey;
        break;
      }
    }

    if (!targetEntry) return;

    this.state.activeTab = targetTab;
    this.state.highlightedEntryId = targetId;
    await game.user.setFlag("ClueBook", "lastTab", targetTab);
    await this.render();

    setTimeout(() => {
      const card = this.element?.querySelector(`.cluebook-entry[data-entry-id="${targetId}"]`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add('is-highlighted');
        setTimeout(() => card.classList.remove('is-highlighted'), 2000);
      }
    }, 100);
  }

  _showBoardCreateContextMenu(ev, currentZoom, currentPanX, currentPanY) {
    if (this.state.isReadOnly) return;

    const existingMenu = document.querySelector('.cb-context-menu');
    if (existingMenu) existingMenu.remove();

    const canPasteInk = BoardInkController.hasClipboard() && BoardInkService.canUserDraw(this.state.activeWorkspace).allowed;
    const pasteItemHTML = canPasteInk
      ? `<div class="cb-menu-item" data-tab="paste-ink"><i class="fas fa-paste"></i> ${game.i18n.localize("CLUEBOOK.BoardInk.ContextPaste")}</div><div class="cb-menu-separator"></div>`
      : "";
    const menu = document.createElement('div');
    menu.className = 'cb-context-menu';
    const rawHTML = `
      ${pasteItemHTML}
      <div class="cb-menu-item" data-tab="notes"><i class="fas fa-sticky-note"></i> ${game.i18n.localize("CLUEBOOK.Board.CreateNote")}</div>
      <div class="cb-menu-item" data-tab="npc"><i class="fas fa-user"></i> ${game.i18n.localize("CLUEBOOK.Board.CreateNPC")}</div>
      <div class="cb-menu-item" data-tab="locations"><i class="fas fa-map-marker-alt"></i> ${game.i18n.localize("CLUEBOOK.Board.CreateLocation")}</div>
      <div class="cb-menu-item" data-tab="quests"><i class="fas fa-tasks"></i> ${game.i18n.localize("CLUEBOOK.Board.CreateQuest")}</div>
      <div class="cb-menu-item" data-tab="timeline"><i class="fas fa-history"></i> ${game.i18n.localize("CLUEBOOK.Board.CreateTimeline")}</div>
      <div class="cb-menu-item" data-tab="gallery"><i class="fas fa-camera-retro"></i> ${game.i18n.localize("CLUEBOOK.Board.CreateGallery")}</div>
      <div class="cb-menu-item" data-tab="labels"><i class="fas fa-heading"></i> ${game.i18n.localize("CLUEBOOK.Board.CreateLabel")}</div>
      <div class="cb-menu-item" data-tab="pins"><i class="fas fa-thumbtack"></i> ${game.i18n.localize("CLUEBOOK.Board.CreatePin")}</div>
    `;
    menu.replaceChildren(...new DOMParser().parseFromString(rawHTML, "text/html").body.childNodes);

    document.body.appendChild(menu);
    ThemeService.applyToElement(menu, this.state.activeWorkspace);

    menu.style.left = `${ev.clientX}px`;
    menu.style.top = `${ev.clientY}px`;

    const closeMenu = () => {
      menu.remove();
      document.removeEventListener('click', closeMenu);
      document.removeEventListener('contextmenu', closeMenu);
    };

    setTimeout(() => {
      document.addEventListener('click', closeMenu);
      document.addEventListener('contextmenu', closeMenu);
    }, 10);

    const board = this.element.querySelector('.board-canvas');
    const entriesList = board.querySelector('.entries-list');
    const rect = entriesList.getBoundingClientRect();
    const boardX = Math.round((ev.clientX - rect.left) / currentZoom);
    const boardY = Math.round((ev.clientY - rect.top) / currentZoom);

    menu.addEventListener('click', async (menuEv) => {
      menuEv.stopPropagation();
      const actionEl = menuEv.target.closest('.cb-menu-item');
      if (!actionEl) return;
      
      const targetTab = actionEl.dataset.tab;
      closeMenu();

      if (targetTab === "paste-ink") {
        this._boardInkController?.pasteClipboard({ worldPoint: [boardX, boardY] });
        return;
      }

      const id = foundry.utils.randomID();
      const newEntry = this._getEmptyEntryForTab(targetTab);
      newEntry.sort = 9999;
      newEntry.onBoard = true;
      newEntry.boardX = boardX;
      newEntry.boardY = boardY;
      if (targetTab === "gallery") {
        newEntry.rotation = getRandomPhotoTilt();
      }
      
      await WorkspaceRepository.saveEntry(this.state.activeWorkspace, targetTab, id, newEntry);
      await this.render({ parts: ["tabs", "content"] });
      
      const data = this._getWorkspaceData()?.[targetTab]?.[id] || newEntry;
      
      new ClueBookEditDialog({
        entry: data,
        sourceTab: targetTab,
        entryId: id,
        workspace: this.state.activeWorkspace,
        onSave: async (savedData) => {
          const flagUpdates = {};
          for (const [key, value] of Object.entries(savedData)) {
            flagUpdates[`flags.ClueBook.data.${targetTab}.${id}.${key}`] = value;
          }
          await this._updateWorkspaceData(flagUpdates);
          this.render({ parts: ["tabs", "content"] });
        }
      }).render(true);
    });
  }

  async _createLink(sourceId, targetId) {
    if (this.state.isReadOnly) return;
    let links = this._getWorkspaceLinks();
    const [a, b] = [sourceId, targetId].sort();
    const key = `${a}_${b}`;
    
    if (links[key]) return;

    const newLink = { source: sourceId, target: targetId, label: "", style: "solid", color: "" };
    await this._updateWorkspaceData({ [`flags.ClueBook.data.links.${key}`]: newLink });
    
    this.render();
  }

  async _deleteLink(s, t) {
    if (this.state.isReadOnly) return;
    const proceed = await foundry.applications.api.DialogV2.confirm({
      window: { title: game.i18n.localize("CLUEBOOK.Board.DeleteLinkTitle") },
      content: `<p>${game.i18n.localize("CLUEBOOK.Board.DeleteLinkConfirm")}</p>`,
      rejectClose: false
    });

    if (!proceed) return;

    let links = this._getWorkspaceLinks();
    let key = null;
    const [a, b] = [String(s), String(t)].sort();
    const sortedKey = `${a}_${b}`;
    
    if (links[sortedKey]) {
      key = sortedKey;
    } else {
      for (let k in links) {
        const l = links[k];
        if ((String(l.source) === String(s) && String(l.target) === String(t)) || 
            (String(l.source) === String(t) && String(l.target) === String(s))) {
          key = k;
          break;
        }
      }
    }

    if (!key) return;
    
    const updates = {};
    assignDeletion(updates, "flags.ClueBook.data.links", key);
    await this._updateWorkspaceData(updates);
    this.render({ parts: ["content"] });
  }

  async _editConnectionSettings(s, t) {
    if (this.state.isReadOnly) return;
    let links = this._getWorkspaceLinks();
    let link = null;
    let key = null;
    const [a, b] = [String(s), String(t)].sort();
    const sortedKey = `${a}_${b}`;
    
    if (links[sortedKey]) {
      key = sortedKey;
      link = links[sortedKey];
    } else {
      for (let k in links) {
        const l = links[k];
        if ((String(l.source) === String(s) && String(l.target) === String(t)) || 
            (String(l.source) === String(t) && String(l.target) === String(s))) {
          key = k;
          link = l;
          break;
        }
      }
    }
    
    if (!link) return;

    const esc = (str) => foundry.utils?.escapeHTML ? foundry.utils.escapeHTML(String(str ?? "")) : String(str ?? "");
    const currentLabel = esc(link.label || "");
    const currentColor = /^#[0-9a-fA-F]{6}$/.test(link.color || "") ? link.color : "";
    const currentStyle = link.style || "solid";
    
    const html = `
      <div class="cb-board-link-dialog">
        <div class="cb-link-setting">
          <label>${game.i18n.localize("CLUEBOOK.Board.LinkLabel")}</label>
          <input type="text" name="label" value="${currentLabel}">
        </div>
        <div class="cb-link-setting">
          <label>${game.i18n.localize("CLUEBOOK.Board.LinkStyleLabel")}</label>
          <select name="style">
            <option value="solid" ${currentStyle === 'solid' ? 'selected' : ''}>${game.i18n.localize("CLUEBOOK.Settings.LinkStyleSolid")}</option>
            <option value="dashed" ${currentStyle === 'dashed' ? 'selected' : ''}>${game.i18n.localize("CLUEBOOK.Settings.LinkStyleDashed")}</option>
            <option value="dotted" ${currentStyle === 'dotted' ? 'selected' : ''}>${game.i18n.localize("CLUEBOOK.Settings.LinkStyleDotted")}</option>
          </select>
        </div>
        <div class="cb-link-setting">
          <label>${game.i18n.localize("CLUEBOOK.Board.LinkColorLabel")}</label>
          <div class="cb-color-presets">
             <div class="cb-color-preset" style="background: #ffffff;" data-c="#ffffff" title="${game.i18n.localize("CLUEBOOK.Board.ColorPresetDefault")}"></div>
             <div class="cb-color-preset" style="background: #f44336;" data-c="#f44336" title="${game.i18n.localize("CLUEBOOK.Board.ColorPresetHostile")}"></div>
             <div class="cb-color-preset" style="background: #4caf50;" data-c="#4caf50" title="${game.i18n.localize("CLUEBOOK.Board.ColorPresetFriendly")}"></div>
             <div class="cb-color-preset" style="background: #2196f3;" data-c="#2196f3"></div>
             <div class="cb-color-preset" style="background: #ff9800;" data-c="#ff9800"></div>
             <div class="cb-color-preset" style="background: #9c27b0;" data-c="#9c27b0"></div>
             <div class="cb-color-preset" style="background: #9e9e9e;" data-c="#9e9e9e"></div>
          </div>
          <input type="color" name="color" value="${currentColor || '#ffffff'}">
        </div>
      </div>
    `;

    const result = await foundry.applications.api.DialogV2.wait({
      classes: ["cluebook-window"],
      window: { title: game.i18n.localize("CLUEBOOK.Board.LinkSettingsTitle") },
      content: html,
      render: (event, dialog) => {
        const root = dialog.element ?? dialog;
        root.querySelectorAll('.cb-color-preset').forEach(preset => {
          preset.addEventListener('click', () => {
            const colorInput = root.querySelector('input[type="color"][name="color"]');
            if (colorInput && preset.dataset.c) colorInput.value = preset.dataset.c;
          });
        });
      },
      buttons: [
        {
          action: "save",
          icon: "fas fa-save",
          label: game.i18n.localize("CLUEBOOK.AppActions.Save"),
          default: true,
          callback: (event, button, dialog) => {
            return {
              action: "save",
              label: button.form.elements.label.value,
              style: button.form.elements.style.value,
              color: button.form.elements.color.value
            };
          }
        },
        {
          action: "delete",
          icon: "fas fa-trash",
          label: game.i18n.localize("CLUEBOOK.Board.DeleteLink"),
          callback: () => ({ action: "delete" })
        }
      ],
      rejectClose: false
    });

    if (!result) return;

    if (result.action === "delete") {
      const updates = {};
      assignDeletion(updates, "flags.ClueBook.data.links", key);
      await this._updateWorkspaceData(updates);
    } else {
      const updateData = {};
      updateData[`flags.ClueBook.data.links.${key}.label`] = result.label.trim() === "" ? "" : result.label.trim();
      updateData[`flags.ClueBook.data.links.${key}.style`] = result.style;
      updateData[`flags.ClueBook.data.links.${key}.color`] = (result.color === "#ffffff") ? "" : result.color;
      await this._updateWorkspaceData(updateData);
    }

    this.render({ parts: ["content"] });
  }
};
