/**
 * verifyRequestCoerce.js — regression guard for utils/requestCoerce.js.
 *
 * Each helper exists because JavaScript's default coercion turned bad request input into
 * a plausible-looking WRONG VALUE that saved with a 200 and only showed up on a rendered
 * document. These assertions pin the exact inputs that caused those bugs.
 *
 * Run: npm run verify:coerce   (no database required)
 */
import { str, parseBool, isPlainObject, numInRange } from '../utils/requestCoerce.js';

let failures = 0;
const check = (ok, msg) => { console.log((ok ? '  OK   ' : '  FAIL ') + msg); if (!ok) failures++; };

// parseBool — the original defect was `!!"false"` === true, so a deactivate request
// became a silent no-op ACTIVATE and skipped the in-use 409 guard.
check(parseBool('false') === false, '"false" parses as false');
check(parseBool('true') === true, '"true" parses as true');
check(parseBool(true) === true && parseBool(false) === false, 'real booleans pass through');
check(parseBool(1) === true && parseBool(0) === false, 'numeric 1/0 accepted');
check(parseBool('1') === true && parseBool('0') === false, 'string "1"/"0" accepted');
check(parseBool(' FALSE ') === false && parseBool('True') === true, 'case-insensitive and padded accepted');
for (const v of ['', null, undefined, 'on', 'yes', 'maybe', [], {}]) {
    check(parseBool(v) === undefined, `${JSON.stringify(v)} is rejected rather than guessed`);
}

// str — String(null) is the literal "null", which was being printed on legal documents.
check(str(null) === '' && str(undefined) === '', 'null/undefined coerce to "" not "null"');
check(str(0) === '0' && str(false) === 'false', 'real values are preserved');

// numInRange — Number(null|''|false|[]) is 0 and Number.isFinite(0) is true, so a null
// margin used to write a 0mm margin and print text to the paper edge.
for (const v of [null, '', '   ', false, []]) {
    check(numInRange(v, 0, 60) === null, `numInRange(${JSON.stringify(v)}) is invalid, not 0`);
}
check(numInRange(0, 0, 60) === 0, 'a genuine 0 is still accepted');
check(numInRange('25', 0, 60) === 25, 'numeric strings are accepted');
check(numInRange(99, 0, 60) === null, 'out-of-range values are rejected');

// isPlainObject — typeof [] === 'object', so arrays slipped through "must be an object"
// guards and produced an empty $set: a save that returned 200 and changed nothing.
check(isPlainObject({}) === true, 'plain objects accepted');
check(isPlainObject([]) === false && isPlainObject(null) === false, 'arrays and null rejected');

if (failures) {
    console.error(`\n${failures} failure(s) — request coercion has regressed.`);
    process.exit(1);
}
console.log('\nOK — request coercion guarantees intact.');
process.exit(0);
