import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';

import {
    State,
    GRAVITY,
    WALK_SPEED,
    isWindowMaximized,
    UPDATE_INTERVAL_MS,
    SURFACE_CLIMB_COOLDOWN,
    SURFACE_CLIMB_LOOK_UP,
    SURFACE_COVERAGE_LAND,
    SURFACE_COVERAGE_STEP,
    SURFACE_LOOK_DOWN,
    SURFACE_LOOK_UP,
    SURFACE_MARGIN_X,
    SURFACE_MIN_CLIMB,
    SURFACE_STEP_DOWN,
    SURFACE_STEP_UP
} from './utils.js';

// Hoisted module constants: the animation frame sequences never change and
// were being re-allocated on every call to _updateAnimation().
const WALKING_FRAMES = [0, 1, 2, 3];
const DRAG_FRAMES_FALLBACK = [1, 3];
const DRAG_FRAMES = [6, 7];
const WALK_ANIM_SPEED = 4;   // frame changes every 4 ticks
const DRAG_ANIM_SPEED = 8;

/**
 * Gnomelet Class
 * Represents a single animated character on the screen.
 * Uses pre-sliced images loaded by the Manager.
 */
export const Gnomelet = GObject.registerClass(
    class Gnomelet extends GObject.Object {
        _init(typeName, frameImages, frameWidth, frameHeight, settings, resourceProvider) {
            super._init();

            this._typeName = typeName;
            this._settings = settings;
            this._resourceProvider = resourceProvider;

            // --- State Initialization ---
            this._state = State.FALLING;
            this._vx = 0; // Velocity X
            this._vy = 0; // Velocity Y

            // --- Animation State ---
            this._frame = 0; // Current sprite frame index
            this._animationTimer = 0; // Counter for animation timing
            this._savedFacing = Math.random() > 0.5; // Initial Direction
            this._idleTimer = 0; // Countdown for how long to stay idle

            // --- Surface Detection State ---
            this._surfaceMiss = 0;  // consecutive ticks without a usable edge map
            this._climbTimer = Math.floor(Math.random() * SURFACE_CLIMB_COOLDOWN);

            // --- Configurable Dimensions ---
            this._frameWidth = frameWidth;
            this._frameHeight = frameHeight;

            // --- Image Resources ---
            this._frameImages = frameImages;

            // --- Cached/tracked state (avoids redundant work per tick) ---
            this._monitors = null;         // monitor rects cache (see _updateMonitors)
            this._monitorsList = null;     // identity of the cache source array
            this._primaryMonitor = null;
            this._posX = null;             // last position sent to the actor
            this._posY = null;
            this._lastSibling = null;      // last window actor we were stacked above
            this._lastDockOrder = null;    // last dock-z-order value applied
            this._footX0 = 0;              // reusable foot-span window
            this._footX1 = 0;

            // --- Dimensions and Scale ---
            // Calculate initial dimensions accounting for interface scale
            let iconSize = this._updateDimensions();

            this._randomizeStartPos();

            // --- Actor Setup (St.Icon) ---
            // NOTE: St.Icon handles scaling better when using only icon_size.
            // We avoid explicit width/height to prevent conflicts with internal icon management.
            this._icon = new St.Icon({
                visible: true,
                reactive: false,
                icon_size: iconSize,
                style: 'padding: 0px; object-fit: fill;',
            });

            this.actor = new St.Widget({
                visible: true,
                reactive: false,
                layout_manager: new Clutter.BinLayout(),
            });
            this.actor.add_child(this._icon);

            // Set initial frame content
            if (this._frameImages.length > 0 && this._frameImages[0]) {
                this._icon.set_gicon(this._frameImages[0]);
            }

            this.actor._delegate = this; // Fix for DND source identification

            // Set initial layer based on context (Fix for maximized window visibility)
            this._resetLayer();
            this.actor.set_position(this._x, this._y);
            this._posX = Math.floor(this._x);
            this._posY = Math.floor(this._y);

            this._updateInteraction();
            this.updateJumpPower();
            this._updateAnimation();
        }

        // Property to define facing based on Velocity X
        get facingRight() {
            let sign = Math.sign(this._vx);
            if (sign !== 0 && !isNaN(sign)) {
                this._savedFacing = (sign > 0);
            }
            return this._savedFacing;
        }

        // Mock 'app' property to prevent crashes with gtk4-ding
        get app() {
            return null;
        }

        /**
         * Calculates dimensions based on settings and interface scale.
         * Returns the icon_size parameter to be used for St.Icon.
         */
        _updateDimensions() {
            const settingsScale = this._settings.get_int('gnomelet-scale');
            const themeContext = St.ThemeContext.get_for_stage(global.stage);
            const interfaceScale = themeContext ? themeContext.scale_factor : 1;

            // St.Icon applies the interface scale to the rendered size.
            // To ensure the visual size matches our expected logical size (settingsScale),
            // we must divide by the interface scale.
            let iconSizeParam = Math.floor(settingsScale / interfaceScale);
            if (iconSizeParam < 1) iconSizeParam = 1;

            // The actual visual height will be iconSizeParam * interfaceScale
            this._displayH = iconSizeParam * interfaceScale;

            // Update width based on aspect ratio
            this._displayW = Math.floor(this._displayH * (this._frameWidth / this._frameHeight));

            return iconSizeParam;
        }

        /**
         * Updates the gnomelet scale when settings change or interface scale changes.
         */
        updateScale() {
            let oldH = this._displayH;

            let iconSize = this._updateDimensions();

            // Update the visual size of the icon
            this._icon.set_icon_size(iconSize);

            // Adjust Y position so feet stay at the same ground level
            this._y = this._y + oldH - this._displayH;
            this.actor.set_position(this._x, this._y);
            this._posX = Math.floor(this._x);
            this._posY = Math.floor(this._y);
        }

        /**
         * Updates jump parameters from settings.
         */
        updateJumpPower() {
            let power = this._settings.get_int('jump-power');
            this._jumpVelocity = -Math.abs(power);
            // Re-calculate derived constants
            this._jumpReachX = (WALK_SPEED * 2) * Math.abs(this._jumpVelocity / GRAVITY);
            this._maxJumpHeight = (this._jumpVelocity * this._jumpVelocity) / (2 * GRAVITY);
        }

        /**
         * Updates the interaction mode (dragging) based on settings.
         */
        _updateInteraction() {
            let allowInteraction = this._settings.get_boolean('allow-interaction');

            // If allowed and not yet draggable, make it draggable
            if (allowInteraction) {
                if (!this._draggable) {
                    this.actor.reactive = true;
                    this._draggable = DND.makeDraggable(this.actor);
                    this._dragBeginId = this._draggable.connect('drag-begin', this._onDragBegin.bind(this));
                    this._dragEndId = this._draggable.connect('drag-end', this._onDragEnd.bind(this));
                }
            } else {
                // To disable, we make the actor non-reactive.
                // We don't remove the draggable instance as it's bound to the actor,
                // but reactivity controls the mouse events.
                this.actor.reactive = false;
            }
        }

        _onDragBegin() {
            this._state = State.DRAGGING;
            this._vx = 0;
            this._vy = 0;
            this._updateAnimation();
            this._dragHistory = []; // Initialize drag history for momentum calculation
            this._dropTime = 0;

            // Create a full-screen transparent overlay to capture the drop event
            // This prevents the shell crash caused by unhiding the source actor from pick
            this._dragOverlay = new Clutter.Actor({
                width: global.stage.width,
                height: global.stage.height,
                reactive: true
            });
            this._dragOverlay._delegate = this; // Route drag events to this Gnomelet instance
            Main.layoutManager.uiGroup.add_child(this._dragOverlay);
        }

        handleDragOver(source, actor, x, y) {
            // Track mouse history for momentum calculation
            if (!this._dragHistory) this._dragHistory = [];

            // Limit history to last ~300ms or 10 points to keep it relevant
            const now = Date.now();
            this._dragHistory.push({ x, y, time: now });

            // Prune old history
            const HISTORY_LIMIT_MS = 200;
            while (this._dragHistory.length > 0 && now - this._dragHistory[0].time > HISTORY_LIMIT_MS) {
                this._dragHistory.shift();
            }

            // We accept drag over from ourselves (or potentially others if we wanted)
            return DND.DragMotionResult.MOVE_DROP;
        }

        acceptDrop(source, actor, x, y, time) {
            // Update internal coordinates
            this._x = actor.x;
            this._y = actor.y;
            this._dropTime = time; // Capture drop time for momentum check

            // CRITICAL: Reparent to window_group to save it from dnd.js auto-destruction.
            // dnd.js attempts to destroy the drag actor if it is found in Main.uiGroup after a successful drop.
            // We temporarily move it to window_group to bypass that check.
            let parent = this.actor.get_parent();
            if (parent === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this.actor);
            } else if (parent) {
                parent.remove_child(this.actor);
            }
            global.window_group.add_child(this.actor);

            this.actor.set_position(this._x, this._y);
            this._posX = Math.floor(this._x);
            this._posY = Math.floor(this._y);

            return true;
        }

        _onDragEnd() {
            if (this._dragOverlay) {
                this._dragOverlay.destroy();
                this._dragOverlay = null;
            }

            // Update internal coordinates to match where the actor ended up
            this._x = this.actor.x;
            this._y = this.actor.y;
            this._posX = Math.floor(this._x);
            this._posY = Math.floor(this._y);

            // Reset visual transforms that might be corrupted by external DND logic
            this.actor.rotation_angle_z = 0;
            this.actor.scale_y = 1;
            this.actor.scale_x = 1; // Ensure container is not flipped
            this.actor.opacity = 255;

            // Re-apply correct facing (scale_x)
            this._icon.set_pivot_point(0.5, 0.5);
            this._icon.scale_x = this.facingRight ? 1 : -1;

            this._state = State.FALLING;

            // Calculate and apply momentum from drag
            const momentum = this._calculateMomentum();
            this._vx = momentum.vx;
            this._vy = momentum.vy;

            // Now that the drag flow is complete and dnd.js is satisfied, 
            // put the actor back in the correct layer (which might be uiGroup).
            this._resetLayer();
        }

        /**
         * Calculates velocity based on drag history.
         * Returns values in pixels/frame (consistent with update loop).
         */
        _calculateMomentum() {
            if (!this._dragHistory || this._dragHistory.length < 2) {
                return { vx: 0, vy: 0 };
            }

            const last = this._dragHistory[this._dragHistory.length - 1];

            // If the last drag event was too long ago (e.g. user paused before dropping), 
            // momentum should be zero.
            if (this._dropTime && (this._dropTime - last.time > 100)) {
                return { vx: 0, vy: 0 };
            }

            // Look back ~100ms for a good average, but ensure we have at least 2 points
            let prev = this._dragHistory[0];

            // Try to find a sample roughly 50-100ms ago
            for (let i = this._dragHistory.length - 2; i >= 0; i--) {
                const sample = this._dragHistory[i];
                const dt = last.time - sample.time;
                if (dt >= 50 && dt <= 150) {
                    prev = sample;
                    break;
                }
            }

            const dt = last.time - prev.time;
            if (dt <= 0) return { vx: 0, vy: 0 };

            // Calculate pixels per ms
            const vX_ms = (last.x - prev.x) / dt;
            const vY_ms = (last.y - prev.y) / dt;

            // Convert to pixels per frame (50ms)
            // Scaling factor can be tweaked for "feel". 
            // 1.0 would be mathematically correct if the update loop was perfectly timed and physics were continuous.
            // A slight boost might make it feel more "swishy".
            const SCALE_FACTOR = 0.25;

            let vx = vX_ms * UPDATE_INTERVAL_MS * SCALE_FACTOR;
            let vy = vY_ms * UPDATE_INTERVAL_MS * SCALE_FACTOR;

            // Clamp max velocity to prevent exploding offscreen
            const MAX_VELOCITY = 50;
            vx = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, vx));
            vy = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, vy));

            return { vx, vy };
        }

        /**
         * Serializes the state for persistence
         */
        serialize() {
            return {
                type: this._typeName,
                x: this._x,
                y: this._y,
                vx: this._vx,
                vy: this._vy,
                state: this._state,
                facing: this._savedFacing,
                idleTimer: this._idleTimer
            };
        }

        /**
         * Restores saved state
         */
        deserialize(data) {
            if (!data) return;


            // Handle type change if the saved state has a different gnomelet type
            if (data.type && data.type !== this._typeName && this._resourceProvider) {
                let res = this._resourceProvider(data.type);
                if (res) {
                    this._typeName = res.type;
                    this._frameImages = res.frames;
                    this._frameWidth = res.w;
                    this._frameHeight = res.h;
                    this.updateScale();
                }
            }

            if (data.x !== undefined) this._x = data.x;
            if (data.y !== undefined) this._y = data.y;
            if (data.vx !== undefined) this._vx = data.vx;
            if (data.vy !== undefined) this._vy = data.vy;
            if (data.state !== undefined) this._state = data.state;
            if (data.facing !== undefined) this._savedFacing = data.facing;
            if (data.idleTimer !== undefined) this._idleTimer = data.idleTimer;

            this.actor.set_position(this._x, this._y);
            this._posX = Math.floor(this._x);
            this._posY = Math.floor(this._y);
            this.setFrame(this._frame); // Refresh frame in case type changed
        }

        /**
         * Main update loop for the gnomelet.
         */
        update(windows, forceBackground, dockContainer, surfaces, restack = true) {
            if (!this.actor) return; // Guard against updates after destruction
            if (this._state === State.DRAGGING) {
                this._updateAnimation();
                return;
            }

            // Edge detection is only meaningful when the gnomelet is drawn in
            // front of the windows: in background mode what is on the screen
            // is not what the gnomelet is walking on.
            let useSurfaces = !!surfaces && surfaces.enabled && !forceBackground;

            // Physics (Gravity)
            if (this._state === State.FALLING || this._state === State.JUMPING) {
                this._vy += GRAVITY;
            }

            // Stop movement if idle (prevents sliding)
            if (this._state === State.IDLE) {
                this._vx = 0;
            }

            // Update Position
            let prevY = this._y;
            this._x += this._vx;
            this._y += this._vy;

            // Determine current monitor based on "feet" position.
            // The monitor rects are cached (see _updateMonitors) and the search
            // below reproduces the old filter()+sort() logic without any
            // per-tick allocation.
            let feetX = this._x + this._displayW / 2;
            let feetY = this._y + this._displayH;

            this._updateMonitors();
            const mons = this._monitors;
            let result = null;      // monitor with the smallest y whose span is below the feet
            let maxYMon = null;     // monitor with the greatest y (fallback)
            let maxY = -Infinity;
            let matchCount = 0;
            let firstMatch = null;

            for (let i = 0; i < mons.length; i++) {
                const m = mons[i];
                if (feetX >= m.x && feetX < m.right) {
                    matchCount++;
                    if (matchCount === 1) firstMatch = m;
                    if (m.y > maxY) { maxY = m.y; maxYMon = m; }
                    if (feetY < m.bottom && (result === null || m.y < result.y))
                        result = m;
                }
            }

            let currentMonitor;
            if (matchCount === 0) {
                currentMonitor = this._primaryMonitor;
            } else if (matchCount === 1) {
                currentMonitor = firstMatch;
            } else {
                // Handle vertically stacked monitors: prefer the topmost
                // monitor the feet are still inside, else the lowest one.
                currentMonitor = result || maxYMon;
            }

            let floorY = currentMonitor.y + currentMonitor.height;

            // Ceiling collision to prevent jumping off-screen and disappearing
            if (this._y < currentMonitor.y) {
                this._y = currentMonitor.y;
                this._vy = 0;
            }

            // --- Logic: Reposition if walking off floor ---
            let onFloorLevel = (this._y + this._displayH) >= floorY - 10;

            if (onFloorLevel) {
                // If walking outside horizontal bounds of the stage, respawn at the top
                if (this._x < -this._displayW || this._x > global.stage.width) {
                    this._respawn();
                    return;
                }
            } else {
                // Routine Wall Bounce when in air or on windows
                let maxX = global.stage.width - this._displayW;
                if (this._x < 0) {
                    this._x = 0;
                    this._vx *= -1;
                } else if (this._x > maxX) {
                    this._x = maxX;
                    this._vx *= -1;
                }
            }

            // --- Collision Detection ---
            let onGround = false;
            let landedOnWindow = null;
            let prevFeetY = prevY + this._displayH;

            // Ask for a fresh edge map of the small area around the feet.
            // The scanner decides on its own if/when it can afford a capture.
            if (useSurfaces) this._requestSurfaceScan(surfaces, prevFeetY, feetY);

            if (this._vy >= 0) { // Only collide if falling downwards
                // Every candidate ground is collected, the highest one wins:
                // that is the first surface the feet meet on their way down.
                let best = null;

                for (let win of windows) {
                    let rect = win.rect;

                    // Hitbox: Feet within window width AND close to top edge
                    let inHorizontalRange = (feetX >= rect.x) && (feetX <= rect.x + rect.width);
                    let inVerticalRange = (feetY >= rect.y) && (prevFeetY <= rect.y + 25);

                    if (inHorizontalRange && inVerticalRange) {
                        if (!best || rect.y < best.y)
                            best = { y: rect.y, win };
                    }
                }

                // Allow landing on screen bottom (Floor)
                if (feetY >= floorY && (!best || floorY < best.y))
                    best = { y: floorY, win: null };

                // Anything drawn on the screen (text, images, buttons...)
                let ledge = useSurfaces
                    ? this._probeSurface(surfaces, feetX, prevFeetY, feetY)
                    : null;
                if (ledge !== null && (!best || ledge < best.y))
                    best = { y: ledge, win: null };

                if (best) {
                    this._y = best.y - this._displayH;
                    this._vy = 0;
                    onGround = true;
                    landedOnWindow = best.win;
                    feetY = this._y + this._displayH;
                }
            }

            // --- Z-Ordering / Layering Logic ---
            // Re-stacking over a window is only needed when the landing target
            // changes or the scene was re-stacked (restack flag from Manager);
            // calling set_child_above_sibling() on every tick was pure overhead.
            if (landedOnWindow && !landedOnWindow.isDock) {
                // If on a window, it must be in the same group to be ordered relative to it
                let target = landedOnWindow.actor;
                let parent = this.actor.get_parent();
                if (parent !== global.window_group) {
                    if (parent === Main.layoutManager.uiGroup) {
                        Main.layoutManager.removeChrome(this.actor);
                    } else if (parent) {
                        parent.remove_child(this.actor);
                    }
                    global.window_group.add_child(this.actor);
                }

                if (restack || this._lastSibling !== target) {
                    global.window_group.set_child_above_sibling(this.actor, target);
                    this._lastSibling = target;
                }

            } else {
                this._lastSibling = null;

                // If on the floor, apply calculated Z-order preference (passed from Manager)
                let parent = this.actor.get_parent();

                if (!forceBackground) {
                    if (parent !== Main.layoutManager.uiGroup) {
                        if (parent) parent.remove_child(this.actor);
                        Main.layoutManager.addChrome(this.actor);
                    }

                    // Handle Dash-to-Dock Z-Order
                    // Only reorder if the dock is actually a sibling in uiGroup
                    if (dockContainer && this.actor.get_parent() === Main.layoutManager.uiGroup &&
                        dockContainer.get_parent() === Main.layoutManager.uiGroup) {

                        let dockOrder = this._settings.get_boolean('dock-z-order');
                        if (dockOrder !== this._lastDockOrder || restack) {
                            this._lastDockOrder = dockOrder;
                            if (dockOrder) {
                                // In Front of Dash to Dock
                                Main.layoutManager.uiGroup.set_child_above_sibling(this.actor, dockContainer);
                            } else {
                                // Default: Behind Dash to Dock
                                Main.layoutManager.uiGroup.set_child_below_sibling(this.actor, dockContainer);
                            }
                        }
                    }
                } else {
                    // Background Group
                    let bgGroup = Main.layoutManager._backgroundGroup;
                    if (bgGroup && parent !== bgGroup) {
                        if (parent === Main.layoutManager.uiGroup) {
                            Main.layoutManager.removeChrome(this.actor);
                        } else if (parent) {
                            parent.remove_child(this.actor);
                        }
                        bgGroup.add_child(this.actor);
                    }
                }
            }

            // --- State Machine Transitions ---
            if (onGround) {
                // On ground
                if (this._state === State.FALLING || this._state === State.JUMPING) {
                    this._vy = 0;
                    this._pickNewAction();
                }
            } else {
                // Not on ground
                if (this._state !== State.JUMPING) {
                    // Logic: If we were walking and now we are not on ground, we are walking off an edge.
                    let jumped = false;
                    if (this._state === State.WALKING) {
                        // "Jump for falling": Chance to jump when reaching the edge
                        if (Math.random() < 0.5) {
                            this._performJump();
                            jumped = true;
                        }
                    }

                    if (!jumped) {
                        this._state = State.FALLING;
                    }
                }
            }

            // --- AI Behavior ---
            if (this._state === State.WALKING) {
                this._idleTimer = 0;
                // Chance to stop walking
                if (Math.random() < 0.02) {
                    this._state = State.IDLE;
                    this._vx = 0;
                    this._idleTimer = Math.random() * 60 + 20;
                }

                // Logic: "Jump only when useful" - Check for window overhead
                let canJump = false;

                // Let's recalculate precise feet position after collision adjustments
                let currFeetY = this._y + this._displayH;
                let currFeetX = this._x + this._displayW / 2;

                for (let win of windows) {
                    // Skip the window we are currently standing on
                    if (landedOnWindow && win === landedOnWindow) continue;

                    let rect = win.rect;

                    let effectiveMinX = rect.x;
                    let effectiveMaxX = rect.x + rect.width;

                    // Check if window is horizontally within range of our feet
                    // We extend the "virtual" window size if we are approaching it from the side
                    if (currFeetX < rect.x && this.facingRight) {
                        effectiveMinX -= this._jumpReachX;
                    } else if (currFeetX > rect.x + rect.width && !this.facingRight) {
                        effectiveMaxX += this._jumpReachX;
                    }

                    if (currFeetX >= effectiveMinX && currFeetX <= effectiveMaxX) {
                        // Check if window is vertically above us and reachable
                        // Window top (rect.y) must be less than feet (currFeetY)
                        let dist = currFeetY - rect.y;
                        if (dist > 0 && dist <= this._maxJumpHeight) {
                            // Only jump if we can actually fit on top of the target window 
                            // without being blocked by the screen top (ceiling)
                            if (rect.y - this._displayH >= currentMonitor.y) {
                                canJump = true;
                                break;
                            }
                        }
                    }
                }

                // Same idea for the surfaces found by edge detection: if there
                // is a ledge above the head, it is worth jumping on it.
                if (!canJump && useSurfaces) {
                    let reach = Math.min(this._maxJumpHeight, SURFACE_CLIMB_LOOK_UP);
                    this._footSpan(currFeetX);
                    let ledgeAbove = surfaces.findLedge(this._footX0, this._footX1,
                        currFeetY - reach, currFeetY - SURFACE_MIN_CLIMB,
                        SURFACE_COVERAGE_STEP, true /* nearest above the feet */);

                    if (ledgeAbove !== null &&
                        (ledgeAbove - this._displayH) >= currentMonitor.y) {
                        canJump = true;
                    }
                }

                // If useful, chance to jump
                if (canJump) {
                    if (Math.random() < 0.25) {
                        this._performJump();
                    }
                }

            } else if (this._state === State.IDLE) {
                this._vx = 0;
                this._idleTimer--;
                if (this._idleTimer <= 0) {
                    this._pickNewAction();
                }
            }

            this._updateAnimation();

            // Avoid touching the actor unless the (floored) position changed;
            // Clutter translates a same-position set into extra layout work.
            const posX = Math.floor(this._x);
            const posY = Math.floor(this._y);
            if (posX !== this._posX || posY !== this._posY) {
                this._posX = posX;
                this._posY = posY;
                this.actor.set_position(posX, posY);
            }
        }

        /**
         * Caches the monitor rects so that the per-tick monitor lookup does not
         * allocate a filtered/sorted array. The cache is rebuilt only when the
         * monitor list object itself changes.
         */
        _updateMonitors() {
            const list = Main.layoutManager.monitors;
            if (this._monitorsList === list && this._monitors) return;
            this._monitorsList = list;

            const prim = Main.layoutManager.primaryMonitor;
            const mons = [];
            let primary = null;
            for (let i = 0; i < list.length; i++) {
                const m = list[i];
                const rec = {
                    x: m.x,
                    y: m.y,
                    width: m.width,
                    height: m.height,
                    right: m.x + m.width,
                    bottom: m.y + m.height,
                };
                if (prim && m.x === prim.x && m.y === prim.y &&
                    m.width === prim.width && m.height === prim.height) {
                    primary = rec;
                }
                mons.push(rec);
            }
            this._monitors = mons;
            this._primaryMonitor = primary || mons[0] || null;
        }

        /**
         * Horizontal span of the feet, used as the sampling window for edge
         * detection. Only the middle of the sprite is taken into account so a
         * gnomelet does not hang in the air by the tip of its sprite.
         *
         * The result is stored on the instance (this._footX0/_footX1) so that
         * no temporary array is allocated for the (small) foot span.
         */
        _footSpan(feetX) {
            let half = Math.max(4, Math.floor(this._displayW * 0.22));
            this._footX0 = feetX - half;
            this._footX1 = feetX + half;
        }

        /**
         * Tells the scanner which part of the screen this gnomelet needs to
         * know about. Only a small box around the feet is ever requested.
         */
        _requestSurfaceScan(surfaces, prevFeetY, feetY) {
            let lookUp = SURFACE_LOOK_UP;

            // Once in a while, look higher up to find a ledge to climb on.
            this._climbTimer--;
            if (this._climbTimer <= 0) {
                this._climbTimer = SURFACE_CLIMB_COOLDOWN;
                if (this._state === State.WALKING)
                    lookUp = Math.min(this._maxJumpHeight, SURFACE_CLIMB_LOOK_UP);
            }

            let top = Math.min(prevFeetY, feetY) - lookUp;
            let bottom = Math.max(prevFeetY, feetY) + SURFACE_LOOK_DOWN;

            // The box is wider than the sprite so that the cached map stays
            // usable for the next few frames while the gnomelet walks.
            let urgency = this._surfaceMiss;
            if (this._state === State.WALKING || this._state === State.FALLING)
                urgency += 2;

            surfaces.request(
                this._x - SURFACE_MARGIN_X,
                top,
                this._displayW + 2 * SURFACE_MARGIN_X,
                bottom - top,
                urgency);
        }

        /**
         * Looks for ground in the edge map.
         *
         * While falling, the whole distance covered during this frame is
         * tested so that a fast gnomelet cannot tunnel through a thin surface.
         * While standing, a small window around the feet is tested instead:
         * that is what lets a gnomelet follow the uneven top of a line of text
         * and start falling when the line ends.
         */
        _probeSurface(surfaces, feetX, prevFeetY, feetY) {
            this._footSpan(feetX);
            let x0 = this._footX0;
            let x1 = this._footX1;

            let ledge;

            if (feetY - prevFeetY > 0.5) {
                ledge = surfaces.findLedge(x0, x1, prevFeetY - 1, feetY,
                    SURFACE_COVERAGE_LAND);
            } else if (this._state === State.WALKING || this._state === State.IDLE) {
                ledge = surfaces.findLedge(x0, x1,
                    feetY - SURFACE_STEP_UP, feetY + SURFACE_STEP_DOWN,
                    SURFACE_COVERAGE_STEP);
            } else {
                ledge = null;
            }

            this._surfaceMiss = (ledge === null)
                ? Math.min(this._surfaceMiss + 1, 3)
                : 0;

            return ledge;
        }

        /**
         * Hides/restores the sprite while the screen is being captured, so
         * that gnomelets never detect themselves as a surface. The capture is
         * synchronous, so nothing is ever displayed in this state.
         */
        setCaptureVisible(visible) {
            if (!this.actor) return;

            if (visible) {
                if (this._captureOpacity !== undefined) {
                    this.actor.opacity = this._captureOpacity;
                    this._captureOpacity = undefined;
                }
            } else if (this._captureOpacity === undefined) {
                this._captureOpacity = this.actor.opacity;
                this.actor.opacity = 0;
            }
        }

        /**
         * Determines if the gnomelet should be in the background layer.
         */
        _isBackgroundMode() {
            let floorMode = this._settings.get_string('floor-z-order');
            if (floorMode === 'allow') return false;

            let focusWindow = global.display.focus_window;
            let focusedIsMaximized = focusWindow && isWindowMaximized(focusWindow);

            if (floorMode === 'partial') {
                return focusedIsMaximized;
            }

            // Disallow logic: Background if ANY visible window is maximized
            if (focusedIsMaximized) return true;

            let actors = global.window_group.get_children();
            for (let actor of actors) {
                if (actor.visible && actor.meta_window && !actor.meta_window.minimized &&
                    actor.meta_window.get_window_type() === Meta.WindowType.NORMAL &&
                    isWindowMaximized(actor.meta_window)) {
                    return true;
                }
            }
            return false;
        }

        /**
         * Sets the initial layer for the actor based on the floor z-order setting.
         */
        _resetLayer() {
            let spawnInBackground = this._isBackgroundMode();
            let parent = this.actor.get_parent();

            if (spawnInBackground) {
                let bgGroup = Main.layoutManager._backgroundGroup;
                if (bgGroup && parent !== bgGroup) {
                    if (parent === Main.layoutManager.uiGroup) {
                        Main.layoutManager.removeChrome(this.actor);
                    } else if (parent) {
                        parent.remove_child(this.actor);
                    }
                    bgGroup.add_child(this.actor);
                }
            } else {
                if (parent !== Main.layoutManager.uiGroup) {
                    if (parent) parent.remove_child(this.actor);
                    Main.layoutManager.addChrome(this.actor);
                }
            }
        }

        /**
         * Generates a random start position above one of the monitors.
         */
        _randomizeStartPos() {
            let monitors = Main.layoutManager.monitors;
            if (!monitors || monitors.length === 0) {
                this._x = Math.floor(Math.random() * (global.stage.width - this._displayW));
                this._y = 0;
            } else {
                let m = monitors[Math.floor(Math.random() * monitors.length)];
                this._x = Math.floor(m.x + Math.random() * (m.width - this._displayW));
                this._y = m.y;
            }

            let spawnOffset = this._settings.get_int('spawn-offset');
            this._y += spawnOffset;
        }

        /**
         * Resets the character to the top.
         */
        _respawn() {
            // Pick new type/identity on respawn
            if (this._resourceProvider) {
                let res = this._resourceProvider(); // Pick random
                if (res) {
                    this._typeName = res.type;
                    this._frameImages = res.frames;
                    this._frameWidth = res.w;
                    this._frameHeight = res.h;
                    this.updateScale();
                }
            }

            this._randomizeStartPos();
            this._vx = 0;
            this._vy = 0;
            this._state = State.FALLING;

            this._resetLayer();
        }

        /**
         * Decides the next action when on the ground.
         */
        _pickNewAction() {
            let r = Math.random();
            if (r < 0.6) {
                this._state = State.WALKING;
                let dir = (Math.random() > 0.5) ? 1 : -1;
                this._vx = dir * WALK_SPEED;
            } else {
                this._state = State.IDLE;
                this._idleTimer = Math.random() * 60 + 20;
            }
        }

        /**
         * Performs a jump.
         */
        _performJump() {
            this._state = State.JUMPING;
            this._vy = this._jumpVelocity;
            let dir = this.facingRight ? 1 : -1;
            this._vx = dir * WALK_SPEED * 2;
        }

        /**
         * Calculates the correct frame based on state and time.
         */
        _updateAnimation() {
            this._animationTimer++;
            let frameIndex = 0;
            switch (this._state) {
                case State.WALKING:
                    let idx = Math.floor(this._animationTimer / WALK_ANIM_SPEED) % WALKING_FRAMES.length;
                    frameIndex = WALKING_FRAMES[idx];
                    break;
                case State.IDLE:
                    frameIndex = 4;
                    break;
                case State.JUMPING:
                case State.FALLING:
                    frameIndex = 5;
                    break;
                case State.DRAGGING:
                    // Cycle between two walking frames
                    let dragFrames = (this._frameImages[6] && this._frameImages[7])
                        ? DRAG_FRAMES : DRAG_FRAMES_FALLBACK;
                    let dIdx = Math.floor(this._animationTimer / DRAG_ANIM_SPEED) % dragFrames.length;
                    frameIndex = dragFrames[dIdx];
                    break;
            }
            this.setFrame(frameIndex);
        }

        /**
         * Applies the frame and handles horizontal flipping (mirroring).
         */
        setFrame(frameIndex) {
            const facing = this.facingRight;
            if (this._frame === frameIndex && this._lastFacing === facing) return;

            this._frame = frameIndex;
            this._lastFacing = facing;

            if (this._frameImages && this._frameImages[frameIndex]) {
                this._icon.set_gicon(this._frameImages[frameIndex]);
            }

            // Horizontal mirroring
            this._icon.set_pivot_point(0.5, 0.5);
            this._icon.scale_x = facing ? 1 : -1;
        }

        /**
         * Removes the actor and cleans up references.
         */
        destroy() {
            if (this._draggable) {
                if (this._dragBeginId) this._draggable.disconnect(this._dragBeginId);
                if (this._dragEndId) this._draggable.disconnect(this._dragEndId);
                this._draggable = null;
            }

            if (this.actor) {
                let parent = this.actor.get_parent();
                if (parent === Main.layoutManager.uiGroup) {
                    Main.layoutManager.removeChrome(this.actor);
                } else if (parent) {
                    parent.remove_child(this.actor);
                }
                this.actor.destroy();
                this.actor = null;
            }
            this._frameImages = [];
        }
    });
