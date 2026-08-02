// TEMPORARY diagnostic probe - to be deleted.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

const L = (m) => console.log('[GNOMELET-PROBE] ' + m);
const OUT = GLib.getenv('GNOMELETS_PROBE_OUT') || '/tmp/gnomelets-nested.png';

export function runProbe(ext) {
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
        try {
            const mgr = ext._manager;
            const sc = mgr._surfaces;
            const pets = mgr._gnomelets;
            L(`pets=${pets.length} scannerEnabled=${sc && sc.enabled}`);
            if (!pets.length || !sc) return GLib.SOURCE_REMOVE;

            let captures = 0, ledges = 0, queries = 0;
            const origCapture = sc._capture.bind(sc);
            sc._capture = (rect) => {
                captures++;
                if (captures <= 3)
                    L(`capture#${captures} ${rect.x},${rect.y} ${rect.width}x${rect.height}`);
                origCapture(rect);
            };
            const origFind = sc.findLedge.bind(sc);
            sc.findLedge = (...args) => {
                queries++;
                const r = origFind(...args);
                if (r !== null) ledges++;
                return r;
            };

            // Drop the gnomelets into the middle of the screen (over the text
            // window) so we can see what they land on.
            pets.forEach((p, i) => {
                p._x = 260 + i * 130;
                p._y = 150;
                p._vx = 0;
                p._vy = 1;
                p._state = 'FALLING';
            });

            let n = 0;
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                const p = pets[0];
                L(`t=${n}s pet0 ${p._state} x=${p._x.toFixed(0)} feetY=${(p._y + p._displayH).toFixed(0)} ` +
                    `miss=${p._surfaceMiss} | patches=${sc._patches.length} captures=${captures} ` +
                    `ledgeHits=${ledges}/${queries} failures=${sc._failures} broken=${sc._broken}`);
                n++;
                if (n < 12) return GLib.SOURCE_CONTINUE;

                L('all pets: ' + pets.map(p =>
                    `${p._state}@${p._x.toFixed(0)},${(p._y + p._displayH).toFixed(0)}`).join(' '));

                // Full screenshot for visual verification
                try {
                    const file = Gio.File.new_for_path(OUT);
                    const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
                    new Shell.Screenshot().screenshot(false, stream, (o, res) => {
                        try {
                            o.screenshot_finish(res);
                            stream.close(null);
                            L('screenshot written to ' + OUT);
                        } catch (e) {
                            L('screenshot ERROR ' + e);
                        }
                    });
                } catch (e) {
                    L('screenshot setup ERROR ' + e);
                }
                return GLib.SOURCE_REMOVE;
            });
        } catch (e) {
            L('ERROR: ' + e + '\n' + (e.stack || ''));
        }
        return GLib.SOURCE_REMOVE;
    });
}
