import {
  ENTRY_TABS,
  isEntryTab,
  assignDeletion,
  sanitizeEntryForStorage,
  ClueBookFolderModel,
  ClueBookLinkModel
} from "../data-models.js";
import { WorkspaceRepository } from "./workspace-repository.js";
import { WorkspaceAccessService } from "./workspace-access-service.js";
import { TimeService } from "./time-service.js";
import { TextEnrichmentService } from "./text-enrichment-service.js";

const TEXT_FIELDS = ["text", "note", "event", "gmNotes", "subtitle", "owner", "location", "attitude"];
const RESERVED_ENTRY_KEYS = new Set(["id", "tab", "type", "action", "links", "relatedTo", "folder"]);
const TAG_PALETTE = ["#7b61ff", "#2196f3", "#4caf50", "#ff9800", "#e91e63", "#00bcd4"];
const VALID_ID_RE = /^[a-zA-Z0-9]{16}$/;
const AI_MENTION_AT_RE = /@\[([^\]|]+)(?:\|([^\]]*))?\]/g;
const AI_MENTION_BRACKET_RE = /\[\[([^\]|]+)\|([^\]]+)\]\]/g;

/**
 * Pure domain service for ClueBook JSON import/export, diff planning,
 * dirty AI JSON sanitization, smart board auto-layout, 2-mode AI prompt
 * generation, and isolated one-click import rollback (separate from Ctrl+Z).
 */
export class ImportExportService {
  static #rollbackSnapshots = new Map();

  /**
   * Saves a pre-import rollback snapshot for a workspace (isolated from UndoService / Ctrl+Z).
   * @param {string} workspaceId
   * @param {{ rollbackUpdates: Record<string, any>, summary: Object, timestamp?: number }} snapshot
   */
  static saveRollbackSnapshot(workspaceId, snapshot) {
    if (!workspaceId || !snapshot?.rollbackUpdates || Object.keys(snapshot.rollbackUpdates).length === 0) return;
    this.#rollbackSnapshots.set(workspaceId, {
      timestamp: snapshot.timestamp || Date.now(),
      summary: snapshot.summary || {},
      rollbackUpdates: foundry.utils.deepClone(snapshot.rollbackUpdates)
    });
  }

  /**
   * Gets the stored rollback snapshot for a workspace, or null if none exists.
   * @param {string} workspaceId
   * @returns {{ timestamp: number, summary: Object, rollbackUpdates: Record<string, any> }|null}
   */
  static getRollbackSnapshot(workspaceId) {
    return this.#rollbackSnapshots.get(workspaceId) || null;
  }

  /**
   * Clears the stored rollback snapshot for a workspace.
   * @param {string} workspaceId
   */
  static clearRollbackSnapshot(workspaceId) {
    this.#rollbackSnapshots.delete(workspaceId);
  }

  /**
   * Strips BOM, markdown code fences, surrounding prose, // and /* *\/ comments,
   * and trailing commas outside string literals without corrupting URLs like https://.
   * @param {string} rawStr
   * @returns {{ ok: true, data: any, wasCleaned: boolean } | { ok: false, error: string }}
   */
  static cleanAndParseJSON(rawStr) {
    if (typeof rawStr !== "string") {
      return { ok: false, error: "Input is not a string." };
    }

    let cleaned = rawStr.replace(/^\uFEFF/, "").trim();
    if (!cleaned) {
      return { ok: false, error: "Empty JSON input." };
    }

    const original = cleaned;

    // 1. Try direct parse first for clean JSON
    try {
      return { ok: true, data: JSON.parse(cleaned), wasCleaned: cleaned !== rawStr };
    } catch (_) {
      // Fall through to cleanup
    }

    // 2. Unwrap markdown code fence (even if prose surrounds it)
    const fenceMatch = cleaned.match(/```(?:json|JSON|javascript|js)?\s*([\s\S]*?)```/);
    if (fenceMatch) {
      cleaned = fenceMatch[1].trim();
    }

    // 3. Extract outermost balanced {...} or [...] if surrounded by prose
    if (!cleaned.startsWith("{") && !cleaned.startsWith("[")) {
      const extracted = this.#extractOuterJsonBlock(cleaned);
      if (extracted) cleaned = extracted;
    } else {
      const extracted = this.#extractOuterJsonBlock(cleaned);
      if (extracted && extracted.length < cleaned.length) cleaned = extracted;
    }

    // 4. Strip JS comments and trailing commas using string-aware scanner
    cleaned = this.#stripCommentsAndTrailingCommas(cleaned).trim();

    try {
      return { ok: true, data: JSON.parse(cleaned), wasCleaned: cleaned !== original };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  /**
   * Normalizes text for case/whitespace/markup-insensitive matching.
   * @param {string} str
   * @returns {string}
   */
  static normalizeKey(str) {
    if (!str) return "";
    return TextEnrichmentService.stripToPlainText(String(str))
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Extracts the canonical matching title for an entry across all 8 tabs.
   * @param {string} tab
   * @param {Object} entry
   * @returns {string}
   */
  static getEntryMatchTitle(tab, entry) {
    if (!entry || typeof entry !== "object") return "";
    switch (tab) {
      case "notes":
        return String(entry.name || entry.text || "");
      case "npc":
      case "locations":
        return String(entry.name || "");
      case "quests":
        return String(entry.text || entry.name || "");
      case "timeline":
        return String(entry.event || entry.name || "");
      case "gallery":
        return String(entry.caption || entry.name || entry.img || "");
      case "labels":
        return String(entry.name || entry.text || "");
      case "pins":
        return String(entry.name || entry.note || "");
      default:
        return String(entry.name || entry.text || entry.event || entry.caption || "");
    }
  }

  /**
   * Produces a concise plain-text display title for previews and board manifests.
   * @param {string} tab
   * @param {Object} entry
   * @param {number} [maxLen=60]
   * @returns {string}
   */
  static getEntryDisplayTitle(tab, entry, maxLen = 60) {
    const raw = TextEnrichmentService.stripToPlainText(this.getEntryMatchTitle(tab, entry));
    if (!raw) return game.i18n?.localize?.("CLUEBOOK.Entry.Untitled") || "(Untitled)";
    return raw.length > maxLen ? `${raw.slice(0, maxLen - 1).trimEnd()}…` : raw;
  }

  /**
   * Recursively serializes a value with sorted object keys for deterministic equality diffing.
   * @param {any} value
   * @returns {string}
   */
  static stableStringify(value) {
    if (value === null || typeof value !== "object") {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return `[${value.map(v => this.stableStringify(v)).join(",")}]`;
    }
    const keys = Object.keys(value).sort();
    const parts = keys.map(k => `${JSON.stringify(k)}:${this.stableStringify(value[k])}`);
    return `{${parts.join(",")}}`;
  }

  /**
   * Dry-runs an import against a workspace and builds a minimal diff update plan,
   * surgical rollback updates, human-readable change list, and warning list.
   * @param {Object|Array} parsed
   * @param {string} wsId
   * @param {{ isGM?: boolean, autoLayout?: boolean }} [options={}]
   * @returns {{
   *   updates: Record<string, any>,
   *   rollbackUpdates: Record<string, any>,
   *   summary: {
   *     entriesCreated: number,
   *     entriesUpdated: number,
   *     entriesDeleted: number,
   *     entriesSkipped: number,
   *     foldersCreated: number,
   *     foldersUpdated: number,
   *     foldersDeleted: number,
   *     foldersSkipped: number,
   *     tagsCreated: number,
   *     tagsUpdated: number,
   *     tagsDeleted: number,
   *     linksCreated: number,
   *     linksUpdated: number,
   *     linksDeleted: number,
   *     linksSkipped: number,
   *     mentionsResolved: number
   *   },
   *   changes: Array<{ kind: "create"|"update"|"delete", entity: "entry"|"folder"|"tag"|"link", tab?: string, title: string }>,
   *   warnings: Array<string>,
   *   hasChanges: boolean
   * }}
   */
  static planImport(parsed, wsId, { isGM = false, autoLayout = true } = {}) {
    const normalizedInput = this.#normalizePayload(parsed);
    const existingData = WorkspaceRepository.getData(wsId) || {};
    const existingSettings = WorkspaceRepository.getSettings(wsId) || {};

    const existingFolders = foundry.utils.deepClone(existingData.folders || {});
    const existingTags = foundry.utils.deepClone(existingSettings.tags || {});
    const existingLinks = foundry.utils.deepClone(existingData.links || {});

    const updates = {};
    const rollbackUpdates = {};
    const changes = [];
    const warnings = [];
    const summary = {
      entriesCreated: 0,
      entriesUpdated: 0,
      entriesDeleted: 0,
      entriesSkipped: 0,
      foldersCreated: 0,
      foldersUpdated: 0,
      foldersDeleted: 0,
      foldersSkipped: 0,
      tagsCreated: 0,
      tagsUpdated: 0,
      tagsDeleted: 0,
      linksCreated: 0,
      linksUpdated: 0,
      linksDeleted: 0,
      linksSkipped: 0,
      mentionsResolved: 0
    };

    const t = (key, data) => {
      if (!globalThis.game?.i18n) return key;
      return data ? game.i18n.format(key, data) : game.i18n.localize(key);
    };

    const setRollback = (path, existed, previousValue) => {
      if (path in rollbackUpdates) return;
      if (existed) {
        rollbackUpdates[path] = foundry.utils.deepClone(previousValue);
      } else {
        const lastDot = path.lastIndexOf(".");
        const parentPath = path.slice(0, lastDot);
        const key = path.slice(lastDot + 1);
        assignDeletion(rollbackUpdates, parentPath, key);
      }
    };

    const generateId = (reservedSet) => {
      let id = foundry.utils.randomID();
      while (reservedSet.has(id)) {
        id = foundry.utils.randomID();
      }
      return id;
    };

    // -------------------------------------------------------------------------
    // 1. Folders (match by ID, fallback tab + normalized name)
    // -------------------------------------------------------------------------
    const workingFolders = foundry.utils.deepClone(existingFolders);
    const folderIdMap = {}; // rawId -> realId
    const folderTabNameMap = new Map(); // `${tab}::${normName}` -> folderId
    const deletedFolderIds = new Set();
    const usedFolderIds = new Set(Object.keys(existingFolders));

    for (const [fId, fObj] of Object.entries(existingFolders)) {
      if (!fObj || typeof fObj !== "object") continue;
      const key = `${fObj.tab || "notes"}::${this.normalizeKey(fObj.name)}`;
      if (this.normalizeKey(fObj.name) && !folderTabNameMap.has(key)) {
        folderTabNameMap.set(key, fId);
      }
    }

    for (const rawFolder of normalizedInput.folders) {
      if (!rawFolder || typeof rawFolder !== "object") continue;
      const action = String(rawFolder.action || "").toLowerCase();
      const rawId = rawFolder.id ? String(rawFolder.id).trim() : "";
      const rawTab = isEntryTab(rawFolder.tab) ? rawFolder.tab : "";
      const normName = this.normalizeKey(rawFolder.name);

      let matchedId = null;
      if (rawId && existingFolders[rawId] && !deletedFolderIds.has(rawId)) {
        matchedId = rawId;
      } else if (rawTab && normName) {
        const byName = folderTabNameMap.get(`${rawTab}::${normName}`);
        if (byName && !deletedFolderIds.has(byName)) matchedId = byName;
      }

      if (action === "delete" || action === "remove") {
        if (!matchedId) {
          warnings.push(t("CLUEBOOK.ImportExport.WarnFolderNotFound", { name: rawFolder.name || rawId || "?" }));
          continue;
        }
        const fPath = `flags.ClueBook.data.folders.${matchedId}`;
        setRollback(fPath, true, existingFolders[matchedId]);
        assignDeletion(updates, "flags.ClueBook.data.folders", matchedId);
        deletedFolderIds.add(matchedId);
        delete workingFolders[matchedId];
        summary.foldersDeleted++;
        changes.push({ kind: "delete", entity: "folder", tab: existingFolders[matchedId]?.tab, title: existingFolders[matchedId]?.name || matchedId });
        continue;
      }

      if (matchedId) {
        const prevSanitized = new ClueBookFolderModel(foundry.utils.deepClone(existingFolders[matchedId])).toObject();
        const merged = foundry.utils.deepClone(workingFolders[matchedId] || existingFolders[matchedId]);
        const allowedKeys = isGM
          ? ["name", "tab", "color", "position", "sort", "isCollapsed", "isHidden", "visibleTo"]
          : ["name", "tab", "color", "position", "sort", "isCollapsed"];
        for (const k of allowedKeys) {
          if (rawFolder[k] !== undefined) {
            merged[k] = rawFolder[k];
          }
        }
        if (rawFolder.tab && !isEntryTab(rawFolder.tab)) {
          merged.tab = prevSanitized.tab;
        }
        const nextSanitized = new ClueBookFolderModel(merged).toObject();
        if (rawId) folderIdMap[rawId] = matchedId;
        folderTabNameMap.set(`${nextSanitized.tab}::${this.normalizeKey(nextSanitized.name)}`, matchedId);

        if (this.stableStringify(nextSanitized) === this.stableStringify(prevSanitized)) {
          summary.foldersSkipped++;
          continue;
        }
        workingFolders[matchedId] = nextSanitized;
        const fPath = `flags.ClueBook.data.folders.${matchedId}`;
        setRollback(fPath, true, existingFolders[matchedId]);
        updates[fPath] = nextSanitized;
        summary.foldersUpdated++;
        changes.push({ kind: "update", entity: "folder", tab: nextSanitized.tab, title: nextSanitized.name || matchedId });
      } else {
        if (action === "update" || action === "edit") {
          warnings.push(t("CLUEBOOK.ImportExport.WarnFolderNotFound", { name: rawFolder.name || rawId || "?" }));
          continue;
        }
        const newFolderId = (VALID_ID_RE.test(rawId) && !usedFolderIds.has(rawId)) ? rawId : generateId(usedFolderIds);
        usedFolderIds.add(newFolderId);
        if (rawId) folderIdMap[rawId] = newFolderId;

        const cleanInput = foundry.utils.deepClone(rawFolder);
        delete cleanInput.id;
        delete cleanInput.action;
        if (!isEntryTab(cleanInput.tab)) cleanInput.tab = "notes";
        if (!isGM) {
          cleanInput.isHidden = false;
          cleanInput.visibleTo = [];
        }
        const nextSanitized = new ClueBookFolderModel(cleanInput).toObject();
        workingFolders[newFolderId] = nextSanitized;
        if (this.normalizeKey(nextSanitized.name)) {
          folderTabNameMap.set(`${nextSanitized.tab}::${this.normalizeKey(nextSanitized.name)}`, newFolderId);
        }
        const fPath = `flags.ClueBook.data.folders.${newFolderId}`;
        setRollback(fPath, false, null);
        updates[fPath] = nextSanitized;
        summary.foldersCreated++;
        changes.push({ kind: "create", entity: "folder", tab: nextSanitized.tab, title: nextSanitized.name || newFolderId });
      }
    }

    const resolveFolderId = (tab, rawFolderId, rawFolderName) => {
      if (rawFolderId !== undefined) {
        const fid = String(rawFolderId || "").trim();
        if (!fid) return "";
        if (folderIdMap[fid]) return folderIdMap[fid];
        if (workingFolders[fid] && !deletedFolderIds.has(fid)) return fid;
        return "";
      }
      if (typeof rawFolderName === "string") {
        const norm = this.normalizeKey(rawFolderName);
        if (!norm) return "";
        const exact = folderTabNameMap.get(`${tab}::${norm}`);
        if (exact && !deletedFolderIds.has(exact)) return exact;
        // Fallback: search any tab with matching folder name
        for (const [fid, fObj] of Object.entries(workingFolders)) {
          if (!deletedFolderIds.has(fid) && this.normalizeKey(fObj?.name) === norm) {
            return fid;
          }
        }
      }
      return undefined;
    };

    // -------------------------------------------------------------------------
    // 2. Tags (match by ID, fallback normalized name)
    // -------------------------------------------------------------------------
    const workingTags = foundry.utils.deepClone(existingTags);
    const tagIdMap = {}; // rawId or rawName -> realId
    const usedTagIds = new Set(Object.keys(existingTags));
    let colorIdx = Object.keys(existingTags).length;

    const findTagByName = (nameStr) => {
      const norm = this.normalizeKey(nameStr);
      if (!norm) return null;
      return Object.values(workingTags).find(tg => tg && this.normalizeKey(tg.name) === norm) || null;
    };

    const ensureTag = (rawTag) => {
      if (!rawTag) return null;
      if (typeof rawTag === "string") {
        const str = rawTag.trim();
        if (!str) return null;
        if (tagIdMap[str]) return tagIdMap[str];
        if (workingTags[str]) return str;
        const match = findTagByName(str);
        if (match) {
          tagIdMap[str] = match.id;
          return match.id;
        }
        const newTagId = generateId(usedTagIds);
        usedTagIds.add(newTagId);
        const tagObj = {
          id: newTagId,
          name: str,
          color: TAG_PALETTE[colorIdx++ % TAG_PALETTE.length],
          isSecret: false
        };
        workingTags[newTagId] = tagObj;
        tagIdMap[str] = newTagId;
        const tPath = `flags.ClueBook.settings.tags.${newTagId}`;
        setRollback(tPath, false, null);
        updates[tPath] = tagObj;
        summary.tagsCreated++;
        changes.push({ kind: "create", entity: "tag", title: tagObj.name });
        return newTagId;
      }
      return null;
    };

    for (const rawTag of normalizedInput.tags) {
      if (!rawTag) continue;
      if (typeof rawTag === "string") {
        ensureTag(rawTag);
        continue;
      }
      if (typeof rawTag !== "object") continue;

      const action = String(rawTag.action || "").toLowerCase();
      const rawId = rawTag.id ? String(rawTag.id).trim() : "";
      const tagName = typeof rawTag.name === "string" ? rawTag.name.trim() : "";
      const matched = (rawId && workingTags[rawId]) ? workingTags[rawId] : (tagName ? findTagByName(tagName) : null);

      if (action === "delete" || action === "remove") {
        if (!matched) continue;
        const tPath = `flags.ClueBook.settings.tags.${matched.id}`;
        setRollback(tPath, Boolean(existingTags[matched.id]), existingTags[matched.id] || null);
        assignDeletion(updates, "flags.ClueBook.settings.tags", matched.id);
        delete workingTags[matched.id];
        summary.tagsDeleted++;
        changes.push({ kind: "delete", entity: "tag", title: matched.name || matched.id });
        continue;
      }

      if (matched) {
        if (rawId) tagIdMap[rawId] = matched.id;
        if (tagName) tagIdMap[tagName] = matched.id;
        const prev = existingTags[matched.id] || matched;
        const nextTag = foundry.utils.deepClone(matched);
        if (tagName) nextTag.name = tagName;
        if (typeof rawTag.color === "string" && rawTag.color.trim()) nextTag.color = rawTag.color.trim();
        if (isGM && rawTag.isSecret !== undefined) nextTag.isSecret = Boolean(rawTag.isSecret);

        if (this.stableStringify(nextTag) !== this.stableStringify(prev)) {
          workingTags[matched.id] = nextTag;
          const tPath = `flags.ClueBook.settings.tags.${matched.id}`;
          setRollback(tPath, Boolean(existingTags[matched.id]), existingTags[matched.id] || null);
          updates[tPath] = nextTag;
          summary.tagsUpdated++;
          changes.push({ kind: "update", entity: "tag", title: nextTag.name || matched.id });
        }
      } else {
        if (!tagName) continue;
        const newTagId = (VALID_ID_RE.test(rawId) && !usedTagIds.has(rawId)) ? rawId : generateId(usedTagIds);
        usedTagIds.add(newTagId);
        const tagObj = {
          id: newTagId,
          name: tagName,
          color: (typeof rawTag.color === "string" && rawTag.color.trim())
            ? rawTag.color.trim()
            : TAG_PALETTE[colorIdx++ % TAG_PALETTE.length],
          isSecret: Boolean(isGM && rawTag.isSecret)
        };
        workingTags[newTagId] = tagObj;
        if (rawId) tagIdMap[rawId] = newTagId;
        tagIdMap[tagName] = newTagId;
        const tPath = `flags.ClueBook.settings.tags.${newTagId}`;
        setRollback(tPath, false, null);
        updates[tPath] = tagObj;
        summary.tagsCreated++;
        changes.push({ kind: "create", entity: "tag", title: tagObj.name });
      }
    }

    // -------------------------------------------------------------------------
    // 3. Entries — Index Existing (Variant A: exact ID, fallback tab + normTitle)
    // -------------------------------------------------------------------------
    const existingById = new Map(); // id -> { tab, raw, sanitized }
    const existingByTabTitle = new Map(); // `${tab}::${normTitle}` -> Array<id>
    const usedEntryIds = new Set();

    for (const tabKey of ENTRY_TABS) {
      const tabDict = existingData[tabKey];
      if (!tabDict || typeof tabDict !== "object") continue;
      for (const [id, raw] of Object.entries(tabDict)) {
        if (!raw || typeof raw !== "object") continue;
        usedEntryIds.add(id);
        const sanitized = sanitizeEntryForStorage(tabKey, raw);
        existingById.set(id, { tab: tabKey, raw, sanitized });
        const normTitle = this.normalizeKey(this.getEntryMatchTitle(tabKey, raw));
        if (normTitle) {
          const mapKey = `${tabKey}::${normTitle}`;
          if (!existingByTabTitle.has(mapKey)) existingByTabTitle.set(mapKey, []);
          existingByTabTitle.get(mapKey).push(id);
        }
      }
    }

    const idMap = {}; // rawId -> realId
    const claimedExistingIds = new Set();
    const deletedEntryIds = new Set();
    const pendingEntries = new Map(); // realId -> { tab, data, isNew, existingSanitized, existingRaw, hasExplicitCoords }
    const pendingInlineLinks = []; // { sourceId, sourceTab, rawLink }

    const collectInlineLinks = (sourceId, sourceTab, rawEntry) => {
      if (Array.isArray(rawEntry.relatedTo)) {
        for (const rel of rawEntry.relatedTo) {
          pendingInlineLinks.push({ sourceId, sourceTab, rawLink: rel });
        }
      }
      if (Array.isArray(rawEntry.links)) {
        for (const rel of rawEntry.links) {
          pendingInlineLinks.push({ sourceId, sourceTab, rawLink: rel });
        }
      }
    };

    const hasFiniteCoord = (val) => {
      if (val === undefined || val === null || val === "") return false;
      return Number.isFinite(Number(val));
    };

    for (const rawEntry of normalizedInput.entries) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const action = String(rawEntry.action || "").toLowerCase();
      const rawId = rawEntry.id !== undefined && rawEntry.id !== null ? String(rawEntry.id).trim() : "";
      const rawTabCandidate = rawEntry.tab || rawEntry.type || "";
      const rawTab = isEntryTab(rawTabCandidate) ? rawTabCandidate : "";

      // Variant A match priority: (1) exact ID, (2) tab + normalizedTitle
      let matchedId = null;
      if (rawId && existingById.has(rawId) && !deletedEntryIds.has(rawId)) {
        matchedId = rawId;
      } else if (rawTab) {
        const normTitle = this.normalizeKey(this.getEntryMatchTitle(rawTab, rawEntry));
        if (normTitle) {
          const candidates = existingByTabTitle.get(`${rawTab}::${normTitle}`) || [];
          matchedId = candidates.find(cid => !claimedExistingIds.has(cid) && !deletedEntryIds.has(cid)) || null;
        }
      }

      if (action === "delete" || action === "remove") {
        if (!matchedId) {
          warnings.push(t("CLUEBOOK.ImportExport.WarnEntryNotFoundDelete", {
            title: rawEntry.name || rawEntry.text || rawEntry.event || rawId || "?"
          }));
          continue;
        }
        const ex = existingById.get(matchedId);
        const ePath = `flags.ClueBook.data.${ex.tab}.${matchedId}`;
        setRollback(ePath, true, ex.raw);
        assignDeletion(updates, `flags.ClueBook.data.${ex.tab}`, matchedId);
        deletedEntryIds.add(matchedId);
        claimedExistingIds.add(matchedId);
        pendingEntries.delete(matchedId);
        if (rawId) idMap[rawId] = matchedId;
        summary.entriesDeleted++;
        changes.push({
          kind: "delete",
          entity: "entry",
          tab: ex.tab,
          title: this.getEntryDisplayTitle(ex.tab, ex.raw)
        });
        continue;
      }

      if (matchedId) {
        const ex = existingById.get(matchedId);
        const tab = ex.tab;
        if (rawTab && rawTab !== tab) {
          warnings.push(t("CLUEBOOK.ImportExport.WarnTabMismatch", {
            title: this.getEntryDisplayTitle(tab, ex.raw),
            existingTab: tab,
            incomingTab: rawTab
          }));
        }
        claimedExistingIds.add(matchedId);
        if (rawId) idMap[rawId] = matchedId;

        // Start from previous working state if updated twice in same batch, else existing raw
        const base = pendingEntries.has(matchedId)
          ? foundry.utils.deepClone(pendingEntries.get(matchedId).data)
          : foundry.utils.deepClone(ex.raw);

        // Partial merge: copy ONLY explicitly defined incoming fields
        for (const [k, v] of Object.entries(rawEntry)) {
          if (v === undefined || RESERVED_ENTRY_KEYS.has(k)) continue;
          if (!isGM && (k === "gmNotes" || k === "isHidden" || k === "visibleTo")) continue;
          if (k === "tags" || k === "folderId") continue;
          base[k] = foundry.utils.deepClone(v);
        }

        if (rawEntry.tags !== undefined && Array.isArray(rawEntry.tags)) {
          base.tags = rawEntry.tags.map(tg => ensureTag(tg)).filter(Boolean);
        }

        const resolvedFolder = resolveFolderId(tab, rawEntry.folderId, rawEntry.folder);
        if (resolvedFolder !== undefined) {
          base.folderId = resolvedFolder;
        }

        const hasExplicitCoords = hasFiniteCoord(rawEntry.boardX) || hasFiniteCoord(rawEntry.boardY);
        pendingEntries.set(matchedId, {
          tab,
          data: base,
          isNew: false,
          existingSanitized: ex.sanitized,
          existingRaw: ex.raw,
          hasExplicitCoords
        });
        collectInlineLinks(matchedId, tab, rawEntry);
      } else {
        if (action === "update" || action === "edit") {
          warnings.push(t("CLUEBOOK.ImportExport.WarnUpdateNotFound", {
            title: rawEntry.name || rawEntry.text || rawEntry.event || rawId || "?"
          }));
          continue;
        }

        const tab = rawTab || "notes";
        const newEntryId = (VALID_ID_RE.test(rawId) && !usedEntryIds.has(rawId)) ? rawId : generateId(usedEntryIds);
        usedEntryIds.add(newEntryId);
        if (rawId) idMap[rawId] = newEntryId;

        const base = {};
        for (const [k, v] of Object.entries(rawEntry)) {
          if (v === undefined || RESERVED_ENTRY_KEYS.has(k)) continue;
          if (k === "tags" || k === "folderId") continue;
          base[k] = foundry.utils.deepClone(v);
        }
        base.type = tab;

        if (Array.isArray(rawEntry.tags)) {
          base.tags = rawEntry.tags.map(tg => ensureTag(tg)).filter(Boolean);
        }

        const resolvedFolder = resolveFolderId(tab, rawEntry.folderId, rawEntry.folder);
        if (resolvedFolder !== undefined) {
          base.folderId = resolvedFolder;
        }

        if (!isGM) {
          base.gmNotes = "";
          base.isHidden = false;
          base.visibleTo = [];
        }

        const hasExplicitCoords = hasFiniteCoord(rawEntry.boardX) && hasFiniteCoord(rawEntry.boardY);
        pendingEntries.set(newEntryId, {
          tab,
          data: base,
          isNew: true,
          existingSanitized: null,
          existingRaw: null,
          hasExplicitCoords
        });
        collectInlineLinks(newEntryId, tab, rawEntry);
      }
    }

    // -------------------------------------------------------------------------
    // 4. Unified Reference Resolver (existing non-deleted + newly created)
    // -------------------------------------------------------------------------
    const liveById = new Map(); // id -> { id, tab, data, displayName }
    const liveByTabTitle = new Map(); // `${tab}::${normTitle}` -> Array<id>
    const liveByTitle = new Map(); // normTitle -> Array<id>

    const registerLive = (id, tab, data) => {
      const displayName = this.getEntryDisplayTitle(tab, data, 120);
      liveById.set(id, { id, tab, data, displayName });
      const normTitle = this.normalizeKey(this.getEntryMatchTitle(tab, data));
      if (normTitle) {
        const ttKey = `${tab}::${normTitle}`;
        if (!liveByTabTitle.has(ttKey)) liveByTabTitle.set(ttKey, []);
        liveByTabTitle.get(ttKey).push(id);
        if (!liveByTitle.has(normTitle)) liveByTitle.set(normTitle, []);
        liveByTitle.get(normTitle).push(id);
      }
    };

    for (const [id, ex] of existingById.entries()) {
      if (deletedEntryIds.has(id)) continue;
      if (pendingEntries.has(id)) {
        const p = pendingEntries.get(id);
        registerLive(id, p.tab, p.data);
      } else {
        registerLive(id, ex.tab, ex.raw);
      }
    }
    for (const [id, p] of pendingEntries.entries()) {
      if (!liveById.has(id)) {
        registerLive(id, p.tab, p.data);
      }
    }

    const resolveRef = (rawRef, preferredTab = "") => {
      const ref = String(rawRef || "").trim();
      if (!ref) return null;

      // 1. Mapped raw ID
      if (idMap[ref] && liveById.has(idMap[ref])) return liveById.get(idMap[ref]);
      // 2. Direct live ID
      if (liveById.has(ref)) return liveById.get(ref);

      // 3. "tab:Name" format
      const colonIdx = ref.indexOf(":");
      if (colonIdx > 0) {
        const maybeTab = ref.slice(0, colonIdx).trim().toLowerCase();
        const rest = ref.slice(colonIdx + 1).trim();
        if (isEntryTab(maybeTab) && rest) {
          const norm = this.normalizeKey(rest);
          const hits = liveByTabTitle.get(`${maybeTab}::${norm}`);
          if (hits && hits.length > 0) return liveById.get(hits[0]);
        }
      }

      // 4. Preferred tab normalized title
      const normRef = this.normalizeKey(ref);
      if (!normRef) return null;
      if (preferredTab) {
        const tabHits = liveByTabTitle.get(`${preferredTab}::${normRef}`);
        if (tabHits && tabHits.length > 0) return liveById.get(tabHits[0]);
      }

      // 5. Global normalized title
      const globalHits = liveByTitle.get(normRef);
      if (globalHits && globalHits.length > 0) {
        if (globalHits.length > 1) {
          warnings.push(t("CLUEBOOK.ImportExport.WarnAmbiguousRef", { ref }));
        }
        return liveById.get(globalHits[0]);
      }

      return null;
    };

    // -------------------------------------------------------------------------
    // 5. Links (top-level + inline relatedTo/links) & Cascade Delete
    // -------------------------------------------------------------------------
    const workingLinks = foundry.utils.deepClone(existingLinks);
    const linkedNeighbors = new Map(); // id -> Set<id>
    const addNeighbor = (a, b) => {
      if (!linkedNeighbors.has(a)) linkedNeighbors.set(a, new Set());
      if (!linkedNeighbors.has(b)) linkedNeighbors.set(b, new Set());
      linkedNeighbors.get(a).add(b);
      linkedNeighbors.get(b).add(a);
    };

    for (const [lid, lObj] of Object.entries(existingLinks)) {
      if (!lObj?.source || !lObj?.target) continue;
      if (deletedEntryIds.has(lObj.source) || deletedEntryIds.has(lObj.target)) {
        const lPath = `flags.ClueBook.data.links.${lid}`;
        setRollback(lPath, true, existingLinks[lid]);
        assignDeletion(updates, "flags.ClueBook.data.links", lid);
        delete workingLinks[lid];
        summary.linksDeleted++;
        changes.push({
          kind: "delete",
          entity: "link",
          title: lObj.label || `${lObj.source} ↔ ${lObj.target}`
        });
      } else {
        addNeighbor(lObj.source, lObj.target);
      }
    }

    const allRawLinks = [
      ...normalizedInput.links.map(l => ({ sourceRef: l?.source, targetRef: l?.target, raw: l, sourceResolved: null })),
      ...pendingInlineLinks.map(item => ({
        sourceRef: item.sourceId,
        targetRef: typeof item.rawLink === "string" ? item.rawLink : item.rawLink?.target,
        raw: typeof item.rawLink === "object" && item.rawLink ? item.rawLink : {},
        sourceResolved: liveById.get(item.sourceId) || null
      }))
    ];

    for (const linkTask of allRawLinks) {
      if (!linkTask.targetRef) continue;
      const src = linkTask.sourceResolved || resolveRef(linkTask.sourceRef);
      const tgt = resolveRef(linkTask.targetRef);

      if (!src || !tgt) {
        warnings.push(t("CLUEBOOK.ImportExport.WarnUnresolvedLink", {
          source: String(linkTask.sourceRef || "?"),
          target: String(linkTask.targetRef || "?")
        }));
        continue;
      }
      if (src.id === tgt.id) continue;

      const [a, b] = [src.id, tgt.id].sort();
      const linkId = `${a}_${b}`;
      const action = String(linkTask.raw?.action || "").toLowerCase();

      if (action === "delete" || action === "remove") {
        if (!workingLinks[linkId]) continue;
        const lPath = `flags.ClueBook.data.links.${linkId}`;
        setRollback(lPath, Boolean(existingLinks[linkId]), existingLinks[linkId] || null);
        assignDeletion(updates, "flags.ClueBook.data.links", linkId);
        delete workingLinks[linkId];
        summary.linksDeleted++;
        changes.push({
          kind: "delete",
          entity: "link",
          title: `${src.displayName} ↔ ${tgt.displayName}`
        });
        continue;
      }

      const prevLink = workingLinks[linkId];
      const nextLink = new ClueBookLinkModel({
        source: src.id,
        target: tgt.id,
        label: linkTask.raw?.label !== undefined ? String(linkTask.raw.label || "") : (prevLink?.label || ""),
        style: linkTask.raw?.style || prevLink?.style || "solid",
        color: linkTask.raw?.color !== undefined ? String(linkTask.raw.color || "") : (prevLink?.color || "")
      }).toObject();

      addNeighbor(src.id, tgt.id);

      const canon = (l) => l ? this.stableStringify({
        pair: [l.source, l.target].sort(),
        label: l.label || "",
        style: l.style || "solid",
        color: l.color || ""
      }) : "";

      if (prevLink && canon(prevLink) === canon(nextLink)) {
        summary.linksSkipped++;
        continue;
      }

      const lPath = `flags.ClueBook.data.links.${linkId}`;
      const existedInDb = Boolean(existingLinks[linkId]);
      setRollback(lPath, existedInDb, existingLinks[linkId] || null);
      updates[lPath] = nextLink;
      workingLinks[linkId] = nextLink;
      if (prevLink) {
        summary.linksUpdated++;
        changes.push({ kind: "update", entity: "link", title: `${src.displayName} ↔ ${tgt.displayName}` });
      } else {
        summary.linksCreated++;
        changes.push({ kind: "create", entity: "link", title: `${src.displayName} ↔ ${tgt.displayName}` });
      }
    }

    // -------------------------------------------------------------------------
    // 6. Mention Remapping & AI Mention Syntax (@[Name], @[id|Label], [[ref|Label]])
    // -------------------------------------------------------------------------
    const resolveAiMentions = (text, ownerTab) => {
      if (!text || typeof text !== "string") return text;
      let out = TextEnrichmentService.remapMentionIds(text, idMap);

      out = out.replace(AI_MENTION_AT_RE, (match, rawRef, customLabel) => {
        const hit = resolveRef(rawRef, ownerTab);
        if (!hit) {
          warnings.push(t("CLUEBOOK.ImportExport.WarnUnresolvedMention", { ref: rawRef }));
          return (customLabel && customLabel.trim()) || rawRef.trim();
        }
        summary.mentionsResolved++;
        return TextEnrichmentService.createMention(hit.id, hit.displayName, (customLabel || "").trim());
      });

      out = out.replace(AI_MENTION_BRACKET_RE, (match, rawRef, customLabel) => {
        const trimmedRef = String(rawRef || "").trim();
        if (trimmedRef.startsWith("qnmention:") || trimmedRef.startsWith("/")) return match;
        const hit = resolveRef(trimmedRef, ownerTab);
        if (!hit) {
          warnings.push(t("CLUEBOOK.ImportExport.WarnUnresolvedMention", { ref: trimmedRef }));
          return (customLabel && customLabel.trim()) || trimmedRef;
        }
        summary.mentionsResolved++;
        return TextEnrichmentService.createMention(hit.id, hit.displayName, (customLabel || "").trim());
      });

      return out;
    };

    for (const p of pendingEntries.values()) {
      for (const field of TEXT_FIELDS) {
        if (typeof p.data[field] === "string" && p.data[field]) {
          p.data[field] = resolveAiMentions(p.data[field], p.tab);
        }
      }
    }

    // -------------------------------------------------------------------------
    // 7. Smart Non-Overlapping Board Auto-Layout
    // -------------------------------------------------------------------------
    if (autoLayout) {
      const CARD_W = 260;
      const CARD_H = 200;
      const PAD = 24;
      const occupied = []; // { x, y, w, h }
      const coordsById = new Map(); // id -> { x, y, w, h }

      const registerBox = (id, data) => {
        const x = Number.isFinite(Number(data?.boardX)) ? Number(data.boardX) : 100;
        const y = Number.isFinite(Number(data?.boardY)) ? Number(data.boardY) : 100;
        const w = Number.isFinite(Number(data?.boardW)) && Number(data.boardW) > 0 ? Number(data.boardW) : CARD_W;
        const h = Number.isFinite(Number(data?.boardH)) && Number(data.boardH) > 0 ? Number(data.boardH) : CARD_H;
        const box = { x, y, w, h };
        occupied.push(box);
        coordsById.set(id, box);
      };

      // Existing non-deleted board entries (using updated coords if modified)
      for (const [id, ex] of existingById.entries()) {
        if (deletedEntryIds.has(id)) continue;
        const activeData = pendingEntries.has(id) ? pendingEntries.get(id).data : ex.raw;
        if (activeData?.onBoard) {
          registerBox(id, activeData);
        }
      }

      // New board entries with explicit coords
      for (const [id, p] of pendingEntries.entries()) {
        if (p.isNew && p.data.onBoard && p.hasExplicitCoords) {
          registerBox(id, p.data);
        }
      }

      const collides = (x, y, w = CARD_W, h = CARD_H) => {
        for (const r of occupied) {
          if (x < r.x + r.w + PAD && x + w + PAD > r.x && y < r.y + r.h + PAD && y + h + PAD > r.y) {
            return true;
          }
        }
        return false;
      };

      let maxRight = 0;
      for (const r of occupied) {
        if (r.x + r.w > maxRight) maxRight = r.x + r.w;
      }
      const gridStartX = occupied.length > 0 ? Math.round(maxRight + 60) : 120;
      const gridStartY = 120;
      const gridCols = 4;
      let gridCursor = 0;

      const DIRECTIONS = [
        [1, 0], [0, 1], [-1, 0], [0, -1],
        [1, 1], [1, -1], [-1, 1], [-1, -1]
      ];

      for (const [id, p] of pendingEntries.entries()) {
        if (!p.isNew || !p.data.onBoard || p.hasExplicitCoords) continue;

        let placed = null;
        const neighbors = linkedNeighbors.get(id);
        if (neighbors) {
          for (const nId of neighbors) {
            const anchor = coordsById.get(nId);
            if (!anchor) continue;
            for (let ring = 1; ring <= 5 && !placed; ring++) {
              for (const [dx, dy] of DIRECTIONS) {
                const candX = Math.max(40, Math.round(anchor.x + dx * 300 * ring));
                const candY = Math.max(40, Math.round(anchor.y + dy * 250 * ring));
                if (!collides(candX, candY)) {
                  placed = { x: candX, y: candY };
                  break;
                }
              }
            }
            if (placed) break;
          }
        }

        if (!placed) {
          while (!placed) {
            const col = gridCursor % gridCols;
            const row = Math.floor(gridCursor / gridCols);
            gridCursor++;
            const candX = gridStartX + col * 300;
            const candY = gridStartY + row * 240;
            if (!collides(candX, candY)) {
              placed = { x: candX, y: candY };
            }
          }
        }

        p.data.boardX = placed.x;
        p.data.boardY = placed.y;
        registerBox(id, p.data);
      }
    }

    // -------------------------------------------------------------------------
    // 8. Final Entry Sanitization, Equality Diff & Rollback Snapshot
    // -------------------------------------------------------------------------
    for (const [id, p] of pendingEntries.entries()) {
      const sanitized = sanitizeEntryForStorage(p.tab, p.data);
      const ePath = `flags.ClueBook.data.${p.tab}.${id}`;

      if (!p.isNew && this.stableStringify(sanitized) === this.stableStringify(p.existingSanitized)) {
        summary.entriesSkipped++;
        continue;
      }

      if (p.isNew) {
        setRollback(ePath, false, null);
        updates[ePath] = sanitized;
        summary.entriesCreated++;
        changes.push({
          kind: "create",
          entity: "entry",
          tab: p.tab,
          title: this.getEntryDisplayTitle(p.tab, sanitized)
        });
      } else {
        setRollback(ePath, true, p.existingRaw);
        updates[ePath] = sanitized;
        summary.entriesUpdated++;
        changes.push({
          kind: "update",
          entity: "entry",
          tab: p.tab,
          title: this.getEntryDisplayTitle(p.tab, sanitized)
        });
      }
    }

    return {
      updates,
      rollbackUpdates,
      summary,
      changes,
      warnings,
      hasChanges: Object.keys(updates).length > 0
    };
  }

  /**
   * Builds the AI Data Format prompt in either "cardsOnly" or "full" mode,
   * optionally appending a compact ACL-filtered index of the current workspace.
   * @param {{ mode?: "cardsOnly"|"full", includeBoardContext?: boolean, wsId?: string, isGM?: boolean }} [options={}]
   * @returns {string}
   */
  static buildPrompt({ mode = "full", includeBoardContext = false, wsId = "personal", isGM = false } = {}) {
    const t = (key, data) => data ? game.i18n.format(key, data) : game.i18n.localize(key);

    let calendarInfo = "";
    if (TimeService.isActive()) {
      const currentTs = game.time.worldTime;
      const fmt = TimeService.formatTimestamp(currentTs);
      calendarInfo = t("CLUEBOOK.AppActions.AIPromptCalendarActive", {
        date: fmt.date,
        time: fmt.time,
        currentTs
      });
    } else {
      calendarInfo = t("CLUEBOOK.AppActions.AIPromptCalendarInactive");
    }

    const gmFieldsText = isGM ? t("CLUEBOOK.ImportExport.PromptGMFields") : "";

    const promptKey = mode === "cardsOnly"
      ? "CLUEBOOK.ImportExport.PromptCardsOnly"
      : "CLUEBOOK.ImportExport.PromptFull";

    let text = t(promptKey, {
      calendarInfo,
      gmFieldsText
    });

    if (includeBoardContext) {
      const manifest = this.buildBoardManifest(wsId, isGM);
      if (manifest) {
        text += `\n\n${manifest}`;
      }
    }

    return text;
  }

  /**
   * Generates a compact, ACL-filtered manifest of the current workspace for AI context.
   * @param {string} [wsId="personal"]
   * @param {boolean} [isGM=false]
   * @returns {string}
   */
  static buildBoardManifest(wsId = "personal", isGM = false) {
    const targetInfo = WorkspaceRepository.resolveTarget(wsId);
    if (!targetInfo.canRead) return "";

    const data = WorkspaceRepository.getData(wsId);
    const settings = WorkspaceRepository.getSettings(wsId);
    const user = isGM ? game.user : (game.user?.isGM ? { id: game.user.id, isGM: false } : game.user);
    const filtered = WorkspaceAccessService.filterWorkspaceExport(
      data,
      settings,
      user,
      Boolean(targetInfo.isShared)
    );

    if (!filtered.entries.length && !filtered.folders.length && !filtered.tags.length) {
      return "";
    }

    const t = (key) => game.i18n.localize(key);
    const lines = [t("CLUEBOOK.ImportExport.ManifestHeader")];

    if (filtered.folders.length) {
      lines.push(`\n${t("CLUEBOOK.ImportExport.ManifestFolders")}`);
      for (const f of filtered.folders) {
        lines.push(`- [${f.id}] (${f.tab || "notes"}) ${f.name || ""}`.trimEnd());
      }
    }

    if (filtered.tags.length) {
      lines.push(`\n${t("CLUEBOOK.ImportExport.ManifestTags")}`);
      for (const tg of filtered.tags) {
        lines.push(`- [${tg.id}] ${tg.name || ""}`.trimEnd());
      }
    }

    if (filtered.entries.length) {
      lines.push(`\n${t("CLUEBOOK.ImportExport.ManifestEntries")}`);
      for (const e of filtered.entries) {
        const title = this.getEntryDisplayTitle(e.tab, e, 60);
        const boardTag = e.onBoard
          ? ` [board: ${Math.round(Number(e.boardX) || 0)},${Math.round(Number(e.boardY) || 0)}]`
          : "";
        const rawBody = e.tab === "npc" || e.tab === "locations"
          ? e.note
          : (e.tab === "notes" ? e.text : (e.tab === "quests" ? "" : (e.tab === "timeline" ? "" : e.caption || e.note)));
        const plainBody = TextEnrichmentService.stripToPlainText(rawBody || "");
        const snippet = plainBody
          ? ` — ${plainBody.length > 60 ? `${plainBody.slice(0, 59).trimEnd()}…` : plainBody}`
          : "";
        lines.push(`- [${e.id}] (${e.tab}) ${title}${boardTag}${snippet}`);
      }
    }

    return lines.join("\n");
  }

  /**
   * Normalizes accepted JSON payload shapes into { entries, folders, links, tags }.
   * @param {any} parsed
   * @returns {{ entries: Array<Object>, folders: Array<Object>, links: Array<Object>, tags: Array<any> }}
   */
  static #normalizePayload(parsed) {
    const toArray = (val) => {
      if (!val) return [];
      if (Array.isArray(val)) return val;
      if (typeof val === "object") return Object.values(val);
      return [];
    };

    if (Array.isArray(parsed)) {
      return { entries: parsed, folders: [], links: [], tags: [] };
    }
    if (!parsed || typeof parsed !== "object") {
      return { entries: [], folders: [], links: [], tags: [] };
    }

    // Also allow tab-keyed exports if someone provides { notes: {...}, npc: {...} }
    let entries = toArray(parsed.entries);
    if (entries.length === 0) {
      for (const tabKey of ENTRY_TABS) {
        if (parsed[tabKey] && typeof parsed[tabKey] === "object") {
          for (const [id, item] of Object.entries(parsed[tabKey])) {
            if (item && typeof item === "object") {
              entries.push({ id: item.id || id, tab: item.tab || tabKey, ...item });
            }
          }
        }
      }
    }

    return {
      entries,
      folders: toArray(parsed.folders),
      links: toArray(parsed.links),
      tags: toArray(parsed.tags)
    };
  }

  static #extractOuterJsonBlock(str) {
    let start = -1;
    let openChar = "";
    let closeChar = "";
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === "{" || ch === "[") {
        start = i;
        openChar = ch;
        closeChar = ch === "{" ? "}" : "]";
        break;
      }
    }
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < str.length; i++) {
      const ch = str[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) return str.slice(start, i + 1);
      }
    }
    return str.slice(start);
  }

  static #stripCommentsAndTrailingCommas(str) {
    let out = "";
    let inString = false;
    let escaped = false;
    const len = str.length;

    // Pass 1: remove // and /* */ comments outside strings
    for (let i = 0; i < len; i++) {
      const ch = str[i];
      const next = str[i + 1];

      if (inString) {
        out += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }

      if (ch === '"') {
        inString = true;
        out += ch;
        continue;
      }

      if (ch === "/" && next === "/") {
        i += 2;
        while (i < len && str[i] !== "\n") i++;
        if (i < len) out += "\n";
        continue;
      }

      if (ch === "/" && next === "*") {
        i += 2;
        while (i < len && !(str[i] === "*" && str[i + 1] === "/")) i++;
        i++;
        continue;
      }

      out += ch;
    }

    // Pass 2: remove trailing commas before } or ] outside strings
    let finalOut = "";
    inString = false;
    escaped = false;
    for (let i = 0; i < out.length; i++) {
      const ch = out[i];
      if (inString) {
        finalOut += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        finalOut += ch;
        continue;
      }
      if (ch === ",") {
        let j = i + 1;
        while (j < out.length && /\s/.test(out[j])) j++;
        if (out[j] === "}" || out[j] === "]") {
          continue;
        }
      }
      finalOut += ch;
    }

    return finalOut;
  }
}
