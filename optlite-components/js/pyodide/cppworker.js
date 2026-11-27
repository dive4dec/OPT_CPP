// C++ execution worker — loads xeus-cpp (clang-repl WASM) and executes C++ code
//
// Option 3: Before each execution, try to recreate the xkernel (delete old +
// create new) to get a clean REPL state. This fixes redefinition of ALL
// functions, not just main(). The WASM module itself is NOT recreated (that's
// impossible in emscripten 4.x within the same worker).
//
// If xkernel.delete() hangs (as reported in earlier attempts), the main thread
// (runner.ts) has a 15s timeout — it terminates this worker and creates a fresh
// one (Option 1 fallback).
//
// Code instrumentation: user code is instrumented with __opt_trace__() calls
// that capture variable state at each step, producing a Python Tutor-compatible
// trace with globals, stack frames, heap, and stdout.

// Load the code instrumenter (cache-busted to ensure latest version)
importScripts('./instrument.js?v=' + Date.now());
// v2 instrumenter support: tree-sitter (classic-worker build, 0.24.5) + the
// CST line-reformatter. tree-sitter.js defines the global `TreeSitter`;
// ts-reformat.js defines reformat/remapTraceLines/ensureTreeSitter.
// No ?v= on these: they are version-locked to each other (grammar <-> runtime)
// and both change only on a release, so nginx's "immutable, expires 1d" cache
// is safe and avoids refetching the 4.6MB grammar from disk cache on every run.
importScripts('./tree-sitter.js');
importScripts('./ts-reformat.js?v=' + Date.now());

// Capture stderr from iopub stream messages so we can include the real
// compiler error in the error message when the WASM aborts.
let workerStderr = '';
const _origPostMessage = self.postMessage.bind(self);
self.postMessage = function(msg) {
  // Intercept iopub stream messages to capture stderr
  if (msg && msg.header && msg.header.msg_type === 'stream' && msg.content) {
    if ((msg.content.name || '') === 'stderr') {
      workerStderr += msg.content.text || '';
    }
  }
  return _origPostMessage(msg);
};

let initResolve, initReject;
const initPromise = new Promise((res, rej) => { initResolve = res; initReject = rej; });

// ── Load opt_trace.h content ──
let optTraceHeader = null;
async function loadTraceHeader() {
  if (optTraceHeader) return optTraceHeader;
  try {
    const resp = await fetch(new URL('./opt_trace.h?v=' + Date.now(), self.location.href).href);
    optTraceHeader = await resp.text();
  } catch (e) {
    console.error('[cppworker] Failed to load opt_trace.h:', e);
    optTraceHeader = '';
  }
  return optTraceHeader;
}

// ── Rewrite std::println / std::print (and bare print/println under
//    `using namespace std;`) to std::cout-based output ──
// println/print (C++23 <print>) write to C stdout (fd 1), which emscripten
// delivers to the main thread as ONE batch AFTER all the per-step sentinels,
// so their text lands on the LAST step, not the one that printed it. std::cout
// is the same channel as the sentinels and is delivered per-step. Rewrite:
//     println(FMT, args...) -> std::cout << std::format(FMT, args...) << '\n'
//     print(FMT, args...)   -> std::cout << std::format(FMT, args...)
//     println()             -> std::cout << '\n'   (no format string)
// Both qualified (std::print) and unqualified (print) call forms are handled,
// so `using namespace std;` code works too. Bare forms are only rewritten when
// `#include <print>` is present, so a user-defined `void print(...)` in code
// without that header is left alone. The format FMT must stay an INLINE
// literal (not a runtime variable): this kernel's std::format is consteval, so
// it only compiles with a compile-time literal — exactly what <print>'s
// format_string requires, so no real code is lost. print/println are
// std::namespaced (or bare), so they can't be #define- or symbol-shadowed
// (macro names can't contain '::'); they need this source transform.
// String/char-literal and comment aware so a paren or quote inside a format
// string ("f({}) = f(3)") doesn't break the matching. No-op when the code has
// no print/println calls.
function rewriteStdPrint(code) {
  if (!code) return code;
  // Two call forms of the C++23 <print> functions are handled:
  //   std::print / std::println   (qualified — always rewritten)
  //   print / println             (bare, via `using namespace std;`)
  // Qualified calls are always safe to rewrite. Bare calls are only rewritten
  // when BOTH `using namespace std;` and `#include <print>` are present, so a
  // user-defined `void print(...)` in code without that header is left alone.
  const hasPrintInclude = /^[ \t]*#[ \t]*include[ \t]*<print>[ \t]*$/m.test(code);
  const hasUsingStd = /using\s+namespace\s+std\b/.test(code);
  const allowBare = hasPrintInclude && hasUsingStd;
  if (!hasPrintInclude && !/std::print(ln)?\s*\(/.test(code) && !allowBare) return code;

  let out = '';
  let i = 0;
  const n = code.length;
  let inStr = false, inChr = false, inLCM = false, inBCM = false;

  // Given index p pointing at '(', find the index of the matching ')',
  // tracking string/char literals and comments so a paren inside "f({})" or
  // a comment doesn't break the balance.
  function matchClose(p) {
    let depth = 0, q = p, s = false, ch = false, lc = false, bc = false;
    for (; q < n; q++) {
      const d = code[q], e = code[q + 1];
      if (lc) { if (d === '\n') lc = false; continue; }
      if (bc) { if (d === '*' && e === '/') { bc = false; q++; } continue; }
      if (s) { if (d === '\\') { q++; continue; } if (d === '"') s = false; continue; }
      if (ch) { if (d === '\\') { q++; continue; } if (d === "'") ch = false; continue; }
      if (d === '"') { s = true; continue; }
      if (d === "'") { ch = true; continue; }
      if (d === '/' && e === '/') { lc = true; q++; continue; }
      if (d === '/' && e === '*') { bc = true; q++; continue; }
      if (d === '(') depth++;
      else if (d === ')') { depth--; if (depth === 0) break; }
    }
    return q;
  }

  while (i < n) {
    const c = code[i], c2 = code[i + 1];
    // ── track string/char/comment state (rewriting only happens in code) ──
    if (inLCM) { out += c; if (c === '\n') inLCM = false; i++; continue; }
    if (inBCM) { out += c; if (c === '*' && c2 === '/') { out += '/'; inBCM = false; i += 2; continue; } i++; continue; }
    if (inStr) { out += c; if (c === '\\') { out += (c2 || ''); i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (inChr) { out += c; if (c === '\\') { out += (c2 || ''); i += 2; continue; } if (c === "'") inChr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "'") { inChr = true; out += c; i++; continue; }
    if (c === '/' && c2 === '/') { inLCM = true; out += c; i++; continue; }
    if (c === '/' && c2 === '*') { inBCM = true; out += c; i++; continue; }

    // ── a print / println token starting here (word character) ──
    if (c === 'p' && code[i + 1] === 'r') {
      const word = code.startsWith('println', i) ? 'println'
               : code.startsWith('print', i) ? 'print' : null;
      if (word) {
        const prev = i > 0 ? code[i - 1] : '';
        const prevAlpha = /[A-Za-z0-9_]/.test(prev);   // part of a longer word, e.g. myprint
        const isMember = prev === '.';                  // obj.print — not the <print> fn
        // exactly "std::print" (not e.g. xstd::print, not foo::std::print)
        const qualified = code.slice(i - 5, i) === 'std::'
                          && (i < 6 || !/[A-Za-z0-9_]/.test(code[i - 6]));
        const gated = qualified || (!prevAlpha && allowBare);
        if (gated && !isMember) {
          let k = i + word.length;
          while (k < n && /[ \t\r\n]/.test(code[k])) k++;
          if (code[k] === '(') {
            const close = matchClose(k);
            const inner = code.slice(k, close + 1);    // incl. outer parens
            const innerBody = inner.slice(1, -1).trim();
            // For the qualified form, the "std::" prefix was already emitted
            // char-by-char in earlier loop iterations — drop it so the
            // replacement doesn't duplicate it (avoids "std::std::cout").
            if (qualified && out.endsWith('std::')) out = out.slice(0, -5);
            if (word === 'println' && innerBody === '') out += "std::cout << '\\n'";
            else if (word === 'println') out += 'std::cout << std::format' + inner + " << '\\n'";
            else out += 'std::cout << std::format' + inner;
            i = close + 1;
            continue;
          }
        }
      }
    }
    out += c;
    i++;
  }
  return out;
}

// ── assert() visualization: rewrite `assert(expr);` in user code ──
// A FAILED <cassert> assert() calls abort(), which kills the whole xeus-cpp
// WASM kernel. The trace is only written to /tmp/opt_trace.json by
// __opt_finalize__() (run AFTER main() returns), so a failed assert previously
// produced ZERO steps + "Compilation error (WASM aborted)" → nothing
// visualized. To match Python Tutor (which runs native g++ and synthesizes a
// fault step), we rewrite each `assert(expr)` to `__opt_assert__((expr), L)`
// (L = the 1-based source line). __opt_assert__ (see opt_trace.h) does NOT
// abort on failure: it records the failure line and longjmps back to the
// worker's setjmp wrapper around main(), so finalize runs normally and appends
// a final error step with the preserved trace up to the assert.
//
// IN-PLACE: the replacement is written onto the same line (no newline added),
// so the line count is unchanged and the v2 tree-sitter line-remap and legacy
// instrumenter's line numbers stay correct. String/char/comment aware so an
// `assert` inside a string or comment is untouched. No-op when there is no
// assert(...) in code.
function rewriteAsserts(code) {
  if (!code || !/\bassert\s*\(/.test(code)) return code;
  const n = code.length;
  let out = '';
  let i = 0;
  let inStr = false, inChr = false, inLCM = false, inBCM = false;

  // Given index p pointing at '(', return the index of the matching ')'
  // (string/char/comment aware) — same technique as rewriteStdPrint.
  function matchClose(p) {
    let depth = 0, q = p, s = false, ch = false, lc = false, bc = false;
    for (; q < n; q++) {
      const d = code[q], e = code[q + 1];
      if (lc) { if (d === '\n') lc = false; continue; }
      if (bc) { if (d === '*' && e === '/') { bc = false; q++; } continue; }
      if (s) { if (d === '\\') { q++; continue; } if (d === '"') s = false; continue; }
      if (ch) { if (d === '\\') { q++; continue; } if (d === "'") ch = false; continue; }
      if (d === '"') { s = true; continue; }
      if (d === "'") { ch = true; continue; }
      if (d === '/' && e === '/') { lc = true; q++; continue; }
      if (d === '/' && e === '*') { bc = true; q++; continue; }
      if (d === '(') depth++;
      else if (d === ')') { depth--; if (depth === 0) break; }
    }
    return q;
  }

  while (i < n) {
    const c = code[i], c2 = code[i + 1];
    if (inLCM) { out += c; if (c === '\n') inLCM = false; i++; continue; }
    if (inBCM) { out += c; if (c === '*' && c2 === '/') { out += '/'; inBCM = false; i += 2; continue; } i++; continue; }
    if (inStr) { out += c; if (c === '\\') { out += (c2 || ''); i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (inChr) { out += c; if (c === '\\') { out += (c2 || ''); i += 2; continue; } if (c === "'") inChr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "'") { inChr = true; out += c; i++; continue; }
    if (c === '/' && c2 === '/') { inLCM = true; out += c; i++; continue; }
    if (c === '/' && c2 === '*') { inBCM = true; out += c; i++; continue; }

    // a bare `assert` word starting here (not part of a longer identifier,
    // not a member call like obj.assert, not qualified like ::assert)
    if (c === 'a' && code.startsWith('assert', i)) {
      const prev = i > 0 ? code[i - 1] : '';
      const next = code[i + 6] || '';
      const wordOk = !/[A-Za-z0-9_]/.test(prev) && !/[A-Za-z0-9_]/.test(next);
      const notMember = prev !== '.';
      if (wordOk && notMember) {
        let k = i + 6;                       // past "assert"
        while (k < n && /[ \t\r\n]/.test(code[k])) k++;
        if (code[k] === '(') {
          const close = matchClose(k);
          const inner = code.slice(k + 1, close).trim();
          // 1-based source line of this assert (for the error step line no.)
          const lineNo = code.slice(0, i).split('\n').length;
          // IN-PLACE: same line, no added newline → line count preserved.
          out += '__opt_assert__((' + inner + '), ' + lineNo + ')';
          i = close + 1;
          continue;
        }
      }
    }
    out += c;
    i++;
  }
  return out;
}

// ── Create a fresh kernel from a clean module ──
async function createKernel(XEUS_CPP_BASE, waitForDeps = false) {
  const M = self.xeusModule;

  // Wait for all run dependencies (dynamic library loading) to complete.
  // Only needed on first init — the WASM module auto-loads .so files.
  if (waitForDeps) {
    await new Promise(resolve => {
      M.monitorRunDependencies = n => { if (n === 0) resolve(); };
      M.addRunDependency('dummy');
      M.removeRunDependency('dummy');
    });
  }

  // Create and start a fresh kernel with C++23 standard
  // argv matches the xeus-cpp 0.10.0 kernel spec for xcpp23
  const argv = [
    'xcpp',
    '-resource-dir', '/lib/clang/21',
    '-Xclang', '-iwithsysroot/include/compat',
    '-std=c++23',
    '-fwasm-exceptions', '-mllvm', '-wasm-enable-sjlj', '-msimd128'
  ];
  let xkernel;
  try {
    xkernel = new M.xkernel(argv);
  } catch (e) {
    console.error('[cppworker] xkernel(argv) failed, trying default:', e);
    xkernel = new M.xkernel();
  }
  const xserver = xkernel.get_server();
  xkernel.start();

  return { xkernel, xserver };
}

self.onmessage = async (event) => {
  const msg = event.data;

  // ── User message ──
  const { id, ...context } = msg;

  // Reset stderr capture for this execution
  workerStderr = '';

  for (const key of Object.keys(context)) {
    self[key] = context[key];
  }

  const XEUS_CPP_BASE = self.xeusCpp ||
    new URL('./xeus-cpp/', self.location.href).href;

  try {
    let results;
    if (id < 0) {
      // ── Initialize worker (one-time setup) ──
      // Cache-bust xcpp.js to ensure we get the version matching this build
      importScripts(XEUS_CPP_BASE + 'xcpp.js?v=0.10.0');

      // Track whether user code execution has started (first sentinel seen).
      // Before that, stdout is clang compiler diagnostics which we suppress.
      // Reset for each execution.
      self._userExecutionStarted = false;
      self._lastCrashLine = 0;   // highest source line reached this run (0 = none yet)
      const SENTINEL = '\x01\x02__OPT_STEP__\x02\x01';
      // Crash-line recovery token (emitted by __opt_step_mark__ in opt_trace.h):
      // a plain "__OPT_STEP_LINE__:N" to stdout right before each source line
      // executes. Parsed in print() below (before the stdout forwarding gate) so
      // the crash line reaches the main thread before a hard fault kills the
      // worker. A compiler error never emits these, so seeing one == execution
      // began == the failure is a runtime crash, not a syntax error.
      // `g` because a single stdout chunk can batch several markers + sentinels
      // together (we must capture the HIGHEST line, not just the first).
      const CRASH_MARK_RE = /__OPT_STEP_LINE__:(\d+)/g;

      const Module = {
        locateFile: (file) => XEUS_CPP_BASE + file + '?v=0.10.0',

        INITIAL_MEMORY: 134217728, // 128MB (2048 pages) — xeus-cpp 0.10.0 wasm binary requires 2048 pages minimum

        // Route stdout through iopub stream so runner.ts can capture it.
        // Suppress clang compiler diagnostics (emitted before user code runs)
        // by only forwarding after the first sentinel marker is seen. Also parse
        // + strip the crash-line marker and report it to the main thread
        // immediately (see CRASH_MARK_RE above).
        print: (text) => {
          let str = text !== undefined ? String(text) : '';
          // A single chunk can batch several "__OPT_STEP_LINE__:N" markers.
          // Collect ALL of them, report the highest, and strip them all so none
          // leak into the user-facing output pane.
          let chunkMax = 0;
          for (const mm of str.matchAll(CRASH_MARK_RE)) {
            const ln = parseInt(mm[1], 10);
            if (ln > chunkMax) chunkMax = ln;
          }
          if (chunkMax > 0) {
            // Only post when the line actually advances (lines mostly increase),
            // to keep per-step message overhead minimal.
            if (chunkMax > self._lastCrashLine) {
              self._lastCrashLine = chunkMax;
              // Report to main thread immediately (before any possible crash).
              _origPostMessage({ crash_line: chunkMax });
            }
            // Strip every marker token from user-facing output.
            str = str.replace(CRASH_MARK_RE, '');
          }
          if (str.includes(SENTINEL)) {
            self._userExecutionStarted = true;
          }
          if (self._userExecutionStarted && str.length > 0) {
            _origPostMessage({
              header: { msg_type: 'stream' },
              content: { name: 'stdout', text: str + '\n' }
            });
          }
        },
        printErr: (text) => {
          workerStderr += (text !== undefined ? text : '') + '\n';
        },
        onAbort: (reason) => {
          // Fire synchronously during the WASM trap, before the worker dies.
          // Report the crash line we recovered from stdout markers so the main
          // thread can name the line even if the per-marker posts raced the
          // death. Belt-and-suspenders on top of the per-marker crash_line posts.
          if (self._lastCrashLine > 0) {
            _origPostMessage({ crash_line: self._lastCrashLine });
          }
          // Send the abort reason + any captured stderr back to main thread.
          // Use _origPostMessage to bypass our interceptor.
          const abortMsg = typeof reason === 'string' ? reason : 'WASM aborted';
          _origPostMessage({
            header: { msg_type: 'stream' },
            content: { name: 'stderr', text: workerStderr + '\n' + abortMsg }
          });
        },
      };

      self.xeusModule = await createXeusModule(Module);

      // Create initial kernel (wait for dynamic library loading on first init)
      const { xkernel, xserver } = await createKernel(XEUS_CPP_BASE, true);
      self.xkernel = xkernel;
      self.xserver = xserver;

      // Pre-load the trace header (but don't pre-compile it — pre-compilation
      // consumes WASM memory that is then unavailable for user code like
      // <format>)
      await loadTraceHeader();

      initResolve();
      results = { status: 'ready' };
    } else {
      // ── Execute user code ──
      await initPromise;

      const code = self.script;

      // Reset stdout filtering for this execution
      self._userExecutionStarted = false;

      // ── Option 1: Fresh worker per execution ──
      // runner.ts terminates and recreates this worker before each execution,
      // so we always have a clean clang-repl kernel. No need to delete/recreate
      // xkernel here (Option 3 doesn't work — throws WebAssembly.Exception).
      // No main() renaming needed — fresh kernel has no previous declarations.

      const header = optTraceHeader || '';

      // Replace #include <format> with a comment on the SAME line. std::format
      // is already in clang-repl's preamble, and compiling the real <format>
      // header exhausts WASM memory and aborts — so the directive must not reach
      // the kernel. Crucially we KEEP the line (as a comment) rather than delete
      // it: removing the line shifts every later line up by one, and the trace
      // line numbers are computed on this cleaned code, so they would then point
      // one line too high in the editor — the arrows land on the wrong lines. A
      // comment is inert for the instrumenter and the kernel alike, and other
      // headers (string, iostream, ...) are left untouched.
      const cleanedCode = rewriteAsserts(rewriteStdPrint(code.replace(
        /^([ \t]*)#[ \t]*include[ \t]*[<"][ \t]*format[ \t]*[>"].*$/gim,
        '$1// (format is provided by the kernel preamble)',
      )));

      // ── Instrument the user code (v2 with legacy fallback) ──
      // v2 = CST (tree-sitter) line reformat -> the UNCHANGED legacy
      //      instrumentCode() -> remap trace line numbers back to the original
      //      source lines. This fixes compact/one-line code (for/if bodies,
      //      one-line function bodies) that broke the legacy line-scanner.
      // On ANY error (tree-sitter unavailable, parse error, crash) it falls
      // back to the legacy instrumenter, so v2 can never make things worse.
      let instrumentedCode;
      let globalVarNames = [];
      let staticVarNames = [];
      let instrumenterUsed = 'legacy';
      try {
        let result;
        try {
          const tsParser = await ensureTreeSitter();
          const r = reformat(cleanedCode, tsParser);
          if (!r || r.error) throw new Error(r && r.error || 'reformat failed');
          result = self.instrumentCode(r.reformatted);
          instrumentedCode = remapTraceLines(
            typeof result === 'string' ? result : result.code, r.reformToOrig);
          if (typeof result !== 'string') {
            globalVarNames = result.globalVars || [];
            staticVarNames = result.staticVars || [];
          }
          instrumenterUsed = 'v2';
        } catch (e2) {
          // Legacy fallback (original behavior, byte-for-byte).
          const result = self.instrumentCode(cleanedCode);
          if (typeof result === 'string') {
            instrumentedCode = result;
          } else {
            instrumentedCode = result.code;
            globalVarNames = result.globalVars || [];
            staticVarNames = result.staticVars || [];
          }
        }
      } catch (e) {
        // If instrumentation fails entirely, use original code (no visualization)
        instrumentedCode = cleanedCode;
      }

      // ── cin-prompt protocol: inject the post-read check markers ──
      // postprocessCinReads appends a __opt_cin_read_done__()/…_quiet__() call
      // right after each plain `cin >>` read statement (the runtime uses it to
      // detect when the pre-seeded input runs out and prompt the user). It runs
      // on the final instrumented lines (after v2 line remapping), so the
      // injected lines carry no trace line numbers and are safe for both the
      // v2 and legacy instrumenter outputs. Safe no-op when the code has no
      // cin reads.
      if (typeof self.postprocessCinReads === 'function') {
        instrumentedCode = self.postprocessCinReads(instrumentedCode);
      }

      console.log('[cppworker] instrumenter=' + instrumenterUsed);

      // Build the full code to execute:
      // 1. Trace header (opt_trace.h) — defines singleton, tracer, etc.
      // 2. Reset trace state + start stdout redirect
      // 3. Instrumented user code (main() NOT renamed — fresh kernel)
      // 4. Call main() (with std::cin redirected to the pre-seeded input,
      //    so `cin >>` works in the browser — see below)
      // 5. Finalize: write the trace JSON to temp file
      let execCode = header + '\n';
      execCode += '{ auto& __s__ = __opt_get_state__(); __s__.reset(); }\n';
      execCode += instrumentedCode;

      // If the code defines main(), call it.
      //
      // ── std::cin support (Python Tutor-style pre-seeded input) ──
      // In a browser worker, xeus-cpp's cin streambuf would route a read to
      // the kernel's input_request path, which we run with allow_stdin: false
      // → the kernel errors out ("Compilation error", no diagnostic). Instead
      // we redirect std::cin onto an istringstream pre-filled with the user's
      // input (rawInputLst, one element per line — the same values the
      // frontend collects in its raw-input box / rawInputLstJSON URL param).
      // With no input provided, the stream is empty: `cin >> x` sets failbit
      // and x keeps its current value (no crash, no kernel round-trip).
      // <sstream> is already included by opt_trace.h.
      if (/\bint\s+main\s*\(\s*\)/.test(code) || /\bvoid\s+main\s*\(\s*\)/.test(code)) {
        const rawInputLst = Array.isArray(self.rawInputLst)
          ? self.rawInputLst.map(String) : [];
        const cinText = rawInputLst.join('\n');
        // Raw string literal with a delimiter that cannot occur in the text
        // (a raw string ends at )tag"; tag must not appear there).
        let cinTag = 'optin';
        while (cinText.includes(')' + cinTag + '"')) cinTag += 'x';
        const cinRaw = 'R"' + cinTag + '(' + cinText + ')' + cinTag + '"';
        // ── cin-prompt protocol wrapper ──
        // setjmp/longjmp: when a plain `cin >>` statement exhausts the
        // pre-seeded input, the injected __opt_cin_read_done__() (see
        // postprocessCinReads) longjmps back here. We then flag the prompt so
        // __opt_finalize__ appends the {"event":"raw_input"} marker; the
        // frontend pops it, shows "Enter user input:", and on submit
        // re-executes the whole program with the typed value appended to the
        // input list (fresh kernel → deterministic resume).
        // NB: longjmp bypasses destructors for any static objects in the user
        // code — a controlled, known trade-off of this protocol (the next
        // execution terminates and recreates this whole worker, so nothing
        // carries over).
        execCode +=
          '\n{\n' +
          '  auto& __opt_s__ = __opt_get_state__();\n' +
          '  __opt_s__.cin_active = true;\n' +
          '  std::istringstream __opt_cin_ss__(' + cinRaw + ');\n' +
          '  std::streambuf* __opt_old_cin__ = std::cin.rdbuf(__opt_cin_ss__.rdbuf());\n' +
          '  if (setjmp(__opt_s__.cin_jmpbuf) == 0) {\n' +
          '    main();\n' +
          '  } else if (__opt_s__.assert_fail) {\n' +
          '    // a FAILED assert() longjmped back (not abort) — assert_fail,\n' +
          '    // assert_line are already set by __opt_assert__; __opt_finalize__\n' +
          '    // appends the final error step. Nothing to do here.\n' +
          '  } else {\n' +
          '    __opt_s__.cin_prompt = true;\n' +
          '  }\n' +
          '  std::cin.rdbuf(__opt_old_cin__);\n' +
          '}';
      }

      // Finalize: write the trace JSON to a temp file
      execCode += '\n{ FILE* __opt_f__ = fopen("/tmp/opt_trace.json", "w"); fprintf(__opt_f__, "%s", __opt_finalize__().c_str()); fclose(__opt_f__); }';

      // Send execute request
      const msgId = 'opt-' + Date.now();
      const executeRequest = {
        channel: "shell",
        header: {
          msg_id: msgId,
          username: "opt",
          session: "opt-session",
          msg_type: "execute_request",
          date: new Date().toISOString(),
          version: "5.3",
        },
        parent_header: {},
        metadata: {},
        content: {
          code: execCode,
          silent: false,
          store_history: true,
          user_expressions: {},
          allow_stdin: false,
          stop_on_error: false,
        },
        buffers: [],
      };

      let execAborted = false;
      try {
        self.xserver.notify_listener(executeRequest);
      } catch (e) {
        execAborted = true;
        await new Promise(r => setTimeout(r, 1000));
      }

      // Wait for execution to complete
      await new Promise(r => setTimeout(r, execAborted ? 0 : 300));

      // If the WASM aborted, extract the real error from stderr.
      if (execAborted) {
        let errorMsg = '';
        const allStderr = workerStderr;
        if (allStderr && allStderr.includes('error:')) {
          // A genuine compiler diagnostic → this is a compile-time error.
          const errorLine = allStderr.split('\n')
            .find(l => l.includes('error:')) || '';
          errorMsg = errorLine.replace(/^input_line_\d+:\d+:\d+:\s*/, '').trim()
            .replace(/^.*?error:\s*/, 'error: ');
        } else if (self._lastCrashLine) {
          // No compiler diagnostic, but execution STARTED (we saw crash-line
          // markers). This is a RUNTIME crash (e.g. use-after-free, NULL
          // deref), not a syntax error. Name the line so the user can act.
          errorMsg = 'Runtime error: your program crashed at line ' +
            self._lastCrashLine + ' (memory/undefined behaviour). ' +
            'Check that pointer at that line is valid (not null, not deleted, ' +
            'and in range).';
        } else {
          // Aborted before any code executed (or before markers) — most likely
          // a compile/link problem, but not one clang reported.
          errorMsg = 'Compilation error (WASM aborted). Check your code.';
        }
        throw new Error(errorMsg);
      }

      await new Promise(r => setTimeout(r, 300));

      // ── Read trace JSON from WASM filesystem ──
      const M = self.xeusModule;
      let traceJson = null;
      try {
        const data = M.FS.readFile('/tmp/opt_trace.json', { encoding: 'utf8' });
        traceJson = typeof data === 'string' ? data : new TextDecoder().decode(data);
      } catch (e) {
        // File doesn't exist — fall back
      }
      let parsedTrace = null;
      if (traceJson) {
        try { parsedTrace = JSON.parse(traceJson); } catch (e) { parsedTrace = null; }
      }
      const traceArr = (parsedTrace && Array.isArray(parsedTrace.trace))
        ? parsedTrace.trace : null;

      // ── Post-execution guardrail: nothing visualizable ran ──
      // The static heuristic (checkMainlessTopLevelCode) cannot classify all
      // top-level code reliably (top-level expression statements, bare blocks,
      // multi-line statements, ...). The reliable check happens HERE, after
      // the kernel has compiled and run the code — the compiler is the source
      // of truth.
      //
      // Why this works: instrument.js only instruments FUNCTION BODIES, and
      // this worker only appends a `main();` call when the user defined
      // main() (see the execCode construction above). Every step executed
      // inside a function appears as a trace entry whose TOP frame is a real
      // frame (frame_id from the counter: 0x00000001, ... — the
      // "0xFFF000BE0" placeholder only exists in buildFallbackTrace below).
      // instrument.js injects exactly ONE trace call for each function's
      // ENTRY (right after the opening brace); each executed statement adds
      // at least one more step. So:
      //   * no main + no real steps at all → no-main advisory
      //   * main + only its entry step     → "nothing ran" advisory
      //     (covers int main() {} and one-line bodies like
      //      int main() { return 0; } whose statement shares the signature
      //      line and is therefore not instrumented)
      //   * main called a helper one-line  (int main() { foo(); }) → helper
      //     steps have real top frames → visualize
      // In the advisory cases the line-stepping fallback would be
      // meaningless (empty variable panes), so we replace it with a single
      // advisory entry that explains what happened and shows the main()
      // template. `advisory: true` tells the frontend this is guidance, not
      // a compiler/runtime failure (so no "UNSUPPORTED FEATURES" tag).
      const willCallMain =
        /\bint\s+main\s*\(\s*\)/.test(code) ||
        /\bvoid\s+main\s*\(\s*\)/.test(code);

      // Count trace steps by their TOP frame. Real frames have counter
      // frame_ids (0x00000001, ...); the fallback placeholder is 0xFFF000BE0.
      function countTopSteps(trace) {
        let topMainC = 0, otherRealC = 0;
        if (Array.isArray(trace)) {
          for (const entry of trace) {
            const frames = (entry && entry.stack_to_render) || [];
            const top = frames[frames.length - 1];
            if (top && typeof top.frame_id === 'string' &&
                top.frame_id !== '0xFFF000BE0') {
              if (top.func_name === 'main') topMainC++;
              else otherRealC++;
            }
          }
        }
        return { topMain: topMainC, otherReal: otherRealC };
      }

      function advisoryTrace(msg) {
        return {
          code: self.script,
          trace: [{
            line: 1,
            event: 'uncaught_exception',
            func_name: 'main',
            advisory: true,
            globals: {},
            ordered_globals: [],
            stack_to_render: [{
              func_name: 'main',
              frame_id: '1',
              encoded_locals: {},
              ordered_varnames: [],
              unique_hash: 'f1',
              is_parent: false,
              parent_frame_id: [],
              is_zombie: false,
            }],
            heap: {},
            stdout: '',
            exception_msg: msg,
          }],
        };
      }

      let advisory = null;
      const { topMain, otherReal } = countTopSteps(traceArr);
      if (!willCallMain) {
        // No main(): real steps can only come from global/static initializers
        // or global constructors. If any real step happened, let it render
        // (rare but legitimate); otherwise explain that there's nothing to run.
        if (topMain === 0 && otherReal === 0) {
          advisory = advisoryTrace(
            'Your code has no main() function, so there is nothing for OPT_CPP to ' +
            'run and visualize. OPT_CPP visualizes the code inside main() (and the ' +
            'functions it calls); statements outside of any function are not ' +
            'visualized. Please wrap the code you want to visualize in a main() ' +
            'function:\n\n' +
            'int main() {\n    ...your code...\n    return 0;\n}'
          );
        }
      } else if (topMain < 2 && otherReal === 0) {
        // main() was defined and called, but it executed no statements
        // (empty body, or a one-line body whose statement shares the
        // signature line and is not instrumented). The trace holds only the
        // function-entry step, so the fallback line-stepping would show an
        // empty panes anyway — explain instead.
        advisory = advisoryTrace(
          'Your code defines main(), but nothing was executed inside it, so there ' +
          'is nothing to visualize. Add statements to main():\n\n' +
          'int main() {\n    ...your code...\n    return 0;\n}'
        );
      }

      if (advisory) {
        results = JSON.stringify(advisory);
      } else if (parsedTrace) {
        parsedTrace.code = self.script;
        if (globalVarNames.length > 0) {
          parsedTrace.global_vars = globalVarNames;
        }
        if (staticVarNames.length > 0) {
          parsedTrace.static_vars = staticVarNames;
        }
        if (!parsedTrace.trace || parsedTrace.trace.length === 0) {
          results = JSON.stringify({ code: self.script, trace: buildFallbackTrace(code) });
        } else {
          results = JSON.stringify(parsedTrace);
        }
      } else {
        results = JSON.stringify({ code: self.script, trace: buildFallbackTrace(code) });
      }
    }
    self.postMessage({ results, id });
  } catch (error) {
    let errorMsg = error.message;
    if (workerStderr && workerStderr.includes('error:')) {
      const errorLine = workerStderr.split('\n')
        .find(l => l.includes('error:')) || '';
      errorMsg = errorLine.replace(/^input_line_\d+:\d+:\d+:\s*/, '').trim()
        .replace(/^.*?error:\s*/, 'error: ');
    }
    _origPostMessage({ error: errorMsg, id });
  }
};

// ── Fallback trace builder (when instrumentation fails or no trace is generated) ──
function buildFallbackTrace(code) {
  const lines = code.split('\n');
  const trace = [];
  const fid = "0xFFF000BE0";
  const fhash = "main_" + fid;
  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    if (lines[i].trim() === '') continue;
    trace.push({
      line: lineNum,
      event: 'step_line',
      func_name: 'main',
      globals: {},
      ordered_globals: [],
      stack_to_render: [{
        frame_id: fid,
        func_name: 'main',
        is_highlighted: true,
        is_parent: false,
        is_zombie: false,
        line: lineNum,
        ordered_varnames: [],
        parent_frame_id_list: [],
        unique_hash: fhash,
        encoded_locals: {},
      }],
      heap: {},
      stdout: '',
    });
  }
  return trace;
}
