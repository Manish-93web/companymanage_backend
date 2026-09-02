// Import every route file. Resolves controllers/middlewares/utils transitively, so a missing
// export, bad import path, or undefined identifier at module scope surfaces here — none of
// which `node --check` can catch. Does NOT start the server or connect to Mongo.
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const root = path.resolve(process.cwd());
const dir = path.join(root, 'routes');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort();

let ok = 0;
const failures = [];
for (const f of files) {
    try {
        await import(pathToFileURL(path.join(dir, f)).href);
        ok++;
    } catch (e) {
        failures.push([f, String(e.message).split('\n')[0]]);
    }
}
for (const [f, m] of failures) console.log('FAIL ' + f + '\n     ' + m);
console.log(`\nroutes imported OK: ${ok}   FAILED: ${failures.length}`);
process.exit(failures.length ? 1 : 0);
