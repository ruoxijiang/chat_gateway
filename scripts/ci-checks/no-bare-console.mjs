// CI check: no bare console.* outside SafeLogger (T2.8; CLAUDE.md §6).
// Widened from T2.5's dot-notation-only regex (test/no-bare-console.test.ts)
// after that task's own review flagged a real gap: SafeLogger's own
// sanctioned call, `console[level === "debug" ? "log" : level](...)`, uses
// bracket notation — proof the pattern isn't contrived, not just a
// theoretical evasion. Also catches destructuring `console`'s methods out
// (`const { log } = console`), which sidesteps a call-site-shaped check
// entirely.
//
// findBareConsoleUsage() is the pure, unit-testable core (T2.8: "each CI
// check script is unit-tested directly against inline good/bad inputs").
// scanDirs() is the file-scanning wrapper the actual CI script/test suite
// runs against real source.
import { scanTsFiles } from "./_scan-files.mjs";

const DOT_CALL = /\bconsole\s*\.\s*(log|info|warn|error|debug|trace)\s*\(/;
const BRACKET_CALL = /\bconsole\s*\[\s*['"`](log|info|warn|error|debug|trace)['"`]\s*\]\s*\(/;
const DESTRUCTURE = /\b(?:const|let|var)\s*\{[^}]*\b(log|info|warn|error|debug|trace)\b[^}]*\}\s*=\s*console\b/;

/** @param {string} sourceText @returns {boolean} */
export function findBareConsoleUsage(sourceText) {
  return DOT_CALL.test(sourceText) || BRACKET_CALL.test(sourceText) || DESTRUCTURE.test(sourceText);
}

/** @param {string} rootDir @returns {string[]} absolute-ish paths of offending files */
export function scanDirectory(rootDir) {
  return scanDirs([rootDir]);
}

/** @param {string[]} rootDirs @returns {string[]} */
export function scanDirs(rootDirs) {
  return scanTsFiles(rootDirs, findBareConsoleUsage);
}
