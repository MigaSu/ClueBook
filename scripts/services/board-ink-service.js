import { MediaService } from "./media-service.js";
import { WorkspaceRepository } from "./workspace-repository.js";

const SOCKET_CHANNEL = "module.ClueBook";

/**
 * Pure domain & storage service for the ClueBook Board Vector Ink Layer.
 * Stores compact delta-encoded vector strokes in a per-board JSON file on disk
 * (zero bloat in Foundry DB flags) and supports 5,000–15,000+ strokes smoothly.
 */
export class BoardInkService {
  static MAX_STROKES = 15000;

  /**
   * Simplifies a polyline using Ramer-Douglas-Peucker and rounds points to integers.
   * @param {Array<[number, number]>} points
   * @param {number} [epsilon=1.5]
   * @returns {Array<[number, number]>}
   */
  static simplifyPoints(points, epsilon = 1.5) {
    if (!Array.isArray(points) || points.length === 0) return [];
    const rounded = points.map(([x, y]) => [Math.round(Number(x) || 0), Math.round(Number(y) || 0)]);
    if (rounded.length <= 2) return rounded;

    const sqEps = epsilon * epsilon;
    const sqSegDist = (p, a, b) => {
      let x = a[0];
      let y = a[1];
      let dx = b[0] - x;
      let dy = b[1] - y;
      if (dx !== 0 || dy !== 0) {
        const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
        if (t > 1) {
          x = b[0];
          y = b[1];
        } else if (t > 0) {
          x += dx * t;
          y += dy * t;
        }
      }
      dx = p[0] - x;
      dy = p[1] - y;
      return dx * dx + dy * dy;
    };

    const rdp = (pts, first, last, out) => {
      let maxDist = sqEps;
      let index = -1;
      for (let i = first + 1; i < last; i++) {
        const d = sqSegDist(pts[i], pts[first], pts[last]);
        if (d > maxDist) {
          index = i;
          maxDist = d;
        }
      }
      if (index !== -1) {
        if (index - first > 1) rdp(pts, first, index, out);
        out.push(pts[index]);
        if (last - index > 1) rdp(pts, index, last, out);
      }
    };

    const result = [rounded[0]];
    rdp(rounded, 0, rounded.length - 1, result);
    result.push(rounded[rounded.length - 1]);
    return result;
  }

  /**
   * Returns rounded end coordinates for a straight line segment.
   * When snap15Deg is true, snaps angle to the nearest 15-degree step.
   * @param {[number, number]} start
   * @param {[number, number]} end
   * @param {boolean} [snap15Deg=false]
   * @returns {[number, number]}
   */
  static snapLineEnd(start, end, snap15Deg = false) {
    const sx = Number(start?.[0]) || 0;
    const sy = Number(start?.[1]) || 0;
    const ex = Number(end?.[0]) || 0;
    const ey = Number(end?.[1]) || 0;
    if (!snap15Deg) return [Math.round(ex), Math.round(ey)];

    const dx = ex - sx;
    const dy = ey - sy;
    const dist = Math.hypot(dx, dy);
    if (dist === 0) return [Math.round(sx), Math.round(sy)];

    const step = Math.PI / 12;
    const snappedAngle = Math.round(Math.atan2(dy, dx) / step) * step;
    return [
      Math.round(sx + Math.cos(snappedAngle) * dist),
      Math.round(sy + Math.sin(snappedAngle) * dist)
    ];
  }

  /**
   * Delta-encodes [[x0,y0], [x1,y1], ...] into flat [x0, y0, dx1, dy1, ...].
   * @param {Array<[number, number]>} points
   * @returns {Array<number>}
   */
  static encodePoints(points) {
    if (!Array.isArray(points) || points.length === 0) return [];
    const out = [];
    let px = Math.round(Number(points[0][0]) || 0);
    let py = Math.round(Number(points[0][1]) || 0);
    out.push(px, py);
    for (let i = 1; i < points.length; i++) {
      const cx = Math.round(Number(points[i][0]) || 0);
      const cy = Math.round(Number(points[i][1]) || 0);
      out.push(cx - px, cy - py);
      px = cx;
      py = cy;
    }
    return out;
  }

  /**
   * Decodes flat delta-encoded [x0, y0, dx1, dy1, ...] back into [[x0,y0], ...].
   * @param {Array<number>} flat
   * @returns {Array<[number, number]>}
   */
  static decodePoints(flat) {
    if (!Array.isArray(flat) || flat.length < 2) return [];
    const out = [];
    let x = Number(flat[0]) || 0;
    let y = Number(flat[1]) || 0;
    out.push([x, y]);
    for (let i = 2; i + 1 < flat.length; i += 2) {
      x += Number(flat[i]) || 0;
      y += Number(flat[i + 1]) || 0;
      out.push([x, y]);
    }
    return out;
  }

  /**
   * Computes axis-aligned bounding box for a stroke expanded by stroke radius + pad.
   * @param {Array<[number, number]>} points
   * @param {number} [size=4]
   * @returns {{ minX: number, minY: number, maxX: number, maxY: number }}
   */
  static computeStrokeBounds(points, size = 4) {
    if (!Array.isArray(points) || points.length === 0) {
      return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const pad = Math.ceil((Number(size) || 4) / 2) + 2;
    return {
      minX: minX - pad,
      minY: minY - pad,
      maxX: maxX + pad,
      maxY: maxY + pad
    };
  }

  /**
   * Serializes runtime strokes into a compact JSON string for file storage.
   * @param {Array<Object>} strokes
   * @returns {string}
   */
  static serializeDocument(strokes) {
    const list = Array.isArray(strokes) ? strokes : [];
    const encodeTool = (t) => t === "line" ? "l" : (t === "highlighter" ? "h" : "p");
    const packed = list.map((s) => ({
      id: s.id,
      u: s.userId || "",
      t: encodeTool(s.tool),
      c: s.color || "#f8fafc",
      w: Math.max(1, Number(s.size) || 4),
      p: this.encodePoints(s.points)
    }));
    return JSON.stringify({ v: 1, s: packed });
  }

  /**
   * Deserializes a compact JSON string or object into runtime strokes with bounds.
   * @param {string|Object} raw
   * @returns {Array<Object>}
   */
  static deserializeDocument(raw) {
    let doc = raw;
    if (typeof raw === "string") {
      try {
        doc = JSON.parse(raw);
      } catch (_) {
        return [];
      }
    }
    const decodeTool = (code) => (code === "l" || code === "line")
      ? "line"
      : ((code === "h" || code === "highlighter") ? "highlighter" : "pen");
    const arr = Array.isArray(doc?.s) ? doc.s : (Array.isArray(doc) ? doc : []);
    const out = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const points = Array.isArray(item.p)
        ? (typeof item.p[0] === "number" ? this.decodePoints(item.p) : item.p)
        : (Array.isArray(item.points) ? item.points : []);
      if (points.length === 0) continue;
      const size = Math.max(1, Number(item.w ?? item.size) || 4);
      out.push({
        id: item.id || `${Date.now()}_${out.length}`,
        userId: item.u ?? item.userId ?? "",
        tool: decodeTool(item.t ?? item.tool),
        color: item.c ?? item.color ?? "#f8fafc",
        size,
        points,
        bounds: this.computeStrokeBounds(points, size),
        _path2d: null
      });
    }
    return out;
  }

  /**
   * Fast AABB + segment distance hit test for erasing or clicking a stroke.
   * @param {Object} stroke
   * @param {number} wx
   * @param {number} wy
   * @param {number} [radius=8]
   * @returns {boolean}
   */
  static hitTestStroke(stroke, wx, wy, radius = 8) {
    if (!stroke?.points?.length) return false;
    const b = stroke.bounds || this.computeStrokeBounds(stroke.points, stroke.size);
    const tol = Math.max(1, Number(radius) || 8);
    if (wx < b.minX - tol || wx > b.maxX + tol || wy < b.minY - tol || wy > b.maxY + tol) {
      return false;
    }

    const hitR = tol + (Number(stroke.size) || 4) / 2;
    const hitRSq = hitR * hitR;
    const pts = stroke.points;

    if (pts.length === 1) {
      const dx = wx - pts[0][0];
      const dy = wy - pts[0][1];
      return dx * dx + dy * dy <= hitRSq;
    }

    const distToSegSq = (px, py, ax, ay, bx, by) => {
      let x = ax;
      let y = ay;
      let dx = bx - x;
      let dy = by - y;
      if (dx !== 0 || dy !== 0) {
        const t = ((px - x) * dx + (py - y) * dy) / (dx * dx + dy * dy);
        if (t > 1) { x = bx; y = by; }
        else if (t > 0) { x += dx * t; y += dy * t; }
      }
      dx = px - x;
      dy = py - y;
      return dx * dx + dy * dy;
    };

    if (stroke.tool === "line" && pts.length >= 2) {
      const last = pts[pts.length - 1];
      return distToSegSq(wx, wy, pts[0][0], pts[0][1], last[0], last[1]) <= hitRSq;
    }

    for (let i = 0; i < pts.length - 1; i++) {
      if (distToSegSq(wx, wy, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= hitRSq) {
        return true;
      }
    }
    return false;
  }

  /**
   * Tests whether a stroke intersects a marquee selection rectangle.
   * @param {Object} stroke
   * @param {{ minX: number, minY: number, maxX: number, maxY: number }} rect
   * @returns {boolean}
   */
  static strokeIntersectsRect(stroke, rect) {
    if (!stroke?.points?.length || !rect) return false;
    const b = stroke.bounds || this.computeStrokeBounds(stroke.points, stroke.size);
    if (b.maxX < rect.minX || b.minX > rect.maxX || b.maxY < rect.minY || b.minY > rect.maxY) {
      return false;
    }

    const pointInRect = (x, y) =>
      x >= rect.minX && x <= rect.maxX && y >= rect.minY && y <= rect.maxY;

    const pts = stroke.points;
    for (let i = 0; i < pts.length; i++) {
      if (pointInRect(pts[i][0], pts[i][1])) return true;
    }

    // Check segment-rectangle edge intersections (Cohen-Sutherland style check via segment cross)
    const segCross = (ax, ay, bx, by, cx, cy, dx, dy) => {
      const ccw = (p1x, p1y, p2x, p2y, p3x, p3y) =>
        (p3y - p1y) * (p2x - p1x) > (p2y - p1y) * (p3x - p1x);
      return ccw(ax, ay, cx, cy, dx, dy) !== ccw(bx, by, cx, cy, dx, dy)
        && ccw(ax, ay, bx, by, cx, cy) !== ccw(ax, ay, bx, by, dx, dy);
    };

    const segHitsRect = (ax, ay, bx, by) => {
      if (Math.max(ax, bx) < rect.minX || Math.min(ax, bx) > rect.maxX) return false;
      if (Math.max(ay, by) < rect.minY || Math.min(ay, by) > rect.maxY) return false;
      return segCross(ax, ay, bx, by, rect.minX, rect.minY, rect.maxX, rect.minY)
        || segCross(ax, ay, bx, by, rect.maxX, rect.minY, rect.maxX, rect.maxY)
        || segCross(ax, ay, bx, by, rect.maxX, rect.maxY, rect.minX, rect.maxY)
        || segCross(ax, ay, bx, by, rect.minX, rect.maxY, rect.minX, rect.minY);
    };

    if (stroke.tool === "line" && pts.length >= 2) {
      const last = pts[pts.length - 1];
      return segHitsRect(pts[0][0], pts[0][1], last[0], last[1]);
    }

    for (let i = 0; i < pts.length - 1; i++) {
      if (segHitsRect(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1])) return true;
    }
    return false;
  }

  /**
   * Translates selected strokes in-place by rounded (dx, dy) and invalidates cached Path2D.
   * @param {Array<Object>} strokes
   * @param {Set<string>} idSet
   * @param {number} dx
   * @param {number} dy
   * @returns {number} Count of moved strokes
   */
  static translateStrokes(strokes, idSet, dx, dy) {
    const rdx = Math.round(Number(dx) || 0);
    const rdy = Math.round(Number(dy) || 0);
    if (!rdx && !rdy) return 0;
    if (!Array.isArray(strokes) || !idSet?.size) return 0;

    let moved = 0;
    for (const s of strokes) {
      if (!s || !idSet.has(s.id)) continue;
      for (let i = 0; i < s.points.length; i++) {
        s.points[i][0] += rdx;
        s.points[i][1] += rdy;
      }
      if (s.bounds) {
        s.bounds.minX += rdx;
        s.bounds.maxX += rdx;
        s.bounds.minY += rdy;
        s.bounds.maxY += rdy;
      } else {
        s.bounds = this.computeStrokeBounds(s.points, s.size);
      }
      s._path2d = null;
      moved++;
    }
    return moved;
  }

  /**
   * Recolors selected strokes in-place and returns previous color entries for undo.
   * @param {Array<Object>} strokes
   * @param {Set<string>} idSet
   * @param {string} color
   * @returns {Array<{ id: string, prevColor: string }>}
   */
  static recolorStrokes(strokes, idSet, color) {
    if (!Array.isArray(strokes) || !idSet?.size || !color) return [];
    const prev = [];
    for (const s of strokes) {
      if (!s || !idSet.has(s.id)) continue;
      if (s.color !== color) {
        prev.push({ id: s.id, prevColor: s.color || "#f8fafc" });
        s.color = color;
      }
    }
    return prev;
  }

  /**
   * Checks whether the current user can draw on a workspace board right now.
   * Players are blocked when no GM is online because Foundry requires a GM to write files.
   * @param {string} workspaceId
   * @returns {{ allowed: boolean, reason: "readOnly"|"disabled"|"gmOffline"|null }}
   */
  static canUserDraw(workspaceId) {
    const target = WorkspaceRepository.resolveTarget(workspaceId);
    if (!target.canRead || target.isReadOnly) {
      return { allowed: false, reason: "readOnly" };
    }
    const wsSettings = WorkspaceRepository.getSettings(workspaceId);
    if (wsSettings?.enableBoardInk === false) {
      return { allowed: false, reason: "disabled" };
    }
    if (!game.user?.isGM && !game.users?.activeGM) {
      return { allowed: false, reason: "gmOffline" };
    }
    return { allowed: true, reason: null };
  }

  /**
   * Returns a safe per-board filename for ink storage.
   * @param {string} workspaceId
   * @returns {string}
   */
  static getInkFilename(workspaceId) {
    const safe = (str) => String(str || "board").replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!workspaceId || workspaceId === "personal") {
      return `ink_personal_${safe(game.user?.id || "local")}.json`;
    }
    return `ink_${safe(workspaceId)}.json`;
  }

  /**
   * Loads board strokes from the JSON file referenced by flags.ClueBook.data.inkMeta.
   * @param {string} workspaceId
   * @returns {Promise<Array<Object>>}
   */
  static async loadStrokes(workspaceId) {
    try {
      const meta = WorkspaceRepository.getData(workspaceId)?.inkMeta;
      if (!meta?.file) return [];
      const sep = meta.file.includes("?") ? "&" : "?";
      const url = `${meta.file}${sep}v=${encodeURIComponent(meta.version || 0)}`;
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) return [];
      return this.deserializeDocument(await res.text());
    } catch (err) {
      console.warn("ClueBook | BoardInkService.loadStrokes failed:", err);
      return [];
    }
  }

  /**
   * Uploads compacted vector strokes JSON to disk and saves only a tiny pointer in DB flags.
   * @param {string} workspaceId
   * @param {Array<Object>} strokes
   * @param {{ layer?: "above"|"below"|null }} [options={}]
   * @returns {Promise<boolean>}
   */
  static async saveStrokes(workspaceId, strokes, { layer = null } = {}) {
    if (!this.canUserDraw(workspaceId).allowed) return false;
    try {
      const filename = this.getInkFilename(workspaceId);
      const jsonStr = this.serializeDocument(strokes);
      const uploadedPath = await MediaService.uploadInkJson(filename, jsonStr);
      if (!uploadedPath) return false;
      const existingMeta = WorkspaceRepository.getData(workspaceId)?.inkMeta || {};
      const meta = {
        file: uploadedPath,
        version: Date.now(),
        count: Array.isArray(strokes) ? strokes.length : 0,
        layer: layer || existingMeta.layer || "above"
      };
      await WorkspaceRepository.updatePaths(
        workspaceId,
        { "flags.ClueBook.data.inkMeta": meta },
        { skipUndo: true }
      );
      return true;
    } catch (err) {
      console.error("ClueBook | BoardInkService.saveStrokes failed:", err);
      return false;
    }
  }

  static #emit(payload) {
    try {
      globalThis.game?.socket?.emit(SOCKET_CHANNEL, payload);
    } catch (err) {
      console.error("ClueBook | BoardInkService socket emit error:", err);
    }
  }

  /** @param {string} workspaceId @param {Object} payload */
  static emitChunk(workspaceId, payload) {
    this.#emit({ action: "boardInkChunk", workspaceId, senderId: game.user?.id, ...payload });
  }

  /** @param {string} workspaceId @param {Object} stroke */
  static emitAdd(workspaceId, stroke) {
    const wire = {
      id: stroke.id,
      u: stroke.userId || game.user?.id || "",
      t: stroke.tool === "line" ? "l" : (stroke.tool === "highlighter" ? "h" : "p"),
      c: stroke.color || "#f8fafc",
      w: stroke.size || 4,
      p: this.encodePoints(stroke.points)
    };
    this.#emit({ action: "boardInkAdd", workspaceId, senderId: game.user?.id, stroke: wire });
  }

  /** @param {string} workspaceId @param {Array<string>} ids @param {string} color */
  static emitRecolor(workspaceId, ids, color) {
    if (!ids?.length || !color) return;
    this.#emit({ action: "boardInkRecolor", workspaceId, senderId: game.user?.id, ids, color });
  }

  /** @param {string} workspaceId @param {"above"|"below"} layer */
  static emitLayer(workspaceId, layer) {
    this.#emit({ action: "boardInkLayer", workspaceId, senderId: game.user?.id, layer });
  }

  /** @param {string} workspaceId @param {Array<string>} ids */
  static emitErase(workspaceId, ids) {
    if (!ids?.length) return;
    this.#emit({ action: "boardInkErase", workspaceId, senderId: game.user?.id, ids });
  }

  /** @param {string} workspaceId @param {Array<string>} ids @param {number} dx @param {number} dy */
  static emitMove(workspaceId, ids, dx, dy) {
    if (!ids?.length || (!dx && !dy)) return;
    this.#emit({ action: "boardInkMove", workspaceId, senderId: game.user?.id, ids, dx: Math.round(dx), dy: Math.round(dy) });
  }

  /** @param {string} workspaceId */
  static emitClear(workspaceId) {
    this.#emit({ action: "boardInkClear", workspaceId, senderId: game.user?.id });
  }
}
