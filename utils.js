export const UPDATE_INTERVAL_MS = 50; // Update loop runs every 50ms (~20 FPS)
export const GRAVITY = 2;             // Vertical acceleration per frame
export const WALK_SPEED = 3;          // Horizontal pixels per frame

export const State = {
    FALLING: 'FALLING',
    WALKING: 'WALKING',
    IDLE: 'IDLE',
    JUMPING: 'JUMPING',
    DRAGGING: 'DRAGGING'
};

/**
 * --- Surface (edge) detection ---
 *
 * Gnomelets can stand on anything actually drawn on the screen (a line of text
 * in a browser, a button, the top of a picture...) and not only on window
 * frames. To do that a *small* patch of the screen around each gnomelet is
 * captured and scanned for horizontal edges; the topmost edge that has some
 * free space above it is used as ground.
 *
 * Every constant below exists to keep that cheap: only a few thousand pixels
 * are ever captured, captures are rate limited and shared between gnomelets,
 * and the resulting maps are cached for a few frames.
 */

// Size of the patch requested around a gnomelet, in stage pixels.
export const SURFACE_MARGIN_X = 28;      // scanned left/right of the sprite
export const SURFACE_LOOK_UP = 16;       // scanned above the feet
export const SURFACE_LOOK_DOWN = 30;     // scanned below the feet
export const SURFACE_CLIMB_LOOK_UP = 72; // occasional taller scan used to find ledges to jump on

// Hard limits for a single capture (device pixels). A capture is never larger
// than this, whatever the gnomelets ask for.
export const SURFACE_MAX_AREA_PX = 26000;
export const SURFACE_MAX_SCAN_W = 260;
export const SURFACE_MAX_SCAN_H = 200;
export const SURFACE_MIN_SCAN_SIZE = 8;

// Cache policy for the captured patches.
export const SURFACE_PATCH_TTL_MS = 600;    // after this a patch is dropped
export const SURFACE_PATCH_FRESH_MS = 140;  // no new capture while a patch is this young
export const SURFACE_MAX_PATCHES = 8;

// Ledge acceptance.
export const SURFACE_COVERAGE_LAND = 0.30;  // fraction of foot columns that must contain an edge
export const SURFACE_COVERAGE_STEP = 0.45;  // stricter when stepping up while walking
export const SURFACE_MIN_EDGE_COLUMNS = 3;
export const SURFACE_CLEARANCE_ROWS = 3;    // rows above a ledge that must be mostly empty
export const SURFACE_CLEARANCE_GAP = 2;     // rows skipped between ledge and clearance test
export const SURFACE_CLEARANCE_MAX = 0.22;  // above this coverage the row is not "free space"

// Walking on an uneven surface (a line of text is never flat).
export const SURFACE_STEP_UP = 8;    // max height a gnomelet steps up without jumping
export const SURFACE_STEP_DOWN = 3;  // below that it falls instead
export const SURFACE_MIN_CLIMB = 12; // minimum height of a ledge worth jumping to
export const SURFACE_CLIMB_COOLDOWN = 30; // ticks between two "look up for a ledge" scans

/**
 * Utility to check if a window is maximized or full-screen
 */
export function isWindowMaximized(window) {
    if (!window) return false;
    const isMax = window.maximized_horizontally && window.maximized_vertically;
    const isFull = typeof window.is_fullscreen === 'function' ? window.is_fullscreen() : false;
    return isMax || isFull;
}
