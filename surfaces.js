import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    SURFACE_CLEARANCE_GAP,
    SURFACE_CLEARANCE_MAX,
    SURFACE_CLEARANCE_ROWS,
    SURFACE_MAX_AREA_PX,
    SURFACE_MAX_PATCHES,
    SURFACE_MAX_SCAN_H,
    SURFACE_MAX_SCAN_W,
    SURFACE_MIN_EDGE_COLUMNS,
    SURFACE_MIN_SCAN_SIZE,
    SURFACE_PATCH_FRESH_MS,
    SURFACE_PATCH_TTL_MS,
} from './utils.js';

const now = () => GLib.get_monotonic_time() / 1000;

/**
 * SurfacePatch
 *
 * The analysed result of one screen capture: for every row of the patch we
 * keep the running number of "edge" pixels (prefix sum). Asking how many of
 * the columns [a, b] of a row contain an edge is then a single subtraction,
 * which is what makes the per-frame queries essentially free.
 */
class SurfacePatch {
    constructor(rect, width, height, scale, prefix, time) {
        this.rect = rect;       // stage coordinates of the captured area
        this.w = width;         // patch size in captured (device) pixels
        this.h = height;
        this.scale = scale;     // captured pixels per stage pixel
        this.prefix = prefix;   // Uint16Array((w + 1) * h)
        this.time = time;
    }

    covers(x0, x1, y0, y1) {
        const r = this.rect;
        return x0 >= r.x && x1 <= r.x + r.width &&
            y0 >= r.y && y1 <= r.y + r.height;
    }

    /** Number of columns of `row` between cx0 and cx1 that contain an edge. */
    _coverage(row, cx0, cx1) {
        const base = row * (this.w + 1);
        return this.prefix[base + cx1] - this.prefix[base + cx0];
    }

    /**
     * Looks for a walkable ledge between fromY and toY (stage coordinates)
     * under the horizontal span [x0, x1].
     *
     * A row qualifies when enough of the columns under the feet contain a
     * horizontal edge AND the rows just above it are mostly free of edges.
     * That second test is what separates a real surface (the top of a line of
     * text, the top border of a picture, a title bar) from the inside of a
     * busy region such as a photo, where every row would otherwise match.
     *
     * Returns the ledge position in stage coordinates, or null.
     */
    findLedge(x0, x1, fromY, toY, minCoverage, searchUp = false) {
        const s = this.scale;
        const r = this.rect;

        let cx0 = Math.round((x0 - r.x) * s);
        let cx1 = Math.round((x1 - r.x) * s);
        cx0 = Math.max(0, Math.min(this.w - 1, cx0));
        cx1 = Math.max(cx0 + 1, Math.min(this.w, cx1));

        const cols = cx1 - cx0;
        const need = Math.max(SURFACE_MIN_EDGE_COLUMNS, Math.ceil(cols * minCoverage));
        const clearLimit = Math.max(2, Math.ceil(cols * SURFACE_CLEARANCE_MAX));

        const gap = Math.max(SURFACE_CLEARANCE_GAP, Math.round(SURFACE_CLEARANCE_GAP * s));
        const clearRows = Math.max(1, Math.round(SURFACE_CLEARANCE_ROWS * s));

        let ry0 = Math.max(1, Math.ceil((fromY - r.y) * s));
        let ry1 = Math.min(this.h - 1, Math.floor((toY - r.y) * s));
        if (ry1 < ry0) return null;

        const step = searchUp ? -1 : 1;
        const start = searchUp ? ry1 : ry0;
        const end = searchUp ? ry0 : ry1;

        for (let y = start; searchUp ? y >= end : y <= end; y += step) {
            if (this._coverage(y, cx0, cx1) < need) continue;

            // Free space above? (unknown space outside the patch counts as free)
            let clear = true;
            for (let k = gap; k < gap + clearRows; k++) {
                const yy = y - k;
                if (yy < 0) break;
                if (this._coverage(yy, cx0, cx1) >= clearLimit) {
                    clear = false;
                    break;
                }
            }
            if (!clear) continue;

            return r.y + y / s;
        }
        return null;
    }
}

/**
 * SurfaceScanner
 *
 * Captures small patches of the screen around the gnomelets and turns them
 * into ledge maps. The whole point of this class is to stay cheap:
 *
 *  - at most one capture is in flight at any time,
 *  - captures are rate limited (see the 'surface-scan-rate' setting),
 *  - a capture never exceeds SURFACE_MAX_AREA_PX pixels,
 *  - requests of gnomelets standing close to each other are merged into a
 *    single capture,
 *  - results are cached and re-used by every gnomelet for a few frames,
 *  - the big typed arrays are pooled instead of being reallocated.
 */
export class SurfaceScanner {
    constructor(settings) {
        this._settings = settings;
        this._patches = [];
        this._requests = [];
        this._pool = [];
        this._scratch = null;

        this._inFlight = false;
        this._lastCapture = 0;
        this._failures = 0;
        this._broken = false;
        this._destroyed = false;
        this._visibilityHook = null;

        this._readSettings();

        // Cache the interface scale: St.ThemeContext lookups on every request
        // were crossing into native code several times per tick.
        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._themeContext = themeContext || null;
        this._scale = themeContext ? (themeContext.scale_factor || 1) : 1;
        if (themeContext) {
            themeContext.connectObject('notify::scale-factor', () => {
                this._scale = themeContext.scale_factor || 1;
            }, this);
        }

        this._settings.connectObject('changed', (s, key) => {
            if (key === 'surface-walking' || key === 'surface-sensitivity' ||
                key === 'surface-scan-rate')
                this._readSettings();
        }, this);
    }

    _readSettings() {
        this._enabled = this._settings.get_boolean('surface-walking');
        this._threshold = this._settings.get_int('surface-sensitivity');
        let rate = this._settings.get_int('surface-scan-rate');
        if (rate < 1) rate = 1;
        this._minInterval = 1000 / rate;
        if (!this._enabled) this._patches.length = 0;
    }

    get enabled() {
        return this._enabled && !this._broken;
    }

    /**
     * Callback used to hide the gnomelets while the screen is captured, so
     * that they never detect themselves (or each other) as ground.
     */
    setVisibilityHook(hook) {
        this._visibilityHook = hook;
    }

    /** Called at the beginning of every update tick. */
    beginTick() {
        this._requests.length = 0;

        const t = now();
        for (let i = this._patches.length - 1; i >= 0; i--) {
            if (t - this._patches[i].time > SURFACE_PATCH_TTL_MS)
                this._release(i);
        }
    }

    /** Called at the end of every update tick: may start a single capture. */
    endTick() {
        this._dispatch();
    }

    /**
     * A gnomelet asks for the area it needs to know about. Urgency is used to
     * decide who gets the next capture when several gnomelets compete for it.
     */
    request(x, y, width, height, urgency) {
        if (!this.enabled) return;
        const rect = this._clampRect(x, y, width, height);
        if (rect) this._requests.push({ rect, urgency });
    }

    /**
     * Queries the cached patches. Returns the ledge position (stage
     * coordinates) or null when the answer is unknown or there is nothing.
     */
    findLedge(x0, x1, fromY, toY, minCoverage, searchUp = false) {
        if (!this.enabled) return null;
        // Newest patch first: it is the one describing the current screen.
        for (let i = this._patches.length - 1; i >= 0; i--) {
            const patch = this._patches[i];
            if (patch.covers(x0, x1, fromY, toY))
                return patch.findLedge(x0, x1, fromY, toY, minCoverage, searchUp);
        }
        return null;
    }

    destroy() {
        this._destroyed = true;
        this._settings.disconnectObject(this);
        if (this._themeContext) {
            this._themeContext.disconnectObject(this);
            this._themeContext = null;
        }
        this._patches.length = 0;
        this._requests.length = 0;
        this._pool.length = 0;
        this._scratch = null;
    }

    // ------------------------------------------------------------------
    // Scheduling
    // ------------------------------------------------------------------

    _clampRect(x, y, width, height) {
        const scale = this._captureScale();

        // Keep the request inside the hard size limits (in device pixels).
        const maxW = SURFACE_MAX_SCAN_W / scale;
        const maxH = SURFACE_MAX_SCAN_H / scale;
        if (width > maxW) {
            x += (width - maxW) / 2;
            width = maxW;
        }
        if (height > maxH) {
            y += (height - maxH) / 2;
            height = maxH;
        }

        let x0 = Math.max(0, Math.floor(x));
        let y0 = Math.max(0, Math.floor(y));
        let x1 = Math.min(global.stage.width, Math.ceil(x + width));
        let y1 = Math.min(global.stage.height, Math.ceil(y + height));

        if (x1 - x0 < SURFACE_MIN_SCAN_SIZE || y1 - y0 < SURFACE_MIN_SCAN_SIZE)
            return null;

        return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }

    _captureScale() {
        return this._scale;
    }

    _isCovered(rect, maxAge) {
        const t = now();
        for (let i = this._patches.length - 1; i >= 0; i--) {
            const patch = this._patches[i];
            if (t - patch.time > maxAge) continue;
            if (patch.covers(rect.x, rect.x + rect.width,
                rect.y, rect.y + rect.height))
                return true;
        }
        return false;
    }

    _dispatch() {
        if (!this.enabled || this._inFlight || this._destroyed) return;
        if (!this._requests.length) return;
        if (Main.overview.visible) return;

        const t = now();
        if (t - this._lastCapture < this._minInterval) return;

        // Anything already described by a fresh patch does not need a capture.
        const pending = this._requests.filter(r => !this._isCovered(r.rect, SURFACE_PATCH_FRESH_MS));
        if (!pending.length) return;

        pending.sort((a, b) => b.urgency - a.urgency);

        // Merge the other requests into the most urgent one as long as the
        // resulting capture stays small: gnomelets walking side by side then
        // share a single capture.
        const scale = this._captureScale();
        const maxArea = SURFACE_MAX_AREA_PX / (scale * scale);
        let box = pending[0].rect;
        for (let i = 1; i < pending.length; i++) {
            const merged = this._union(box, pending[i].rect);
            if (merged.width * merged.height <= maxArea)
                box = merged;
        }

        this._capture(box);
    }

    _union(a, b) {
        const x0 = Math.min(a.x, b.x);
        const y0 = Math.min(a.y, b.y);
        const x1 = Math.max(a.x + a.width, b.x + b.width);
        const y1 = Math.max(a.y + a.height, b.y + b.height);
        return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }

    // ------------------------------------------------------------------
    // Capture
    // ------------------------------------------------------------------

    _capture(rect) {
        this._inFlight = true;
        this._lastCapture = now();

        const shooter = new Shell.Screenshot();
        const stream = Gio.MemoryOutputStream.new_resizable();

        // The capture itself happens synchronously inside screenshot_area(),
        // so hiding the gnomelets around the call keeps them out of the
        // picture without ever showing a missing frame to the user.
        if (this._visibilityHook) this._visibilityHook(false);

        try {
            shooter.screenshot_area(rect.x, rect.y, rect.width, rect.height, stream,
                (obj, res) => this._onCaptured(obj, res, stream, rect));
        } catch (e) {
            this._inFlight = false;
            this._onFailure(e);
        } finally {
            if (this._visibilityHook) this._visibilityHook(true);
        }
    }

    _onCaptured(obj, res, stream, rect) {
        this._inFlight = false;
        if (this._destroyed) return;

        try {
            obj.screenshot_area_finish(res);
            stream.close(null);

            const pixbuf = GdkPixbuf.Pixbuf.new_from_stream(
                Gio.MemoryInputStream.new_from_bytes(stream.steal_as_bytes()), null);

            this._addPatch(rect, pixbuf);
            this._failures = 0;
        } catch (e) {
            this._onFailure(e);
        }
    }

    _onFailure(e) {
        this._failures++;
        // Something is wrong with the screenshot API on this system: stop
        // trying instead of burning CPU on every tick.
        if (this._failures >= 5 && !this._broken) {
            this._broken = true;
            console.error('Gnomelets: surface detection disabled after repeated failures:', e);
        }
    }

    // ------------------------------------------------------------------
    // Edge detection
    // ------------------------------------------------------------------

    _addPatch(rect, pixbuf) {
        const w = pixbuf.get_width();
        const h = pixbuf.get_height();
        if (w < 4 || h < 4) return;

        const prefix = this._analyze(pixbuf, w, h);
        if (!prefix) return;

        const patch = new SurfacePatch(rect, w, h, w / rect.width, prefix, now());
        this._patches.push(patch);
        while (this._patches.length > SURFACE_MAX_PATCHES)
            this._release(0);
    }

    /**
     * Turns the captured pixels into a per-row prefix sum of edge pixels.
     *
     * Two linear passes over a few thousand pixels:
     *  1. luminance + vertical gradient -> edge mask,
     *  2. vertical dilation (an anti-aliased border is 1-2px thick) and the
     *     prefix sums used by the queries.
     */
    _analyze(pixbuf, w, h) {
        const px = pixbuf.get_pixels();
        const channels = pixbuf.get_n_channels();
        const rowstride = pixbuf.get_rowstride();
        if (px.length < rowstride * (h - 1) + w * channels) return null;

        const scratch = this._getScratch(w, h);
        const edge = scratch.edge;
        const prev = scratch.prev;
        const cur = scratch.cur;
        const threshold = this._threshold;

        for (let x = 0; x < w; x++) {
            const o = x * channels;
            prev[x] = (px[o] * 77 + px[o + 1] * 151 + px[o + 2] * 28) >> 8;
            edge[x] = 0;
        }

        for (let y = 1; y < h; y++) {
            const row = y * rowstride;
            const out = y * w;
            for (let x = 0; x < w; x++) {
                const o = row + x * channels;
                const lum = (px[o] * 77 + px[o + 1] * 151 + px[o + 2] * 28) >> 8;
                cur[x] = lum;
                const d = lum - prev[x];
                edge[out + x] = (d > threshold || d < -threshold) ? 1 : 0;
            }
            prev.set(cur);
        }

        const stride = w + 1;
        const prefix = this._takePrefix(stride * h);
        for (let y = 0; y < h; y++) {
            const base = y * stride;
            const mid = y * w;
            const up = y > 0 ? mid - w : -1;
            const down = y < h - 1 ? mid + w : -1;
            let acc = 0;
            prefix[base] = 0;
            for (let x = 0; x < w; x++) {
                if (edge[mid + x] ||
                    (up >= 0 && edge[up + x]) ||
                    (down >= 0 && edge[down + x]))
                    acc++;
                prefix[base + x + 1] = acc;
            }
        }

        return prefix;
    }

    _getScratch(w, h) {
        if (!this._scratch || this._scratch.w !== w || this._scratch.h !== h) {
            this._scratch = {
                w, h,
                edge: new Uint8Array(w * h),
                prev: new Uint8Array(w),
                cur: new Uint8Array(w),
            };
        }
        return this._scratch;
    }

    /** Recycles the prefix arrays: captures happen several times per second. */
    _takePrefix(length) {
        for (let i = 0; i < this._pool.length; i++) {
            if (this._pool[i].length === length)
                return this._pool.splice(i, 1)[0];
        }
        return new Uint16Array(length);
    }

    _release(index) {
        const patch = this._patches.splice(index, 1)[0];
        if (patch && this._pool.length < SURFACE_MAX_PATCHES)
            this._pool.push(patch.prefix);
    }
}
