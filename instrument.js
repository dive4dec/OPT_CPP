// C++ code instrumenter — transforms user code to inject trace calls
// after each statement, enabling variable/stack/heap visualization.
//
// Strategy:
// 1. Parse C++ source to find variable declarations and their types
// 2. After each statement (line ending with ;), inject a trace call that
//    captures the current state of all known variables
// 3. The trace runtime (opt_trace.h, prepended to the code) serializes
//    variables to JSON in the Python Tutor trace format

// ── Helpers ──

// Strip comments and strings to avoid false matches when scanning for patterns
function stripCommentsAndStrings(code) {
  let result = '';
  let i = 0;
  while (i < code.length) {
    // Line comment
    if (code[i] === '/' && code[i+1] === '/') {
      while (i < code.length && code[i] !== '\n') { result += ' '; i++; }
      continue;
    }
    // Block comment
    if (code[i] === '/' && code[i+1] === '*') {
      result += '  ';
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i+1] === '/')) {
        result += code[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < code.length) { result += '  '; i += 2; }
      continue;
    }
    // String literal
    if (code[i] === '"') {
      result += '""';
      i++;
      while (i < code.length && code[i] !== '"') {
        if (code[i] === '\\' && i+1 < code.length) { i += 2; }
        else { i++; }
      }
      if (i < code.length) { i++; }
      continue;
    }
    // Char literal
    if (code[i] === "'") {
      result += "''";
      i++;
      while (i < code.length && code[i] !== "'") {
        if (code[i] === '\\' && i+1 < code.length) { i += 2; }
        else { i++; }
      }
      if (i < code.length) { i++; }
      continue;
    }
    // Preprocessor directive — keep the line but mark it
    if (code[i] === '#') {
      let lineStart = i;
      while (i < code.length && code[i] !== '\n') {
        // Handle line continuation
        if (code[i] === '\\' && i+1 < code.length && code[i+1] === '\n') {
          i += 2; continue;
        }
        i++;
      }
      // Keep the preprocessor line as-is (it shouldn't be instrumented)
      result += code.substring(lineStart, i);
      continue;
    }
    result += code[i];
    i++;
  }
  return result;
}

// Are the braces balanced (net depth 0, never going negative) in `s`, ignoring
// anything inside string/char literals? Used to gate brace-initializer
// detection: a valid `Name{...}` initializer has balanced braces, whereas a
// struct/class/enum definition like `struct Foo {` or a function body `main() {`
// has an unbalanced trailing `{`.
// Given a `line` and the index of an opening `(`, return the index of the
// MATCHING `)` (balanced, one level deep or more), or -1 if none on the line.
// Needed because function parameter lists can contain nested parens — e.g.
//   const int (&arr)[]      (reference-to-array)
//   int (*cmp)(int, int)    (function pointer)
// which a plain `([^)]*)` parameter group cannot span.
function findMatchingParen(line, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < line.length; i++) {
    const c = line[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// Balanced-paren function-signature detector. Returns {name, params} or null.
// Only called as a last resort (both regex attempts already failed), so it is
// safe to be slightly permissive: the caller still rejects keywords
// (if/for/while/...) and a non-matching line simply yields null.
function __optMatchFuncBalanced(line) {
  const open = line.indexOf('(');
  if (open < 0) return null;
  const close = findMatchingParen(line, open);
  if (close < 0) return null;
  // After the closing paren: optional specifiers (const/noexcept/->type/&/&&),
  // a virtual-inheritance list `: ...`, then the opening brace.
  if (!/^\s*(?:(?:const|override|noexcept|final|volatile|\&|\&\&)\s+)*(?::\s*[^{]*?)?\s*\{/.test(line.slice(close + 1))) return null;
  // The function name is the identifier immediately before `(`.
  const nm = line.slice(0, open).match(/([A-Za-z_]\w*)\s*$/);
  if (!nm) return null;
  // Return a 4-element array matching RegExp.match's layout: [full, type, name,
  // params]. The primary regex has groups [1]=type [2]=name [3]=params, so the
  // full array is [0]=fullmatch [1]=type [2]=name [3]=params. Downstream reads
  // funcMatch[2] (name) and funcMatch[3] (params); we leave [1] empty since a
  // balanced match has no separate return-type group.
  return [line, '', nm[1], line.slice(open + 1, close).trim()];
}

// True if the parentheses in `s` are balanced (every `(` has a matching `)`,
// and they nest properly). Used to detect function signatures whose parameter
// list contains nested parens (reference-to-array `const int (&arr)[]`,
// function-pointer `int (*cmp)(int,int)`). A balanced-parameter-list regex
// match like `foo(int x) {` has balanced parens; a truncated primary-regex
// match like `foo(const int (&arr` does NOT (one open, zero close).
function parensBalanced(s) {
  let d = 0;
  for (const c of s) {
    if (c === '(') d++;
    else if (c === ')') { d--; if (d < 0) return false; }
  }
  return d === 0;
}

function bracesBalanced(s) {
  let d = 0, inStr = false, inChar = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\' && i + 1 < s.length) i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (inChar) {
      if (c === '\\' && i + 1 < s.length) i++;
      else if (c === "'") inChar = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "'") { inChar = true; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (d < 0) return false; }
  }
  return d === 0;
}

// Parse a variable declaration to extract type and variable name(s)
// Returns array of { type, name, isArray, arraySize, isPointer, isReference }
function parseDeclaration(line) {
  // Remove leading/trailing whitespace
  line = line.trim();

  // Skip struct member assignments (e.g., "p1.x = 3" or "obj.member = value")
  if (/^\w+\.\w+\s*=/.test(line)) return [];

  // Skip array element assignments (e.g., "arr[0] = 10")
  if (/^\w+\[.+\]\s*=/.test(line)) return [];

  // Skip operator overloads (e.g., "String& operator=(const String& o) { ... }")
  if (/\boperator\b/.test(line)) return [];

  // Skip access specifiers
  if (/^(public|private|protected)\s*:/.test(line)) return [];

  // Skip constructor/destructor definitions (e.g., "Point(int x, int y) {" or "~Point() {")
  if (/^~?\w+\s*\([^)]*\)\s*(\{|:)/.test(line)) return [];

  // Skip lines that are just closing braces
  if (/^[};\s]*$/.test(line)) return [];

  // Remove the trailing semicolon and anything after (e.g., initializer)
  const semiIdx = line.indexOf(';');
  if (semiIdx >= 0) line = line.substring(0, semiIdx).trim();

  // Skip if it's not a declaration (e.g., function call, return, etc.)
  // We look for patterns like: "type name", "type name = value", "type* name", etc.
  // Also skip control structures
  const skipKeywords = ['if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default',
                         'break', 'continue', 'return', 'goto', 'throw', 'try', 'catch',
                         'using', 'namespace', 'typedef', 'template', 'class', 'struct',
                         'enum', 'union', 'static_cast', 'dynamic_cast', 'reinterpret_cast',
                         'const_cast', 'sizeof', 'alignof', 'decltype', 'new',
                         'delete', 'operator'];
  // NOTE: 'auto' is NOT in skipKeywords — it's a valid type specifier (auto x = 1;)
  const firstWord = line.split(/[\s<>*&\[\]()=,{]/)[0];
  if (skipKeywords.includes(firstWord)) return [];

  // Skip if it starts with # (preprocessor)
  if (line.startsWith('#')) return [];

  // Skip if it's a function definition (has parentheses with types, followed by {)
  // e.g., "int main() {" or "void foo(int x) {"
  // But NOT constructor calls like "String s1(\"hello\")" or "Point p1(3, 4)"
  if (/\w+\s+\w+\s*\([^)]*\)\s*\{/.test(line) && !line.includes('=')) return [];

  // Parse: [const] type [*|&]* name [= value] [, name [= value]]*
  // We need to handle:
  //   int x = 5;
  //   int x = 5, y = 3;
  //   int* p = &x;
  //   std::string s = "hello";
  //   int arr[10];
  //   int arr[] = {1, 2, 3};

  // Extract the type (everything before the first variable name)
  // Strategy: find the first identifier that's followed by [=,;[] or end
  const tokens = line.match(/^((?:const\s+)?(?:static\s+)?(?:unsigned\s+|signed\s+)?(?:std::)?[\w:]+(?:\s+long\b)?(?:\s+(?:long|int|double)\b)?(?:\s*<[^<>]*(?:<[^<>]*>[^<>]*)*>)?)\s*([*&]*)\s*(.+)$/);
  if (!tokens) return [];

  let baseType = tokens[1].trim();
  let pointerRef = tokens[2] || '';
  let rest = tokens[3] || '';

  // Strip 'static' keyword from type and track it separately
  let isStatic = false;
  if (baseType.startsWith('static ')) {
    isStatic = true;
    baseType = baseType.replace(/^static\s+/, '');
  }

  // Now parse the variable list: name [= value] [, name [= value]]*
  const vars = [];
  // Split by comma, but not inside <>, (), {}, [], or ""
  let current = '';
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (inStr) {
      current += c;
      if (c === '\\' && i+1 < rest.length) { current += rest[++i]; }
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; current += c; continue; }
    if (c === '<' || c === '(' || c === '{' || c === '[') depth++;
    if (c === '>' || c === ')' || c === '}' || c === ']') depth--;
    if (c === ',' && depth === 0) {
      vars.push(current.trim());
      current = '';
    } else {
      current += c;
    }
  }
  if (current.trim()) vars.push(current.trim());

  const result = [];
  for (let v of vars) {
    // Handle pointer/reference prefix on individual variables:
    // "const char *sep_, *end_" → first var has pointerRef='*', second has '*end_'
    // Strip leading * or & and merge with pointerRef
    let varPointerExtra = '';
    while (v.startsWith('*') || v.startsWith('&')) {
      varPointerExtra += v[0];
      v = v.slice(1).trim();
    }
    // Parse: name [= value] or name[size] or name[] = {...} or name[M][N] = {...}
    //   or name(args) — constructor call (e.g., "s1(\"hello\")" or "p1(3, 4)")
    // Capture multiple array dimensions: name[2][3]
    //
    // PARAMETER PACKS FIRST. A variadic parameter is written `Type... name`
    // (`Args... rest`) or with an ellipsis between the ref/pointer and the name
    // (`const Args &... rest`). None of the name regexes below tolerate the
    // `...`, so the whole pack parameter was silently dropped (never registered
    // -> never visualized). Detect it here and pull out the trailing identifier
    // as the pack name. genCaptures SKIPS packs (a parameter pack is only legal
    // as `name...`, never the bare `name`, so a normal `__opt_cap__(name, name)`
    // capture would be ill-formed C++ and break compilation). Registering it with
    // isPack=true at least records the parameter; the NAMED leading params still
    // render normally.
    let isPack = false;
    let nameMatch = null;
    // Discriminator: a parameter PACK has the ellipsis immediately before the
    // parameter NAME (e.g. `const Args &... rest`, `Args... rest`). A pack
    // EXPANSION inside an initializer (`int x = f(y...);`) has the ellipsis
    // TERMINAL (at the very end), so requiring a trailing identifier after the
    // `...` keeps us from mistaking an initializer for a pack.
    const packParamM = v.match(/\.\.\.\s*([A-Za-z_]\w*)\s*$/);
    if (packParamM) {
      isPack = true;
      nameMatch = { 1: packParamM[1] };
    } else if (v.includes('...')) {
      // `...` present but not in the pack-param slot (e.g. an initializer that
      // references a pack). Not a pack parameter — fall through to normal
      // parsing so the real local (x, in `int x = f(y...);`) is handled.
      nameMatch = v.match(/^(\w+)\s*((?:\[[^\]]*\])*)\s*(=.*)?$/);
    } else {
      nameMatch = v.match(/^(\w+)\s*((?:\[[^\]]*\])*)\s*(=.*)?$/);
      // Also match constructor-call syntax: name(args)
      if (!nameMatch) {
        nameMatch = v.match(/^(\w+)\s*\([^)]*\)$/);
      }
    }
    // Also match brace-initializer syntax: name{...} (C++11 list-init, e.g.
    // `list<size_t> x{1,2,3}` or `list<list<size_t>> y{x}`). Without this path
    // brace-initialized variables were silently dropped (never registered → not
    // visualized), even though `= {...}` and `( ... )` forms worked. The braces
    // must be BALANCED, so a function/struct opening `main() {` / `struct Foo {`
    // (unbalanced trailing brace, and those also fail the earlier type/keyword
    // checks) is never mistaken for an initializer. The comma-split above already
    // respects brace depth, so `m{{"a",1}}` arrives here intact as `m{{"a",1}}`.
    if (!nameMatch) {
      let bm = v.match(/^(\w+)\s*\{.*\}$/);
      if (bm && bracesBalanced(v)) nameMatch = bm;
    }
    // Reference-to-array `(&arr)[]` and function-pointer `(*cmp)(int,int)`
    // parameter forms: the variable name sits INSIDE the leading parentheses,
    // so the `^\w+` patterns above never match and the parameter was silently
    // dropped (never registered -> not visualized in the function frame, and for
    // a reference-to-array the whole recursion lost that param). Extract the
    // name from the leading (…) group, and flag it as a reference/pointer so
    // genCaptures routes it to the generic pointer capture (a reference-to-array
    // decays to `const T*` and a function pointer is a pointer, so `__opt_cap__`
    // renders its address — the parameter now shows in the function frame).
    let isRefOrPtrParam = false;
    if (!nameMatch) {
      let rm = v.match(/^\(\s*(&?)\s*(\*?)\s*(\w+)\s*\)\s*(?:\[[^\]]*\])?\s*(?:\([^)]*\))?$/);
      if (rm) { nameMatch = { 1: rm[3] }; varPointerExtra += (rm[1] || rm[2] || ''); isRefOrPtrParam = true; }
      else {
        rm = v.match(/^\(\s*\*\s*(\w+)\s*\)\s*\([^)]*\)$/);
        if (rm) { nameMatch = { 1: rm[1] }; varPointerExtra += '*'; isRefOrPtrParam = true; }
      }
    }
    if (!nameMatch) continue;
    // nameMatch[1] must be the name (the code below reads nameMatch[1] as name).
    let __nm = nameMatch[1];
    if (typeof __nm !== 'string' || __nm.length === 0) continue;

    let name = nameMatch[1];
    let arrayPart = nameMatch[2];
    let init = nameMatch[3];

    let isArray = !!arrayPart;
    let arraySize = null;
    let arrayDims = [];
    if (isArray) {
      // Extract all dimensions: [2][3] → [2, 3], [] → [0] (unsized)
      let dimMatches = arrayPart.match(/\[(\d*)\]/g);
      if (dimMatches) {
        arrayDims = dimMatches.map(d => {
          let n = d.match(/\d+/);
          return n ? parseInt(n[0]) : 0;
        });
        arraySize = arrayDims[0];
      }
    }

    let isPointer = pointerRef.includes('*') || baseType.includes('*') || varPointerExtra.includes('*');
    let isReference = pointerRef.includes('&') || baseType.includes('&') || varPointerExtra.includes('&');

    // Clean up baseType (remove trailing * or &)
    let cleanType = baseType.replace(/[*&]/g, '').trim();
    // Strip a leading 'const'/'constexpr' qualifier so downstream EXACT-type
    // lookups match. genCaptures decides how to render a variable by comparing
    // info.type against member-set membership (templateTypeParams.has,
    // KNOWN_SIMPLE_TYPES.has, structDefs.has); without this a `const`-qualified
    // type ('const T', 'const int') mismatches every set and falls through to
    // the "unknown class — skip" branch. So EVERY const-qualified local/param
    // (const double EPSILON, const T &v, const int &x, ...) was silently not
    // captured -> the param/variable never rendered in the frame.
    cleanType = cleanType.replace(/^(?:const|constexpr)\s+/, '');

    result.push({
      type: cleanType,
      name: name,
      isArray: isArray,
      arraySize: arraySize,
      arrayDims: arrayDims,
      isPointer: isPointer,
      isReference: isReference,
      isRefOrPtrParam: isRefOrPtrParam || undefined,
      isPack: isPack || undefined,
      isStatic: isStatic,
      init: init || null,
    });
  }

  return result;
}

// ── Main instrumentation function ──

// Parse a lambda capture list into a Set of captured names. Returns null when the
// capture is a default ([&], [=], [&x], [=x]) meaning "all outer vars accessible".
function lambdaCaptureSet(captureStr) {
  const s = (captureStr || '').trim();
  if (s === '') return new Set();            // []  nothing captured
  if (/^[\[&=]/.test(s) && (s === '&' || s === '=')) return null; // [&] / [=] all
  if (/^[\[&=][&=]/.test(s) || /&\s*=|\=\s*&/.test(s)) return null; // [&x]/[=x] all
  if (/^[\[&=]/.test(s)) {
    // explicit list: "[a, &b, c = 1]"
    const inner = s.replace(/^\[/, '').replace(/\]$/, '');
    const set = new Set();
    for (let part of inner.split(',')) {
      part = part.trim();
      if (!part) continue;
      const m = part.match(/^&?\s*(\w+)/);
      if (m) set.add(m[1]);
    }
    return set;
  }
  return new Set();
}

// If the current top scope is a LAMBDA body, return the set of names legal to
// reference inside it (its captures + its parameters + variables declared in the
// current scope). Returns null when not inside a lambda (no restriction). A
// default-capture lambda ([&]/[=]) returns null → everything accessible.
// Outer-scope locals that the lambda does NOT capture are correctly EXCLUDED
// (they are not in the current scope's vars, nor in the capture list), so a trace
// injected inside the lambda body will not reference them → no "is not captured".
function lambdaAllowedNames(scopeStack, lambdaStack) {
  if (!lambdaStack || lambdaStack.length === 0) return null;
  const top = lambdaStack[lambdaStack.length - 1];
  const curScope = scopeStack[scopeStack.length - 1];
  if (top.captures === null) return null; // default capture → everything accessible
  const allowed = new Set();
  for (let n of top.captures) allowed.add(n);
  if (top.params) for (let n of top.params) allowed.add(n);
  if (curScope && curScope.vars) for (let n of curScope.vars) allowed.add(n);
  return allowed;
}

// The knownVars map to feed genCaptures at this point: restricted to the
// lambda-capturable names when inside a lambda body, else the full map.
function varsForCaps(scopeStack, lambdaStack, knownVars) {
  const allowed = lambdaAllowedNames(scopeStack, lambdaStack);
  if (!allowed) return knownVars;
  const m = new Map();
  for (let [n, info] of knownVars) if (allowed.has(n)) m.set(n, info);
  return m;
}

// Detect a lambda definition whose body block opens on this line, e.g.
//   `auto l = [](int v) {`        (no capture, params)
//   `auto l = [x, &y](int v) {`   (explicit capture, params)
//   `auto l = [&]() {`            (default capture, no params)
// Returns { captures: <Set|null>, params: <array of names> } or null.
// `captures === null` means a default capture ([&]/[=]) → everything accessible.
function detectLambdaBody(stripped) {
  if (!stripped || stripped.indexOf('[') === -1) return null;
  // The capture list is a [ ... ] region. The last ']' in the line that is
  // followed (ignoring whitespace) by '(' and is followed on this line by '{'
  // is the lambda's capture list. (Lambdas have a parenthesized parameter
  // list, which distinguishes them from array-init / control flow.)
  let i = stripped.length - 1;
  let captureStr = null, cpOpen = -1;
  while (i >= 0) {
    if (stripped[i] === ']') {
      const rest = stripped.slice(i + 1);
      if (/^\s*\(/.test(rest) && rest.indexOf('{') !== -1) {
        // find matching '[' for this ']'
        let d = 0, k = i;
        for (; k >= 0; k--) {
          if (stripped[k] === ']') d++;
          else if (stripped[k] === '[') { d--; if (d === 0) break; }
        }
        if (k >= 0) { captureStr = stripped.slice(k + 1, i); cpOpen = k; break; }
      }
    }
    i--;
  }
  if (captureStr === null) return null;
  // Sanity: the capture list is either empty, a default ([&]/[=]...), or an
  // identifier-ish list. Anything containing ';' / '=' (except init-capture) or
  // control keywords is not a lambda capture.
  const cap = captureStr.trim();
  if (/;/.test(cap) || /\b(if|for|while|switch|return)\b/.test(cap)) return null;
  const captures = lambdaCaptureSet(cap);
  // Parameters: text between the first '(' after cpOpen and its matching ')'.
  let paramNames = [];
  const parenOpen = stripped.indexOf('(', cpOpen + 1);
  if (parenOpen !== -1) {
    let d = 0; let end = -1;
    for (let p = parenOpen; p < stripped.length; p++) {
      if (stripped[p] === '(') d++;
      else if (stripped[p] === ')') { d--; if (d === 0) { end = p; break; } }
    }
    if (end !== -1) {
      const paramsText = stripped.slice(parenOpen + 1, end);
      let dd = 0; const parts = []; let cur = '';
      for (const ch of paramsText) {
        if (ch === '<' || ch === '(' || ch === '[') dd++;
        else if (ch === '>' || ch === ')' || ch === ']') dd--;
        if (ch === ',' && dd === 0) { parts.push(cur); cur = ''; }
        else cur += ch;
      }
      if (cur.trim()) parts.push(cur);
      for (let part of parts) {
        let decls = parseDeclaration(part.trim());
        for (let d of decls) paramNames.push(d.name);
      }
    }
  }
  return { captures, params: paramNames };
}

// Build the __opt_field_*__ encoder call list for a struct's fields.
// baseExpr is the expression used to reach each field: `name` for stack
// objects (e.g. `p.a`) or `(*name)` for heap objects behind a pointer
// (e.g. `(*p).a`). Returns [] when no field has a supported encoder.
function buildFieldEncoders(baseExpr, fields) {
  const encoders = [];
  for (const f of fields) {
    if (f.isArray) continue;
    let fieldFn = null;
    const ft = f.type;
    if (f.isPointer) {
      // Pointer fields — const char* overload for char pointers, generic for others
      fieldFn = (ft === 'char' || ft === 'const char') ? '__opt_field_const_char_ptr__' : '__opt_field_ptr__';
    } else if (ft === 'short') {
      fieldFn = '__opt_field_short__';
    } else if (ft === 'unsigned short') {
      fieldFn = '__opt_field_ushort__';
    } else if (ft === 'int' || ft === 'size_t') {
      fieldFn = '__opt_field_int__';
    } else if (ft === 'unsigned' || ft === 'unsigned int') {
      fieldFn = '__opt_field_unsigned__';
    } else if (ft === 'long' || ft === 'long long') {
      fieldFn = '__opt_field_long__';
    } else if (ft === 'unsigned long' || ft === 'unsigned long long') {
      fieldFn = '__opt_field_ulong__';
    } else if (ft === 'double') {
      fieldFn = '__opt_field_double__';
    } else if (ft === 'float') {
      fieldFn = '__opt_field_float__';
    } else if (ft === 'bool') {
      fieldFn = '__opt_field_bool__';
    } else if (ft === 'char' || ft === 'unsigned char') {
      fieldFn = '__opt_field_char__';
    } else if (ft === 'std::string' || ft === 'string') {
      fieldFn = '__opt_field_string__';
    }
    if (fieldFn) {
      encoders.push(`${fieldFn}("${f.name}", ${baseExpr}.${f.name})`);
    }
  }
  return encoders;
}

// Classify a container type (from parseDeclaration, which strips the
// `vector<...>` wrapper) so genCaptures can emit a safe capture. Returns
// 'vector_ptr' | 'vector_int' | 'vector_other' | 'opaque' | null (not a container).
// isPointer reflects whether the element type ended in `*` (parseDeclaration
// absorbs a pointer-element's `*` into isPointer).
function containerKind(type, isPointer) {
  if (!type) return null;
  const vm = type.match(/^(std::)?(vector|list|deque|array)\s*<(.+)>$/);
  if (vm) {
    const el = vm[3].trim();
    if (isPointer) return 'vector_ptr';
    if (/^(unsigned\s+)?(int|short|size_t|long|long\s+long|unsigned\s+long|unsigned\s+short)$/.test(el)) return 'vector_int';
    return 'vector_other';
  }
  if (/^(std::)?(map|set|multimap|multiset|unordered_map|unordered_set|queue|stack|priority_queue)\s*</.test(type)) return 'opaque';
  return null;
}

// Build the capture call for a variable known to be a std container
// (vector/array/list/deque). Returns the full `__opt_cap_...__(name, ...);`
// string, or null if `type` is not a recognized container (caller handles the
// non-container fallback). Mirrors the explicit-container branch in genCaptures
// so an `auto` variable that DEDUCES a container type (e.g. `auto u = vec;`
// where vec is std::vector<int>) renders identically to the explicit
// `std::vector<int> u = vec;`.
function containerCaptureExpr(name, type, isPointer) {
  // list / deque are NON-contiguous (no .data()) → __opt_cap_seq__ (deduces T,
  // copies into a contiguous vector). Must be checked before containerKind,
  // which would otherwise route them to a .data() call that won't compile.
  if (type && /^(std::)?(list|deque)\s*</.test(type)) {
    return `__opt_cap_seq__("${name}", ${name});`;
  }
  const ck = containerKind(type, !!isPointer);
  if (!ck) return null;
  if (ck === 'vector_ptr') {
    return `__opt_cap_vector_ptr__("${name}", (const void**)${name}.data(), (int)${name}.size());`;
  }
  if (ck === 'vector_int') {
    return `__opt_cap_vector_int__("${name}", (const int*)${name}.data(), (int)${name}.size());`;
  }
  // vector/array with a non-scalar element type (struct, string, double, ...):
  // no .data()-based overload → opaque (same as the explicit declaration).
  const tname = type.replace(/^std::/, '');
  return `__opt_cap_unknown__("${name}", "${tname}", (void*)&${name});`;
}

// For an `auto`-typed variable, deduce a CONTAINER type from a plain-variable
// initializer (`auto u = vec;`, `auto& r = vec;`). Returns the container
// capture expression for `name` (identical to how the explicit-typed source is
// captured) or null when the initializer isn't a known container variable.
// Follows a bounded chain of `auto` copies (`auto a = v; auto b = a;`) to the
// underlying explicitly-typed container.
function inferAutoContainerCapture(name, info, knownVars) {
  if (!info || !info.init) return null;
  const initStr = info.init.trim().replace(/^=\s*/, '').trim();
  const mv = initStr.match(/^(\w+)$/);   // bare variable: `= vec`
  if (!mv) return null;
  const visited = new Set();
  let src = knownVars.get(mv[1]);
  let hops = 0;
  while (src && src.type === 'auto' && src.init && hops < 4 && !visited.has(src.name)) {
    visited.add(src.name);
    const inner = src.init.trim().replace(/^=\s*/, '').trim().match(/^(\w+)$/);
    if (!inner) break;
    src = knownVars.get(inner[1]);
    hops++;
  }
  if (!src || !src.type || src.isRefOrPtrParam) return null;
  return containerCaptureExpr(name, src.type, !!src.isPointer);
}

// Scalar types that have a direct __opt_cap__ overload in opt_trace.h (so a
// plain `__opt_cap__(name, var)` call will compile and report the right type
// label). Anything NOT in this set is treated as an unknown class/struct type
// and skipped. Pointer suffixes (`... *`) are handled separately by the caller.
const KNOWN_SIMPLE_TYPES = new Set([
  'int', 'signed', 'short', 'long', 'long long', 'size_t',
  'unsigned', 'unsigned int', 'unsigned short', 'unsigned long', 'unsigned long long',
  'double', 'float', 'bool', 'char', 'string', 'std::string'
]);

// Names of the enclosing template's TYPE parameters (class/typename params,
// e.g. `T` in `template <class T, size_t N>`), set by instrumentCode when a
// `template <...>` header is seen and RESET at the start of each instrumentCode
// call. A variable declared with a bare type-parameter type (`T s=a[0];`) is,
// like `auto`, not statically knowable — but it IS a concrete type at runtime,
// so genCaptures captures it via __opt_cap_auto__ (compiler-deduced) instead of
// skipping it as an "unknown class". Without this, `T s=...` / `T c=...` locals
// were silently not visualized (variable-type-capture-triage.md, Site 2).
let templateTypeParams = new Set();

// Generate capture calls for all known variables
function genCaptures(knownVars, heapPointers, deletedPointers, structDefs, excludeVars) {
  let captures = [];
  for (let [name, info] of knownVars) {
    if (excludeVars && excludeVars.has(name)) continue;
    if (info && info.isPack) {
      // Parameter PACK (`const Args &... rest`, `T... vals`). A parameter pack
      // can ONLY be used as `name...` (a pack expansion) — the bare identifier
      // `name` is not a valid expression. Emitting a normal
      // `__opt_cap__(name, name)` capture would therefore be ill-formed C++ and
      // break the whole program's compilation in clang-repl. Skip it: the named
      // leading parameters of the call still render (Change A), and per-element
      // pack expansion is a separate, larger feature.
      continue;
    }
    if (deletedPointers.has(name)) {
      // Deleted pointer: show actual dangling address (NOT 0x0).
      // delete/delete[] does NOT null the pointer — it still holds the old
      // heap address (dangling pointer). We just don't create a heap entry.
      captures.push(`__opt_cap__("${name}", ${name});`);
    } else if (heapPointers.has(name)) {
      // Heap pointer — use heap capture that creates both stack pointer and heap entry
      let sz = heapPointers.get(name);
      if (info && info.type && info.isPointer && structDefs.has(info.type)) {
        // Heap object of a known class/struct (new Person()):
        // __opt_cap_heap__ only has int* overloads, so a class pointer would
        // fail with "no matching function". Render the allocated object as a
        // C_STRUCT (with its fields when available) via __opt_cap_heap_obj__,
        // which takes const void* by value and therefore works for any type.
        const encoders = buildFieldEncoders(`(*${name})`, structDefs.get(info.type));
        const fieldStr = encoders.join(' + "," + ');
        // Mirror __opt_cap_struct__: the __opt_field_*__ calls return std::string,
        // concatenated then converted with .c_str() — do NOT embed the C++ field
        // expressions inside a string literal (that leaves nested unescaped quotes).
        const fieldArg = fieldStr ? `(${fieldStr}).c_str()` : '""';
        captures.push(`__opt_cap_heap_obj__("${name}", "${info.type}", (const void*)${name}, (const void*)&${name}, ${fieldArg});`);
      } else if (sz > 0) {
        // Heap array: new int[size]
        captures.push(`__opt_cap_heap_arr__("${name}", ${name}, ${sz});`);
      } else {
        // Single heap value: new int(42)
        captures.push(`__opt_cap_heap__("${name}", ${name});`);
      }
    } else if (info && info.isArray && info.arrayDims && info.arrayDims.length >= 1) {
      // Array — use __opt_cap_array__ with element count
      let totalSize = info.arrayDims.reduce((a, b) => a * b, 1);
      if (totalSize === 0) {
        // Unsized array (e.g., char str[] = "hello") — treat char[] as string
        if (info.type === 'char') {
          captures.push(`__opt_cap__("${name}", std::string(${name}));`);
        } else {
          captures.push(`__opt_cap__("${name}", ${name});`);
        }
      } else if (info.type === 'char') {
        captures.push(`__opt_cap_array__("${name}", ${name}, ${totalSize});`);
      } else {
        // For int arrays and other types, cast to int* and use int array cap
        captures.push(`__opt_cap_array__("${name}", (int*)${name}, ${totalSize});`);
      }
    } else if (info && info.type && !info.isPointer && structDefs.has(info.type)) {
      // Struct/class variable: capture as C_STRUCT object with fields
      // Uses non-template __opt_cap_struct__ + __opt_field_*__ overloads
      // to avoid WASM traps from templates/typeid/__cxa_demangle.
      const fieldEncoders = buildFieldEncoders(name, structDefs.get(info.type));
      if (fieldEncoders.length > 0) {
        // Build field JSON by concatenating encoded fields with commas
        const fieldStr = fieldEncoders.join(' + "," + ');
        captures.push(`__opt_cap_struct__("${name}", "${info.type}", (void*)&${name}, (${fieldStr}).c_str());`);
      } else {
        captures.push(`__opt_cap_struct__("${name}", "${info.type}", (void*)&${name}, "");`);
      }
    } else if (info && info.type && /^(std::)?(list|deque)\s*</.test(info.type)) {
      // std::list / std::deque are NON-contiguous: they have NO .data() member,
      // so the __opt_cap_vector_*__ path (which calls name.data()) would fail to
      // compile with "no member named 'data' in 'std::list<int>'". Instead
      // __opt_cap_seq__<T> (deduced from the argument) copies the elements into
      // a contiguous std::vector<T> and encodes each via __opt_encode_data__, so
      // EVERY supported element type renders — int/long/size_t/double/char/bool/
      // std::string/T*/struct — with no per-type overloads and no .data() call.
      // This branch MUST come before the vector/array containerKind branch below.
      captures.push(`__opt_cap_seq__("${name}", ${name});`);
    } else if (info && info.type && containerKind(info.type, !!info.isPointer)) {
      // std::vector<T> / other containers. parseDeclaration strips the
      // `vector<...>` wrapper (type becomes `vector<int>`), and for pointer
      // elements the trailing `*` is absorbed into isPointer. Previously
      // pointer-element containers fell through to `__opt_cap__(name, name)`
      // which no overload accepts → "no matching function" (the WHOLE program
      // failed to compile). We emit a plain .data()/.size() call (NOT the
      // vector by reference, which would need a WASM-fragile template) so the
      // elements render as a C_ARRAY; pointer elements draw arrows via the
      // existing C_DATA-pointer rendering (no frontend change).
      const ck = containerKind(info.type, !!info.isPointer);
      if (ck === 'vector_ptr') {
        captures.push(`__opt_cap_vector_ptr__("${name}", (const void**)${name}.data(), (int)${name}.size());`);
      } else if (ck === 'vector_int') {
        captures.push(`__opt_cap_vector_int__("${name}", (const int*)${name}.data(), (int)${name}.size());`);
      } else {
        const tname = info.type.replace(/^std::/, '');
        captures.push(`__opt_cap_unknown__("${name}", "${tname}", (void*)&${name});`);
      }
    } else if (name === 'this') {
      // 'this' pointer — handled by __opt_trace_fn_this__, skip here
    } else if (info && info.type === 'auto') {
      // auto type — try to infer actual type from initializer expression.
      // Pattern: auto [&]var = ClassName::method() or ClassName constructor
      let inferredType = null;
      if (info.init) {
        // Check for ClassName::method() pattern
        let m = info.init.match(/(\w+)::\w+\(/);
        if (m && structDefs.has(m[1])) {
          inferredType = m[1];
        }
        // Check for ClassName constructor call: ClassName(...)
        if (!inferredType) {
          m = info.init.match(/^=(\w+)\(/);
          if (m && structDefs.has(m[1])) {
            inferredType = m[1];
          }
        }
      }
      if (inferredType && structDefs.has(inferredType)) {
        // Use struct capture with inferred type
        const fields = structDefs.get(inferredType);
        const fieldEncoders = [];
        for (const f of fields) {
          if (f.isArray) continue;
          let fieldFn = null;
          const ft = f.type;
          if (f.isPointer) {
            if (ft === 'char' || ft === 'const char') {
              fieldFn = '__opt_field_const_char_ptr__';
            } else {
              fieldFn = '__opt_field_ptr__';
            }
          } else if (ft === 'short') {
            fieldFn = '__opt_field_short__';
          } else if (ft === 'unsigned short') {
            fieldFn = '__opt_field_ushort__';
          } else if (ft === 'int' || ft === 'size_t') {
            fieldFn = '__opt_field_int__';
          } else if (ft === 'unsigned' || ft === 'unsigned int') {
            fieldFn = '__opt_field_unsigned__';
          } else if (ft === 'long' || ft === 'long long') {
            fieldFn = '__opt_field_long__';
          } else if (ft === 'unsigned long' || ft === 'unsigned long long') {
            fieldFn = '__opt_field_ulong__';
          } else if (ft === 'double') {
            fieldFn = '__opt_field_double__';
          } else if (ft === 'float') {
            fieldFn = '__opt_field_float__';
          } else if (ft === 'bool') {
            fieldFn = '__opt_field_bool__';
          } else if (ft === 'char' || ft === 'unsigned char') {
            fieldFn = '__opt_field_char__';
          } else if (ft === 'std::string' || ft === 'string') {
            fieldFn = '__opt_field_string__';
          }
          if (fieldFn) {
            fieldEncoders.push(`${fieldFn}("${f.name}", ${name}.${f.name})`);
          }
        }
        if (fieldEncoders.length > 0) {
          const fieldStr = fieldEncoders.join(' + "," + ');
          captures.push(`__opt_cap_struct__("${name}", "${inferredType}", (void*)&${name}, (${fieldStr}).c_str());`);
        } else {
          captures.push(`__opt_cap_struct__("${name}", "${inferredType}", (void*)&${name}, "");`);
        }
      } else if (info.isReference) {
        // Reference auto. `auto& r = vec;` DEDUCES vec's type, so when the
        // initializer is a known container render r as that sequence (the
        // reference aliases it, so the capture is identical to the copy).
        // Otherwise fall back to the opaque "auto" reference capture.
        const refContainerExpr = inferAutoContainerCapture(name, info, knownVars);
        if (refContainerExpr) {
          captures.push(refContainerExpr);
        } else {
          captures.push(`__opt_cap_unknown__("${name}", "auto", (void*)&${name});`);
        }
      } else {
        // Non-reference auto. Container deduction FIRST: `auto u = vec;` where
        // vec is a known std container must render as a SEQUENCE (captured
        // below), not the opaque __opt_cap_auto__ template — this was the bug
        // (an auto vector copy wasn't visualized like the explicit `vec`).
        // Otherwise infer a literal type, else let the compiler deduce it.
        const containerExpr = inferAutoContainerCapture(name, info, knownVars);
        let inferredSimpleType = null;
        if (info.init) {
          // Collapse whitespace right after the '=' so that literal inference
          // works for BOTH `auto x = 12uLL;` (space) and `auto x=12uLL;`.
          // Without this, `= 12uLL` fails every `^=...` pattern below and the
          // var falls back to the "auto" label instead of its real type.
          const initStr = info.init.trim().replace(/^=\s+/, '=');
          // Integer literals with suffixes. C++ suffix chars: u/U (unsigned) and
          // l/L (long) may appear in EITHER order, and 'll'/'LL' = long long.
          // Count the l's so `12uLL` → unsigned long long (not the 32-bit
          // `unsigned long` the old single-char check produced).
          if (/^=-?\d+[uU]?[lL]?[lL]?$/.test(initStr)) {
            const hasU = /[uU]/.test(initStr);
            const lCount = (initStr.match(/[lL]/g) || []).length;
            const sign = hasU ? 'unsigned ' : '';
            if (lCount >= 2) inferredSimpleType = sign + 'long long';
            else if (lCount === 1) inferredSimpleType = sign + 'long';
            else inferredSimpleType = hasU ? 'unsigned' : 'int';
          }
          // Floating point literals
          else if (/^=-?\d+\.\d*[fF]?$/.test(initStr) || /^=-?\d+[eE][+-]?\d+$/.test(initStr)) {
            if (/[fF]$/.test(initStr)) inferredSimpleType = 'float';
            else inferredSimpleType = 'double';
          }
          // Boolean literals
          else if (/^=(true|false)$/.test(initStr)) {
            inferredSimpleType = 'bool';
          }
          // Character literals
          else if (/^='.'$/.test(initStr) || /^='\\.'$/.test(initStr)) {
            inferredSimpleType = 'char';
          }
          // String literals → const char*
          else if (/^=".*"$/.test(initStr)) {
            inferredSimpleType = 'const char*';
          }
        }
        if (containerExpr) {
          // Container copied from a known variable — emit the SEQUENCE capture.
          captures.push(containerExpr);
        } else if (inferredSimpleType) {
          // We know the simple type — cast and use the right overload
          if (inferredSimpleType === 'const char*') {
            captures.push(`__opt_cap__("${name}", ${name});`);
          } else {
            captures.push(`__opt_cap__("${name}", (static_cast<${inferredSimpleType}>(${name})));`);
          }
        } else {
          // Can't determine the type statically (multi-line ternary, function
          // call, etc.) — let the COMPILER deduce it via the template param T.
          // __opt_cap_auto__ encodes through __opt_encode_data__, which renders
          // arithmetic types with their real name + value (e.g. "long long = 5"),
          // strings, bool, char, pointers, and classes — so `auto ret = <expr>`
          // shows its deduced type instead of opaque "auto". (Lambdas /
          // std::function still resolve to <unknown> via the template.)
          captures.push(`__opt_cap_auto__("${name}", ${name});`);
        }
      }
    } else if (info && info.isRefOrPtrParam) {
      // Reference-to-array `const int (&arr)[]` or function-pointer
      // `int (*cmp)(int,int)` parameter: at runtime `arr` decays to `const int*`
      // and `cmp` is a pointer, so the generic `__opt_cap__` const-void* overload
      // accepts it. Shows the parameter in the function frame (its address), which
      // is what Python Tutor does for such params. Without this branch the param
      // fell into the "unknown class — skip" case and never rendered.
      captures.push(`__opt_cap__("${name}", (const void*)${name});`);
    } else if (info && info.type && !info.isPointer && !info.isArray && !structDefs.has(info.type) &&
               templateTypeParams.has(info.type)) {
      // Declared with a TEMPLATE TYPE PARAMETER (`T s=a[0];` in
      // `template <class T>`). Like `auto`, the concrete type isn't knowable
      // statically, but it IS a real type at runtime — let the compiler deduce
      // it via __opt_cap_auto__. Without this the bare `T` fell into the
      // "unknown class" skip below and the local was never visualized.
      captures.push(`__opt_cap_auto__(\"${name}\", ${name});`);
    } else if (info && info.type && !info.isPointer && !info.isArray && !structDefs.has(info.type) &&
               !KNOWN_SIMPLE_TYPES.has(info.type) && !info.type.endsWith('*')) {
      // Unknown class/struct type — skip (can't capture without templates)
    } else {
      // All other types: use overloaded __opt_cap__
      captures.push(`__opt_cap__("${name}", ${name});`);
    }
  }
  return captures;
}

function instrumentCode(sourceCode) {
  const lines = sourceCode.split('\n');

  // Track all declared variables (type info)
  // Map from variable name → type info
  let knownVars = new Map();

  // Track global (file-scope) variables
  let globalVars = [];
  // Track static local variables (visible only in their declaring function,
  // but moved to globals section by runner.ts for visualization)
  let staticVars = new Set();

  // Track heap-allocated pointers: name → arraySize (0 = single value, >0 = array)
  let heapPointers = new Map();
  // Track deleted pointers (after delete/delete[], no heap entry should be created)
  let deletedPointers = new Set();

  // Track current scope (brace depth → list of vars declared at that depth)
  let scopeStack = [{ depth: 0, vars: new Set() }];

  // Output lines
  let output = [];

  // Track if we're inside a function body (to skip instrumentation at file scope)
  let inFunctionBody = false;
  let mainFrameEnsured = false;

  // Track if we're inside a member function (inside a struct/class body)
  let inMemberFunction = false;
  let memberFunctionStructName = '';
  let memberFunctionIsStatic = false;
  let memberFunctionScopeDepth = 0;  // scopeStack.length at entry

  // Track if we're inside a struct/class body (to skip variable declarations)
  let inStructBody = false;
  let structBraceDepth = 0;

  // Track local class/struct bodies inside function bodies
  let inLocalClassBody = false;
  let localClassBraceDepth = 0;
  let localClassName = '';
  let localClassFields = [];
  let localClassAccessLevel = 'public';

  // Track brace-less control flow (for/while/if without {) — next line is the body
  let pendingBracelessBody = false;
  // Track multi-line statement continuation (expression spanning multiple lines
  // without a top-level semicolon, e.g. `std::cout << 1 \n << 2;`)
  let inMultiLineStmt = false;
  // Defer block-opening declarations (e.g. `auto lambda = [...] { ... }`): a
  // variable whose initializer opens a multi-line block must NOT be added to
  // knownVars until that block closes. Adding it immediately would (a) make the
  // next in-block trace emit `(void*)&name` INSIDE name's own `auto` initializer
  // — illegal C++ ("use of 'x' before deduction of 'auto'") — and (b) scope it to
  // the inner block so it vanishes from the outer scope after the `};`. A stack
  // of {depth, decls} so nested lambdas each flush at their own closing brace.
  let pendingBlocks = [];   // entries: { depth: scopeStack.length when opened, decls: [{name,...}] }
  // Stack of lambda bodies currently open: { captures: Set|null, params: [names], scopeDepth }
  // Used to restrict which variables a trace inside a lambda body may capture
  // (only the lambda's captures + params + its own locals; null captures = [&]/[=] → all).
  let lambdaStack = [];
  let currentStructName = '';
  let currentStructFields = [];
  let currentAccessLevel = 'public'; // default for struct

  // Map: struct name → array of {name, type}
  let structDefs = new Map();

  // Track all function definitions: name → {startLine, endLine, params}
  let functionDefs = [];

  // Current function name (for frame management) and a stack for nesting
  let currentFunc = 'main';
  let funcNameStack = ['main'];

  // Reset per-call template type-parameter tracking (module-scope, shared with
  // genCaptures). instrumentCode can be called repeatedly (re-runs), so start
  // each run with a fresh set.
  templateTypeParams = new Set();

  // Reconstruct a MULTI-LINE function signature that this "{" line opens.
  // e.g.
  //   std::vector<int> merge_sorted(std::vector<int> vec1,
  //                                 std::vector<int> vec2)
  //   {
  // The single-line detector needs "name(params) {" on ONE line, so it misses
  // this; without a fix the body is treated as file scope and the function's
  // locals leak into the next function's frame ("use of undeclared identifier").
  // Join up to a few lines before the brace and test whether they form a
  // balanced "... name(params)" ending in a top-level ')'. Returns
  // { name, params } or null. `lines` is the full line array, `braceIdx` the
  // index of the "{" line.
  function reconstructMultiLineSig(lines, braceIdx) {
    for (let k = 1; k <= 8 && k <= braceIdx; k++) {
      const parts = lines.slice(braceIdx - k, braceIdx);
      const text = stripCommentsAndStrings(parts.join('\n')).replace(/\s+/g, ' ').trim();
      if (!text.endsWith(')')) continue;
      let d = 0, bad = false;
      for (const ch of text) {
        if (ch === '(') d++;
        else if (ch === ')') { d--; if (d < 0) { bad = true; break; } }
      }
      if (bad || d !== 0) continue;
      let depth = 0, openIdx = -1;
      for (let c = text.length - 1; c >= 0; c--) {
        if (text[c] === ')') depth++;
        else if (text[c] === '(') { depth--; if (depth === 0) { openIdx = c; break; } }
      }
      if (openIdx < 0) continue;
      const before = text.substring(0, openIdx).trim();
      const nm = before.match(/([A-Za-z_]\w*)\s*$/);
      if (!nm) continue;
      const name = nm[1];
      if (['if','for','while','switch','else','do','catch','try','return','sizeof','new','delete'].includes(name)) continue;
      if (before.replace(/\s*$/, '').endsWith('=')) continue;  // global init "int g = f(" is a call
      const params = text.substring(openIdx + 1, text.length - 1).trim();
      return { name, params };
    }
    return null;
  }

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    let lineNum = i + 1;

    // Strip comments for analysis but keep original for output
    let stripped = stripCommentsAndStrings(line).trim();
    // Set when a "} else {"-style line's CLOSING brace was already handled in the
    // "{" branch below (close-before-open ordering), so the separate "}" handler
    // must not pop the scope a second time.
    let closedOnOpenLine = false;

    // Flush deferred block-opening declarations whose initializer block has now
    // closed. After a `};` popped its block scope, the owning scope is the
    // current top; any pending decl owned by that scope is now fully initialized
    // (its `auto` type deduced), so register it in knownVars + the owner scope.
    // This makes it visible in the next statement's trace — at a point where
    // `(void*)&name` is legal (we're past the initializer, back in the owner scope).
    if (pendingBlocks.length > 0) {
      const top = scopeStack[scopeStack.length - 1];
      pendingBlocks = pendingBlocks.filter((pb) => {
        if (pb.ownerScope === top) {
          for (let d of pb.decls) {
            knownVars.set(d.name, d);
            top.vars.add(d.name);
            if (d.isStatic) staticVars.add(d.name);
          }
          return false; // consumed
        }
        return true;
      });
    }

    // Skip empty lines and preprocessor directives
    if (stripped === '' || stripped.startsWith('#')) {
      output.push(line);
      continue;
    }

    // Detect a template header line (`template <class T, typename U, size_t N>`).
    // Record the TYPE-parameter names (class/typename, not the non-type value
    // params like `size_t N`) so a later `T s=...` declaration in the templated
    // function is captured (compiler-deduced) instead of skipped as an unknown
    // type. The header line itself has no statement, so just emit it and move
    // on (it must NOT be fed to the multi-line-statement detector below).
    if (stripped.match(/^template\s*</)) {
      const tmatch = stripped.match(/^template\s*<([^>]*)>/);
      if (tmatch) {
        const tm = tmatch[1].matchAll(/\b(class|typename)\s+([A-Za-z_]\w*)/g);
        for (const m of tm) templateTypeParams.add(m[2]);
      }
      // Emit the main-frame marker BEFORE the template header. This branch
      // `continue`s below, which SKIPS the mainFrameEnsured check further down
      // (the "first non-preprocessor line" guard). Without this, that check
      // fires on the NEXT line — wedging `__opt_ensure_frame__("main", 0);`
      // between the `template<...>` header and the function it modifies. The
      // compiler then reads the header as a template definition of that call,
      // so the function's type parameter `T` is no longer a known type ->
      // "error: a type specifier is required for all declarations". Placing the
      // marker before the header keeps the header directly attached to its
      // definition (the same top-level position the non-template path uses).
      if (!inFunctionBody && !inStructBody && !mainFrameEnsured) {
        output.push('__opt_ensure_frame__("main", 0);');
        mainFrameEnsured = true;
      }
      output.push(line);
      continue;
    }

    // Add #line directive to map instrumented code back to user's source
    // NOTE: #line directives cause "Decl inserted into wrong lexical context"
    // assertion in clang-repl, so we DON'T use them inside function bodies.
    // Instead, error line mapping is handled by identifier search in runner.ts.

    // First non-preprocessor line — ensure main frame is pushed
    if (!inFunctionBody && !inStructBody && !mainFrameEnsured) {
      // Push ensure_frame as a separate statement
      output.push('__opt_ensure_frame__("main", 0);');
      mainFrameEnsured = true;
    }

    // Detect local class/struct definition inside a function body
    if (inFunctionBody && !inLocalClassBody) {
      let localClassMatch = stripped.match(/^(struct|class)\s+(\w+)\s*(?:final\s*)?(?::\s*[^{]*)?\{/);
      if (localClassMatch) {
        inLocalClassBody = true;
        localClassBraceDepth = 0;
        localClassName = localClassMatch[2];
        localClassFields = [];
        localClassAccessLevel = (localClassMatch[1] === 'class') ? 'private' : 'public';
        for (let c of stripped) {
          if (c === '{') localClassBraceDepth++;
          if (c === '}') localClassBraceDepth--;
        }
        output.push(line);
        if (localClassBraceDepth <= 0) {
          inLocalClassBody = false;
        }
        continue;
      }
    }

    // If inside a local class/struct body, handle field declarations AND
    // member function instrumentation (mirrors the global struct handler).
    // Skip when inside a member function — those lines are handled by the
    // general function-body instrumentation path below.
    if (inFunctionBody && inLocalClassBody && !inMemberFunction) {
      // Track braces to detect the end of the local class body
      for (let c of stripped) {
        if (c === '{') localClassBraceDepth++;
        if (c === '}') localClassBraceDepth--;
      }
      // Register the local class when its body ends
      if (localClassBraceDepth <= 0) {
        // Always register local classes, even with no public fields.
        // This ensures they show as "object ClassName" instead of <unknown>.
        if (localClassName) {
          structDefs.set(localClassName, localClassFields);
        }
        inLocalClassBody = false;
        output.push(line);
        continue;
      }
      // Skip access specifiers but track the current access level
      let accessMatch = stripped.match(/^(public|private|protected)\s*:/);
      if (accessMatch) {
        localClassAccessLevel = accessMatch[1];
        output.push(line);
        continue;
      }

      // Detect member function definition (same regex as global struct handler)
      let memberFuncMatch = stripped.match(/^(?:(?:virtual|static|inline|explicit|friend|const)\s+)*(?:[\w:~]+[&\s]+)*&?\s*(~?\w+|operator\s*[()]=≠%&|^~]*|operator\s*\+\+|operator\s*--|operator\s*\(\))\s*\(([^)]*)\)\s*(?:(?:const|override|noexcept|final|volatile|&|&&)\s*)*(?::\s*[^{]*)?\{/);
      if (!memberFuncMatch) {
        let opCallMatch = stripped.match(/^(?:(?:virtual|static|inline|explicit|friend|const)\s+)*(?:[\w:~]+[&\s]+)*&?\s*(operator\s*\(\))\s*\(([^)]*)\)\s*(?:(?:const|override|noexcept|final|volatile|&|&&)\s*)*(?::\s*[^{]*)?\{/);
        if (opCallMatch) memberFuncMatch = opCallMatch;
      }
      if (!memberFuncMatch) {
        let opCallMatch2 = stripped.match(/^(?:(?:virtual|static|inline|explicit|friend|const)\s+)*(?:[\w:~]+[&\s]+)*&?\s*(operator\s*\(\))\s*\(((?:[^()]|\([^)]*\))*)\)\s*(?:(?:const|override|noexcept|final|volatile|&|&&)\s*)*(?::\s*[^{]*)?\{/);
        if (opCallMatch2) memberFuncMatch = opCallMatch2;
      }
      if (memberFuncMatch) {
        let rawName = memberFuncMatch[1].trim();
        let funcName = rawName.split(/\s+/).pop();
        let qualifiedName = `${localClassName}::${funcName}`;
        let isStaticMember = stripped.includes('static');
        let params = memberFuncMatch[2].trim();
        // Empty body inline "{}" or "{};"
        if (stripped.match(/\{\s*\}\s*;?$/)) {
          let beforeBrace = line.substring(0, line.indexOf('{') + 1);
          let afterBrace = line.substring(line.indexOf('{') + 1);
          output.push(beforeBrace);
          if (isStaticMember) {
            output.push(`__opt_trace_fn__("${qualifiedName}", ${lineNum});`);
          } else {
            output.push(`__opt_trace_fn_this__("${qualifiedName}", ${lineNum}, "${localClassName}", (void*)this);`);
          }
          output.push(`__opt_trace_end__();`);
          output.push(afterBrace);
          continue;
        }
        // Single-line function body — split into multi-line for instrumentation
        let bodyCloseIdx = stripped.lastIndexOf('}');
        if (bodyCloseIdx > stripped.indexOf('{')) {
          let braceIdx = line.indexOf('{');
          let closeIdx = line.lastIndexOf('}');
          let beforeBrace = line.substring(0, braceIdx + 1);
          let bodyContent = line.substring(braceIdx + 1, closeIdx).trim();
          let afterBrace = line.substring(closeIdx);
          output.push(beforeBrace);
          if (isStaticMember) {
            output.push(`__opt_trace_fn__("${qualifiedName}", ${lineNum});`);
          } else {
            output.push(`__opt_trace_fn_this__("${qualifiedName}", ${lineNum}, "${localClassName}", (void*)this);`);
          }
          output.push(`__opt_trace_end__();`);
          if (bodyContent) output.push(bodyContent + ';');
          output.push(afterBrace);
          continue;
        }
        // Multi-line function body — instrument it
        inMemberFunction = true;
        memberFunctionStructName = localClassName;
        memberFunctionIsStatic = isStaticMember;
        memberFunctionScopeDepth = scopeStack.length;
        functionDefs.push({name: qualifiedName, startLine: lineNum, params: params, isMember: true, structName: localClassName});
        currentFunc = qualifiedName;
        funcNameStack.push(qualifiedName);

        output.push(line);
        if (isStaticMember) {
          output.push(`__opt_trace_fn__("${qualifiedName}", ${lineNum});`);
        } else {
          output.push(`__opt_trace_fn_this__("${qualifiedName}", ${lineNum}, "${localClassName}", (void*)this);`);
        }
        output.push(`__opt_trace_end__();`);
        // Push new scope for member function
        scopeStack.push({ depth: scopeStack[scopeStack.length-1].depth + 1, vars: new Set() });

        // Parse function parameters
        if (params) {
          let paramParts = [];
          let depth = 0;
          let current = '';
          for (let j = 0; j < params.length; j++) {
            const c = params[j];
            if (c === '<' || c === '(' || c === '[') depth++;
            if (c === '>' || c === ')' || c === ']') depth--;
            if (c === ',' && depth === 0) { paramParts.push(current.trim()); current = ''; }
            else current += c;
          }
          if (current.trim()) paramParts.push(current.trim());
          for (let p of paramParts) {
            let declared = parseDeclaration(p);
            for (let d of declared) {
              knownVars.set(d.name, d);
              scopeStack[scopeStack.length-1].vars.add(d.name);
            }
          }
        }
        // Add 'this' for non-static member functions
        if (!stripped.includes('static')) {
          let thisInfo = {name: 'this', type: localClassName + '*', isArray: false, isPointer: true};
          knownVars.set('this', thisInfo);
          scopeStack[scopeStack.length-1].vars.add('this');
        }
        continue;
      }

      // Skip constructor initializer lists on their own line
      if (stripped.includes(':') && !stripped.match(/^\s*(public|private|protected)\s*:/) && !stripped.includes('{')) {
        output.push(line);
        continue;
      }
      // Parse field declarations — collect only public fields.
      // Private members can't be accessed from outside the class.
      let fieldDecl = parseDeclaration(stripped);
      for (let d of fieldDecl) {
        d.access = localClassAccessLevel;
        if (localClassAccessLevel === 'public') {
          localClassFields.push(d);
        }
      }
      output.push(line);
      continue;
    }

    // If inside struct/class body (but NOT inside a member function), handle field declarations
    if (inStructBody && !inFunctionBody) {
      // Track braces inside struct body
      for (let c of stripped) {
        if (c === '{') structBraceDepth++;
        if (c === '}') structBraceDepth--;
      }
      // Check if struct body ended
      if (structBraceDepth <= 0) {
        inStructBody = false;
        // Always register structs/classes, even with no public fields.
        // This ensures they show as "object ClassName" instead of <unknown>.
        if (currentStructName) {
          structDefs.set(currentStructName, currentStructFields);
        }
        output.push(line);
        continue;
      }
      // Skip access specifiers — but track the current access level
      let accessMatch = stripped.match(/^(public|private|protected)\s*:/);
      if (accessMatch) {
        currentAccessLevel = accessMatch[1];
        output.push(line);
        continue;
      }

      // Detect member function definition: has parentheses and opening brace
      // e.g., "Point(int x, int y) : x(x), y(y) {" or "int getX() {"
      // Also handle inline definitions: "void foo() { ... }"
      // Allow const, override, noexcept, final, volatile, & , && between ) and { or :
      // Handle optional leading keywords: virtual, static, inline, explicit, friend, const
      // Handle operator overloads: operator(), operator++, operator=, etc.
      // Handle ref-qualified return types: const static Printer &get_print()
      let memberFuncMatch = stripped.match(/^(?:(?:virtual|static|inline|explicit|friend|const)\s+)*(?:[\w:~]+[&\s]+)*&?\s*(~?\w+|operator\s*[()]=≠%&|^~]*|operator\s*\+\+|operator\s*--|operator\s*\(\))\s*\(([^)]*)\)\s*(?:(?:const|override|noexcept|final|volatile|&|&&)\s*)*(?::\s*[^{]*)?\{/);
      if (!memberFuncMatch) {
        // Try operator() specifically: "void operator()(...) {"
        let opCallMatch = stripped.match(/^(?:(?:virtual|static|inline|explicit|friend|const)\s+)*(?:[\w:~]+[&\s]+)*&?\s*(operator\s*\(\))\s*\(([^)]*)\)\s*(?:(?:const|override|noexcept|final|volatile|&|&&)\s*)*(?::\s*[^{]*)?\{/);
        if (opCallMatch) memberFuncMatch = opCallMatch;
      }
      if (!memberFuncMatch) {
        // Try operator() with nested parens in params
        let opCallMatch2 = stripped.match(/^(?:(?:virtual|static|inline|explicit|friend|const)\s+)*(?:[\w:~]+[&\s]+)*&?\s*(operator\s*\(\))\s*\(((?:[^()]|\([^)]*\))*)\)\s*(?:(?:const|override|noexcept|final|volatile|&|&&)\s*)*(?::\s*[^{]*)?\{/);
        if (opCallMatch2) memberFuncMatch = opCallMatch2;
      }
      if (memberFuncMatch) {
        // Extract function name — could be "Point", "~Point", "getX", "operator=", etc.
        let rawName = memberFuncMatch[1].trim();
        let funcName = rawName.split(/\s+/).pop(); // take last word (handles "int getX")
        // Qualify with struct name: Point::getX, Point::Point, etc.
        let qualifiedName = `${currentStructName}::${funcName}`;
        let isStaticMember = stripped.includes('static');
        let params = memberFuncMatch[2].trim();
        // Don't instrument if it's an empty body inline "{}" or "{};"
        if (stripped.match(/\{\s*\}\s*;?$/)) {
          // Empty body — inject trace inside the body by splitting the line
          let braceIdx = stripped.indexOf('{');
          let beforeBrace = line.substring(0, line.indexOf('{') + 1);
          let afterBrace = line.substring(line.indexOf('{') + 1);
          output.push(beforeBrace);
          if (isStaticMember) {
            output.push(`__opt_trace_fn__("${qualifiedName}", ${lineNum});`);
          } else {
            output.push(`__opt_trace_fn_this__("${qualifiedName}", ${lineNum}, "${currentStructName}", (void*)this);`);
          }
          output.push(`__opt_trace_end__();`);
          output.push(afterBrace);
          continue;
        }
        // Check if the function body is entirely on one line
        let bodyCloseIdx = stripped.lastIndexOf('}');
        if (bodyCloseIdx > stripped.indexOf('{')) {
          // Single-line function body — instrument by splitting
          let beforeBrace = line.substring(0, line.indexOf('{') + 1);
          let afterBrace = line.substring(line.indexOf('{') + 1);
          output.push(beforeBrace);
          if (isStaticMember) {
            output.push(`__opt_trace_fn__("${qualifiedName}", ${lineNum});`);
          } else {
            output.push(`__opt_trace_fn_this__("${qualifiedName}", ${lineNum}, "${currentStructName}", (void*)this);`);
          }
          output.push(`__opt_trace_end__();`);
          output.push(afterBrace);
          continue;
        }
        // Multi-line function body — instrument it
        inFunctionBody = true;
        inMemberFunction = true;
        memberFunctionStructName = currentStructName;
        memberFunctionIsStatic = isStaticMember;
        memberFunctionScopeDepth = scopeStack.length;
        functionDefs.push({name: qualifiedName, startLine: lineNum, params: params, isMember: true, structName: currentStructName});
        currentFunc = qualifiedName;
        funcNameStack.push(qualifiedName);

        // Output the function signature line
        output.push(line);
        // Inject a trace call at function entry
        if (isStaticMember) {
          output.push(`__opt_trace_fn__("${qualifiedName}", ${lineNum});`);
        } else {
          output.push(`__opt_trace_fn_this__("${qualifiedName}", ${lineNum}, "${currentStructName}", (void*)this);`);
        }
        output.push(`__opt_trace_end__();`);
        // Push new scope
        scopeStack.push({ depth: scopeStack[scopeStack.length-1].depth + 1, vars: new Set() });

        // Parse function parameters and add to knownVars
        if (params) {
          let paramParts = [];
          let depth = 0;
          let current = '';
          for (let j = 0; j < params.length; j++) {
            const c = params[j];
            if (c === '<' || c === '(' || c === '[') depth++;
            if (c === '>' || c === ')' || c === ']') depth--;
            if (c === ',' && depth === 0) { paramParts.push(current.trim()); current = ''; }
            else current += c;
          }
          if (current.trim()) paramParts.push(current.trim());
          
          for (let p of paramParts) {
            let declared = parseDeclaration(p);
            for (let d of declared) {
              knownVars.set(d.name, d);
              scopeStack[scopeStack.length-1].vars.add(d.name);
            }
          }
        }
        // Add 'this' as a known variable for member functions (except static)
        // 'this' is a pointer — encode it as a regular C_DATA pointer
        if (!stripped.includes('static')) {
          let thisInfo = {name: 'this', type: currentStructName + '*', isArray: false, isPointer: true};
          knownVars.set('this', thisInfo);
          scopeStack[scopeStack.length-1].vars.add('this');
        }
        continue;
      }

      // Skip constructor initializer lists on their own line (lines with `:` that aren't access specifiers)
      if (stripped.includes(':') && !stripped.match(/^\s*(public|private|protected)\s*:/) && !stripped.includes('{')) {
        output.push(line);
        continue;
      }
      // Parse field declarations — collect only public fields for visualization.
      // Private members can't be accessed from outside the class (offsetof also
      // enforces access control in Clang), so we skip them. Classes with only
      // private fields will show as "object ClassName" with no field values.
      let fieldDecl = parseDeclaration(stripped);
      for (let d of fieldDecl) {
        d.access = currentAccessLevel;
        if (currentAccessLevel === 'public') {
          currentStructFields.push(d);
        }
      }
      output.push(line);
      continue;
    }

    // Check for opening brace — entering a new scope
    // This check must come BEFORE the global variable check, because
    // function definitions like "int add(int a, int b) {" also match
    // parseDeclaration's skip pattern but need to be handled as functions
    if (stripped.includes('{')) {
      // A line like "} else {" / "} catch (...) {" closes one block AND opens
      // the next on the SAME line. The "{" is normally processed before the
      // "}" (which lives further down), so the new scope would be pushed before
      // the old one is popped — the just-closed block's locals then stay in
      // knownVars and leak into the new block's captures ("use of undeclared
      // identifier" in the else branch). Handle the close first when a "}"
      // precedes the "{", and flag it so the "}" handler below doesn't pop again.
      if (stripped.startsWith('}') && scopeStack.length > 1) {
        let closed = scopeStack.pop();
        for (let v of closed.vars) {
          knownVars.delete(v); heapPointers.delete(v); deletedPointers.delete(v);
        }
        if (lambdaStack.length > 0 && lambdaStack[lambdaStack.length-1].scopeDepth === scopeStack.length) {
          lambdaStack.pop();
        }
        closedOnOpenLine = true;
      }
      // Check if this is a function body opening
      // e.g., "int main() {" or "void foo(int x) {"
      let funcMatch = stripped.match(/(\w[\w:]*)\s+(\w+)\s*\(([^)]*)\)\s*\{/);
      if (!funcMatch) {
        // The primary regex's return-type group `(\w[\w:]*)` only matches a plain
        // (or `::`-qualified) word, so it FAILS on:
        //   template returns:  list<int> f(){}, std::vector<int> f(){},
        //                      std::map<int,std::string> f(){}
        //   reference returns: std::string& f(){}, int&& f(){}
        //   pointer returns:   Point* f(){}
        // When such a function is not recognized, inFunctionBody stays false in
        // its body, its locals get registered as FILE-SCOPE (global) vars, and
        // those globals are then copied into main's frame — where they're out of
        // scope — so the next trace emits e.g. __opt_cap_seq__("output", output)
        // inside main and clang-repl fails with "use of undeclared identifier".
        // Fallback: key on the function NAME (the identifier immediately before
        // "(params) {"), treating everything before it as a free-form return
        // type. Same 3-group layout as the primary (name=group2, params=group3),
        // so all downstream handling is unchanged; the keyword check below still
        // rejects if/for/while/switch/else/do/catch/try.
        funcMatch = stripped.match(/(.*)\s+(\w+)\s*\(([^)]*)\)\s*\{/);
      }
      if (funcMatch && !parensBalanced(funcMatch[3])) {
        // Primary regex matched, but its parameter group has unbalanced
        // parentheses — a signature whose parameter list contains nested
        // parens (reference-to-array `const int (&arr)[]`, function-pointer
        // `int (*cmp)(int,int)`). The `[^)]*` group truncated at the first `)`,
        // so the captured params are wrong. Re-match with the balanced-paren
        // detector to get the full parameter list.
        const m = __optMatchFuncBalanced(line);
        if (m) funcMatch = m;
      } else if (!funcMatch) {
        // Both regex attempts failed; try the balanced-paren detector as a
        // last resort (e.g. a return type the greedy free-form regex mishandled).
        const m = __optMatchFuncBalanced(line);
        if (m) funcMatch = m;
      }
      // Multi-line signature: the "{" is on its OWN line and the parameter
      // list closed on an earlier line ("name(params)" then "{"). None of the
      // single-line detectors match a bare "{", so reconstruct the signature by
      // scanning backward. Only at file scope (not in a function or struct body)
      // and only for a lone "{". On success synthesize a funcMatch in the same
      // 3-group layout (name=group2, params=group3) so the shared handler below
      // runs unchanged.
      if (!funcMatch && !inFunctionBody && !inStructBody && /^\{\s*$/.test(stripped)) {
        const mml = reconstructMultiLineSig(lines, i);
        if (mml) funcMatch = [null, null, mml.name, mml.params];
      }
      if (funcMatch && !['if','for','while','switch','else','do','catch','try'].includes(funcMatch[2])) {
        let funcName = funcMatch[2];
        let params = funcMatch[3].trim();
        inFunctionBody = true;
        functionDefs.push({name: funcName, startLine: lineNum, params: params});
        currentFunc = funcName;
        funcNameStack.push(funcName);

        // Parse function parameters (BEFORE emitting the entry trace) so the
        // entry step can capture them. Split top-level comma-separated
        // parameter declarations (angle/paren/bracket-aware) and parse each.
        let paramDecls = [];
        if (params) {
          let paramParts = [];
          let depth = 0;
          let current = '';
          for (let j = 0; j < params.length; j++) {
            const c = params[j];
            if (c === '<' || c === '(' || c === '[') depth++;
            if (c === '>' || c === ')' || c === ']') depth--;
            if (c === ',' && depth === 0) { paramParts.push(current.trim()); current = ''; }
            else current += c;
          }
          if (current.trim()) paramParts.push(current.trim());
          for (let p of paramParts) {
            let declared = parseDeclaration(p);
            for (let d of declared) paramDecls.push(d);
          }
        }
        // paramsOnlyVars: a knownVars-like map of JUST this function's params,
        // so genCaptures emits exactly the parameter captures (and nothing else)
        // for the entry step. 'this' is dropped (handled by __opt_trace_fn_this__).
        let paramsOnlyVars = new Map();
        for (let d of paramDecls) if (d.name !== 'this') paramsOnlyVars.set(d.name, d);

        // Output the function signature line
        output.push(line);
        // Inject a trace call at function entry (the opening brace line)
        let entryFnArg = `"${funcName}", `;
        if (funcName === 'main') {
          // main is already primed globally (the top-level __opt_ensure_frame__
          // ("main", 0) emitted above). Use the plain trace_fn (→ ensure_frame),
          // which treats main-on-top as a continuation → keeps exactly one main
          // frame.
          output.push(`__opt_trace_fn__(${entryFnArg}${lineNum});`);
        } else {
          // Non-main free function: declare an RAII frame guard FIRST, then the
          // ENTRY marker (which pushes the frame). The guard is constructed
          // before the frame is pushed, so it is destroyed AFTER the frame
          // exists — i.e. on every return path it pops exactly this frame.
          // This gives Python Tutor's call/return semantics: each call pushes a
          // frame and it vanishes the moment the call returns, so a child frame
          // disappears before the parent resumes. See __opt_frame_guard__ in
          // opt_trace.h. (main needs no guard — it is primed globally and is the
          // outermost frame.)
          output.push(`__opt_frame_guard__ __opt_frame_guard{};`);
          // Non-main free function: use the ENTRY marker, which ALWAYS pushes a
          // fresh frame. This is what makes recursion show a growing call stack
          // (each call re-executes this '{' line), while per-statement traces
          // still use __opt_trace_fn__ (→ ensure_frame, a continuation/resumption
          // handler) so for-loops don't spawn duplicate frames. See
          // __opt_trace_fn_enter__ in opt_trace.h.
          output.push(`__opt_trace_fn_enter__(${entryFnArg}${lineNum});`);
        }
        // Capture the function's PARAMETERS in this entry step. This is what
        // makes each call frame show its arguments (e.g. n = 4) even when the
        // body's only statement is `return <expr>;` — in that case the sole
        // per-statement trace is placed AFTER the return and never runs, so
        // without this the frame would record no variables at all. The
        // entry marker created the active tracer, so these captures attach to
        // the entry step; __opt_trace_end__ (below) finalizes it and stamps the
        // params onto the frame. Matches Python Tutor's per-frame argument row.
        if (paramsOnlyVars.size > 0) {
          output.push(genCaptures(paramsOnlyVars, heapPointers, deletedPointers, structDefs).join(' '));
        }
        output.push(`__opt_trace_end__();`);
        // Push new scope
        scopeStack.push({ depth: scopeStack[scopeStack.length-1].depth + 1, vars: new Set() });

        // Register the parameters in knownVars + the new scope (parse results
        // computed above before the entry trace was emitted).
        for (let d of paramDecls) {
          knownVars.set(d.name, d);
          scopeStack[scopeStack.length-1].vars.add(d.name);
        }
        // For main, add global variables to knownVars so they appear in the frame
        if (funcName === 'main') {
          for (let g of globalVars) {
            knownVars.set(g.name, g);
            scopeStack[scopeStack.length-1].vars.add(g.name);
          }
        }
        // One-line function body (e.g. `T f(const T &v) { return v; }`): the
        // scope pushed above and this `continue` mean the same-line closing `}`
        // is NEVER handled, so its params would stay in the GLOBAL knownVars and
        // leak into the NEXT function's per-statement captures ("use of
        // undeclared identifier" -> clang-repl rejects the whole program). This
        // leak was latent (masked by the const-qualifier capture bug, which
        // skipped exactly these params) but became a hard compile error once
        // const params are captured. Close the scope here, mirroring the
        // one-line member-function handler above.
        if (stripped.includes('}') && stripped.lastIndexOf('}') > stripped.indexOf('{')) {
          let closed = scopeStack.pop();
          for (let vv of closed.vars) {
            knownVars.delete(vv); heapPointers.delete(vv); deletedPointers.delete(vv);
          }
          inFunctionBody = false;
          funcNameStack.pop();
          currentFunc = funcNameStack[funcNameStack.length - 1];
        }
        continue;
      }
      // Push new scope (but not for struct/class bodies — they're handled separately)
      if (!stripped.match(/^(struct|class)\s+\w+\s*(?:final\s*)?(?::\s*[^{]*)?\{/)) {
        scopeStack.push({ depth: scopeStack[scopeStack.length-1].depth + 1, vars: new Set() });
        // If this block is a LAMBDA body, remember its capture list + parameters
        // so traces inside the body only capture variables the lambda can access.
        // (A trace injected inside `l = [](int v) {` must NOT reference outer
        //  vars that `l` doesn't capture — that is illegal C++.)
        const lambdaInfo = inFunctionBody ? detectLambdaBody(stripped) : null;
        if (lambdaInfo) {
          lambdaStack.push({
            captures: lambdaInfo.captures, // null = default capture ([&]/[=])
            params: lambdaInfo.params,
            scopeDepth: scopeStack.length - 1,
          });
          // Note: lambda parameters are NOT added to knownVars (matches baseline
          // behavior and avoids shadowing bugs where a param shadows an outer var
          // — deleting it on scope-pop would lose the outer variable). They are
          // only kept in the `allowed` set below so they could be captured if
          // present; outer locals the lambda does NOT capture are excluded.
        }
      }
    }

    // At file scope (not in function body), track struct/class bodies and global variable declarations
    if (!inFunctionBody) {
      // Detect struct/class body entry: "struct Name {" or "class Name {"
      let structMatch = stripped.match(/^(struct|class)\s+(\w+)\s*(?:final\s*)?(?::\s*[^{}]*)?\{/);
      if (structMatch) {
        currentStructName = structMatch[2];
        currentStructFields = [];
        currentAccessLevel = (structMatch[1] === 'class') ? 'private' : 'public';
        // Count net braces on THIS line instead of hard-coding depth 1. This
        // handles same-line bodies (`class Person {}` empty, or `class A { int
        // a; }` non-empty) which previously never closed: the `continue` below
        // skipped the rest of the line, so structBraceDepth stayed 1 forever and
        // every later line (including `int main`) was misparsed as being inside
        // the class — turning `main` into `Person::main` with a bogus `this`.
        let opens = 0, closes = 0;
        for (const c of stripped) { if (c === '{') opens++; else if (c === '}') closes++; }
        const netDepth = opens - closes;
        if (netDepth > 0) {
          // Body continues on following lines — normal multi-line tracking.
          inStructBody = true;
          structBraceDepth = netDepth;
          output.push(line);
          continue;
        }
        // Body closes on this line. Parse any fields between the class braces,
        // register the class, and stay at file scope.
        const bodyOpen = stripped.indexOf('{');
        if (bodyOpen >= 0) {
          let d = 0, bodyClose = -1;
          for (let k = bodyOpen; k < stripped.length; k++) {
            if (stripped[k] === '{') d++;
            else if (stripped[k] === '}') { d--; if (d === 0) { bodyClose = k; break; } }
          }
          const interior = (bodyClose > bodyOpen) ? stripped.slice(bodyOpen + 1, bodyClose) : '';
          // Split on ';' so a multi-field one-liner is parsed field-by-field.
          // parseDeclaration skips function defs / operators / access specs.
          for (const chunk of interior.split(';')) {
            for (const f of parseDeclaration(chunk)) {
              f.access = currentAccessLevel;
              if (currentAccessLevel === 'public') currentStructFields.push(f);
            }
          }
        }
        structDefs.set(currentStructName, currentStructFields);
        output.push(line);
        continue;
      }
      // inStructBody case is handled above (before function detection)
      // Skip global variable declarations if inside struct body (shouldn't reach here)
      let declared = parseDeclaration(stripped);
      if (declared.length > 0) {
        for (let d of declared) {
          globalVars.push(d);
        }
      }
      // Output the original line as-is (no trace call at file scope)
      output.push(line);
      continue;
    }

    // Check for closing brace — leaving a scope
    if (stripped.includes('}') && !closedOnOpenLine) {
      // Pop scope and remove its variables
      if (scopeStack.length > 1) {
        let popped = scopeStack.pop();
        for (let v of popped.vars) {
          knownVars.delete(v);
          heapPointers.delete(v);
          deletedPointers.delete(v);
        }
        // If the scope just popped was a lambda body, pop the matching lambda
        // context so subsequent traces are no longer lambda-restricted.
        if (lambdaStack.length > 0 && lambdaStack[lambdaStack.length-1].scopeDepth === scopeStack.length) {
          lambdaStack.pop();
        }
      }
      // Check if we're leaving a member function — return to struct/local-class body mode
      if (inMemberFunction && scopeStack.length <= memberFunctionScopeDepth) {
        inMemberFunction = false;
        funcNameStack.pop();
        currentFunc = funcNameStack[funcNameStack.length - 1];
        if (inLocalClassBody) {
          // The member function's '{' was counted by the local class body
          // handler. Now count the '}' to keep localClassBraceDepth balanced.
          for (let c of stripped) {
            if (c === '}') localClassBraceDepth--;
          }
          output.push(line);
          continue;
        }
        // Returning to global struct body
        inFunctionBody = false;
        inStructBody = true;
        // Count closing braces to update structBraceDepth.
        // The member function's '{' was counted by the inStructBody block
        // before we switched to inFunctionBody mode. Now we need to count
        // the '}' to keep the depth balanced.
        for (let c of stripped) {
          if (c === '}') structBraceDepth--;
        }
        if (structBraceDepth <= 0) {
          inStructBody = false;
          if (currentStructName && currentStructFields.length > 0) {
            structDefs.set(currentStructName, currentStructFields);
          }
        }
        output.push(line);
        continue;
      }
      // Check if we're leaving a function body
      if (inFunctionBody && scopeStack.length <= 1) {
        inFunctionBody = false;
        funcNameStack.pop();
        currentFunc = funcNameStack[funcNameStack.length - 1];
        // Note: __opt_pop_frame__() is NOT emitted here because in clang-repl,
        // code after 'return' inside a function is unreachable and causes
        // "UNSUPPORTED FEATURES" errors. Instead, frames are popped implicitly
        // by __opt_trace_impl__ which detects when the call stack depth changes.
        output.push(line);
        continue;
      }
    }

    // Only instrument inside function bodies
    if (!inFunctionBody) {
      output.push(line);
      continue;
    }

    // currentFunc is tracked via funcNameStack — no need to derive from line numbers

    // Check for for-loop header: extract variable declarations from inside for(...)
    // Handles both braced for-loops (for(...) {) and brace-less single-line
    // for-loops (for(...) <body>;) — the latter are wrapped in braces with a
    // trace call injected inside the loop body.
    let forMatch = stripped.match(/^\s*for\s*\(([^;]*);([^;]*);([^)]*)\)\s*\{\s*$/);
    if (!forMatch) {
      // Brace-less for-loop: for(...) <body>;
      // The body is everything after the closing ')' of the for-header.
      // If there are multiple statements on the same line separated by ';',
      // only the first is the loop body; the rest execute after the loop.
      let bracelessForMatch = stripped.match(/^\s*for\s*\(([^;]*);([^;]*);([^)]*)\)\s*(.+)$/);
      if (bracelessForMatch && !bracelessForMatch[4].trim().startsWith('{')) {
        // Transform: for(...) body; rest;
        // Into:      for(...) { __opt_trace_fn__(...); body; }
        //            rest;
        let initPart = bracelessForMatch[1].trim();
        let condPart = bracelessForMatch[2].trim();
        let incrPart = bracelessForMatch[3].trim();

        // Extract body and afterLoop from the ORIGINAL line (not stripped)
        // to preserve string/char literals. Find the ')' that closes the for-header
        // by tracking paren depth from 'for', then split the rest at first ';'.
        let bodyStartIdx = -1;
        let parenD = 0;
        let inStr = false, inChar = false;
        for (let j = line.indexOf('for'); j < line.length; j++) {
          const c = line[j];
          if (inStr) { if (c === '\\' && j+1 < line.length) j++; else if (c === '"') inStr = false; continue; }
          if (inChar) { if (c === '\\' && j+1 < line.length) j++; else if (c === "'") inChar = false; continue; }
          if (c === '"') { inStr = true; continue; }
          if (c === "'") { inChar = true; continue; }
          if (c === '(') parenD++;
          if (c === ')') { parenD--; if (parenD === 0) { bodyStartIdx = j + 1; break; } }
        }
        let restOriginal = bodyStartIdx >= 0 ? line.substring(bodyStartIdx).trim() : '';

        // Split restOriginal into loop-body (first statement) and post-loop statements
        let bodyPart = restOriginal;
        let afterLoop = '';
        let pd = 0, bd = 0, brd = 0, inS = false, inC = false;
        for (let j = 0; j < restOriginal.length; j++) {
          const c = restOriginal[j];
          if (inS) { if (c === '\\' && j+1 < restOriginal.length) j++; else if (c === '"') inS = false; continue; }
          if (inC) { if (c === '\\' && j+1 < restOriginal.length) j++; else if (c === "'") inC = false; continue; }
          if (c === '"') { inS = true; continue; }
          if (c === "'") { inC = true; continue; }
          if (c === '(') pd++; if (c === ')') pd--;
          if (c === '{') bd++; if (c === '}') bd--;
          if (c === '[') brd++; if (c === ']') brd--;
          if (c === ';' && pd === 0 && bd === 0 && brd === 0) {
            bodyPart = restOriginal.substring(0, j + 1);
            afterLoop = restOriginal.substring(j + 1);
            break;
          }
        }

        // Parse init vars
        let initVars = new Set();
        if (initPart) {
          let declared = parseDeclaration(initPart);
          for (let d of declared) { initVars.add(d.name); }
        }

        // Pre-loop trace (exclude loop vars — not initialized yet)
        let fnArg = `"${currentFunc}", `;
        let captures = genCaptures(varsForCaps(scopeStack, lambdaStack, knownVars), heapPointers, deletedPointers, structDefs, initVars);
        if (captures.length > 0) {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          if (captures.length > 0) { output.push(captures.join(' ')); }
          output.push(`__opt_trace_end__();`);
        } else {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          output.push(`__opt_trace_end__();`);
        }

        // Add init vars to knownVars
        if (initPart) {
          let declared = parseDeclaration(initPart);
          for (let d of declared) {
            knownVars.set(d.name, d);
            scopeStack[scopeStack.length-1].vars.add(d.name);
          }
        }

        // Output: for(...) { __trace; body; } afterLoop;
        let forHeader = `for (${initPart}; ${condPart}; ${incrPart})`;
        output.push(`${forHeader} {`);
        // Per-iteration trace inside loop body
        let captures2 = genCaptures(varsForCaps(scopeStack, lambdaStack, knownVars), heapPointers, deletedPointers, structDefs);
        if (captures2.length > 0) {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          if (captures2.length > 0) { output.push(captures2.join(' ')); }
          output.push(`__opt_trace_end__();`);
        } else {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          output.push(`__opt_trace_end__();`);
        }
        output.push(bodyPart);
        output.push(`}`);
        // Remove loop variables from knownVars — they're scoped to the for-loop
        if (initPart) {
          let declared = parseDeclaration(initPart);
          for (let d of declared) {
            knownVars.delete(d.name);
            scopeStack[scopeStack.length-1].vars.delete(d.name);
          }
        }
        if (afterLoop.trim()) {
          output.push(afterLoop.trim());
        }
        continue;
      }
    }
    if (forMatch) {
      // Parse the init part: e.g., "int i = 0" or "int i = 0, j = 5"
      let initPart = forMatch[1].trim();
      let initVars = new Set();
      if (initPart) {
        let declared = parseDeclaration(initPart);
        for (let d of declared) {
          initVars.add(d.name);
        }
      }
      // This for may be the single-statement BODY of a brace-less for/while/if
      // on the PREVIOUS line (pendingBracelessBody). A pre-header trace here
      // would land BETWEEN that header and its body, becoming the outer loop's
      // own single-statement body and pushing this for OUT of the outer loop's
      // scope — so the outer loop's variable (e.g. "i") would be "undeclared".
      // Consume the flag and skip the pre-header trace so this for simply
      // becomes the outer loop's body (where the outer var is in scope).
      const isBracelessBody = pendingBracelessBody;
      if (pendingBracelessBody) pendingBracelessBody = false;
      let fnArg = `"${currentFunc}", `;
      if (!isBracelessBody) {
        // Inject a trace call BEFORE the for header (captures pre-loop state)
        // Exclude loop variables (they're not initialized yet)
        let captures = genCaptures(varsForCaps(scopeStack, lambdaStack, knownVars), heapPointers, deletedPointers, structDefs, initVars);
        if (captures.length > 0) {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
            if (captures.length > 0) { output.push(captures.join(' ')); }
            output.push(`__opt_trace_end__();`);
        } else {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          output.push(`__opt_trace_end__();`);
        }
      }
      // Now add init vars to knownVars (they'll be visible after the for header executes)
      if (initPart) {
        let declared = parseDeclaration(initPart);
        for (let d of declared) {
          knownVars.set(d.name, d);
          scopeStack[scopeStack.length-1].vars.add(d.name);
        }
      }
      // Output the original for line
      output.push(line);
      // After the for header executes, the loop variable is initialized.
      // Inject another trace showing the for-loop state (i now has a value)
      // ONLY if the for-loop has an opening brace — otherwise the trace
      // would become the loop body, breaking single-statement for-loops.
      if (stripped.includes('{')) {
        let captures2 = genCaptures(varsForCaps(scopeStack, lambdaStack, knownVars), heapPointers, deletedPointers, structDefs);
        if (captures2.length > 0) {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          if (captures2.length > 0) { output.push(captures2.join(' ')); }
          output.push(`__opt_trace_end__();`);
        }
      }
      continue;
    }

    // Try to parse variable declarations from this line
    let declared = parseDeclaration(line);
    // Don't add to knownVars yet — we want to capture state BEFORE this line

    // Check if this line ends a statement (has a semicolon at the top level)
    let stmtComplete = false;
    let parenDepth = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let inStr = false;
    for (let j = 0; j < stripped.length; j++) {
      const c = stripped[j];
      if (inStr) {
        if (c === '\\' && j+1 < stripped.length) { j++; }
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '(') parenDepth++;
      if (c === ')') parenDepth--;
      if (c === '{') braceDepth++;
      if (c === '}') braceDepth--;
      if (c === '[') bracketDepth++;
      if (c === ']') bracketDepth--;
      if (c === ';' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        stmtComplete = true;
      }
    }
    // Net opening braces left after this line. == 1 (with a pending decl) means
    // the line opens a multi-line initializer block (lambda body / brace-init).
    const netBraceOpen = braceDepth;

    // If the previous line started a multi-line statement (no top-level ';' was
    // found), this line is a continuation. We must NOT inject a trace call
    // between the continuation and the start of the expression — that would
    // break the expression (e.g. `std::cout << 1 \n __trace; \n << 2;` is a
    // syntax error).  Instead, we only check whether the statement is now
    // complete.  If it is, inject the trace AFTER outputting the line (as a
    // post-statement trace) so the expression stays intact.
    if (inMultiLineStmt) {
      // This line is a continuation of a multi-line statement.
      // If the statement is now complete (has a top-level ';'), we can inject
      // a trace AFTER the line.  Otherwise, keep accumulating.
      // Output the continuation line first — do NOT inject trace before it.
      let declared2 = parseDeclaration(line);
      for (let d of declared2) {
        knownVars.set(d.name, d);
        scopeStack[scopeStack.length-1].vars.add(d.name);
      }
      output.push(line);
      if (stmtComplete) {
        // The multi-line statement is now complete.  Inject a trace call
        // AFTER the line to capture state.  This is a post-statement trace
        // (different from the normal pre-statement convention), but it's the
        // only way to avoid breaking the expression.
        let fnArg = `"${currentFunc}", `;
        let captures = genCaptures(varsForCaps(scopeStack, lambdaStack, knownVars), heapPointers, deletedPointers, structDefs);
        output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
        if (captures.length > 0) { output.push(captures.join(' ')); }
        output.push(`__opt_trace_end__();`);
        inMultiLineStmt = false;
      }
      continue;
    }

    // Detect start of a multi-line statement: the line has no top-level ';'
    // but does have expression content (not just a brace, preprocessor, etc.).
    // We set inMultiLineStmt so the next line is treated as a continuation.
    // Skip control-flow keywords and lines that are obviously not expressions.
    //
    // !stripped.startsWith('}') is the critical guard: a line that BEGINS by
    // closing a brace can never be the START of an expression — it is the tail
    // of a loop/if (e.g. the `} while (cond);` that closes a do-while, or a
    // lone `}` / `} else ...`). But its leading `}` makes the statement-complete
    // scan (which tracks braceDepth) read the `;` at depth -1, so stmtComplete
    // is computed false even though the `;` is a genuine top-level terminator.
    // Without this guard that false feeds the multi-line detector below and the
    // NEXT line (typically `return …;`) gets misflagged as a "continuation", so
    // it receives a POST-statement trace emitted AFTER the return — dead code.
    // That is exactly why a do-while's following `return` never appeared in the
    // visualization (the trace froze one line early, looking "stuck in the
    // middle"). A genuine multi-line expression's first line never starts with
    // `}` (an expression can't open with a closing brace), so this never blocks
    // real continuations.
    if (!stmtComplete && stripped && !stripped.match(/^\s*(for|while|if|else|switch|do|try|catch)\b/)
        && !stripped.endsWith('{') && !stripped.match(/^[};\s]*$/)
        && !stripped.startsWith('#') && !stripped.startsWith('}')) {
      inMultiLineStmt = true;
    }

    // Inject trace BEFORE the statement (Python Tutor convention):
    // trace entry's line = the line about to execute
    // variables = state BEFORE this line executes
    // But skip if this line is the body of a brace-less for/while/if
    if (pendingBracelessBody) {
      pendingBracelessBody = false;
      // Don't inject trace — this line is the body of a brace-less control flow
      // Just output the line and add any declared variables
      let declared = parseDeclaration(line);
      for (let d of declared) {
        knownVars.set(d.name, d);
        scopeStack[scopeStack.length-1].vars.add(d.name);
      }
      output.push(line);
      continue;
    }

    // Detect brace-less control flow (for/while/if without {) — next line is the body
    // Must come AFTER the pendingBracelessBody check so the flag is set for the NEXT line
    if (stripped.match(/^\s*(for|while|if)\s*\(/) && !stripped.includes('{') && stripped.endsWith(')')) {
      pendingBracelessBody = true;
    }

    if (stmtComplete && !stripped.match(/^\s*(for|while|if|else|switch|do)\b/)) {
      let fnArg = `"${currentFunc}", `;
      if (inMemberFunction && !memberFunctionIsStatic) {
        // Non-static member function: capture 'this' explicitly, plus all
        // known variables via lambda. The lambda captures 'this' so we can
        // access member variables through the this pointer.
        let captures = genCaptures(varsForCaps(scopeStack, lambdaStack, knownVars), heapPointers, deletedPointers, structDefs);
        if (captures.length > 0) {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          if (captures.length > 0) { output.push(captures.join(' ')); }
          output.push(`__opt_trace_end__();`);
        } else {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          output.push(`__opt_trace_end__();`);
        }
      } else {
        let captures = genCaptures(varsForCaps(scopeStack, lambdaStack, knownVars), heapPointers, deletedPointers, structDefs);
        if (captures.length > 0) {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          if (captures.length > 0) { output.push(captures.join(' ')); }
          output.push(`__opt_trace_end__();`);
        } else {
          output.push(`__opt_trace_fn__(${fnArg}${lineNum});`);
          output.push(`__opt_trace_end__();`);
        }
      }
    }

    // Now add declared variables to knownVars.
    // EXCEPTION — block-opening initializers: a declaration whose initializer
    // opens a multi-line block (e.g. a lambda `auto f = [...] { ... }` or a
    // multi-line brace-init `auto x = { ... }`) must be DEFERRED until that
    // block closes. While the initializer is still open the variable's `auto`
    // type is not yet deduced, so capturing `(void*)&f` inside its own
    // initializer is illegal C++ ("use of 'f' before deduction of 'auto'").
    // We record the decl on pendingBlocks (keyed by the scope depth it opened)
    // and add it to knownVars when the block's closing brace pops (see below).
    for (let d of declared) {
      if (d.init && netBraceOpen === 1) {
        // Initializer opens a multi-line block — defer until it closes.
        // ownerScope is the scope that OWNS this variable (one up from the
        // block the initializer just opened). We flush it there once that
        // block's closing brace pops.
        pendingBlocks.push({
          ownerScope: scopeStack[scopeStack.length - 2],
          decls: [d],
        });
        continue;
      }
      knownVars.set(d.name, d);
      scopeStack[scopeStack.length-1].vars.add(d.name);
      // Static local variables: track for globals section, but don't add to
      // globalVars (which are added to main's knownVars). They are only visible
      // in their declaring function.
      if (d.isStatic) {
        staticVars.add(d.name);
      }
    }

    // Detect heap allocations: new T(value) or new T[size]
    if (stmtComplete) {
      // Match: varName = new Type(size)  → single heap value
      // Match: varName = new Type[size]  → heap array
      let newSingleMatch = stripped.match(/(\w+)\s*=\s*new\s+\w+/);
      let newArrMatch = stripped.match(/(\w+)\s*=\s*new\s+\w+\s*\[(\d+)\]/);
      if (newArrMatch) {
        heapPointers.set(newArrMatch[1], parseInt(newArrMatch[2]));
      } else if (newSingleMatch) {
        heapPointers.set(newSingleMatch[1], 0);
      }
    }
    // Detect heap allocations via malloc/calloc (mirror `new`). The heap
    // capture overloads (__opt_cap_heap__ / __opt_cap_heap_arr__) only support
    // int, so gate to an `(int*)` cast; a `(T*)malloc` of another type stays a
    // plain pointer (no crash, no heap block) — extend the overloads to widen.
    if (stmtComplete) {
      let mallocMatch = stripped.match(/(\w+)\s*=\s*\(\s*(unsigned\s+)?(int|long|short|char)\s*\*\s*\)\s*(?:malloc|calloc)\s*\(/);
      if (mallocMatch) {
        const allocVar = mallocMatch[1];
        const allocType = ((mallocMatch[2] || '') + ' ' + mallocMatch[3]).trim();
        if (allocType === 'int') {
          // array? calloc(N, sizeof) or malloc(sizeof(int) * N)
          const callocN = stripped.match(/\bcalloc\s*\(\s*(\d+)\s*,/);
          const szMul = stripped.match(/sizeof\s*\(\s*(?:unsigned\s+)?int\s*\)\s*\*\s*(\d+)/);
          if (callocN) heapPointers.set(allocVar, parseInt(callocN[1]));
          else if (szMul) heapPointers.set(allocVar, parseInt(szMul[1]));
          else heapPointers.set(allocVar, 0);
        }
      }
    }

    // Detect heap deallocations: delete ptr; or delete[] ptr;
    if (stmtComplete) {
      let delMatch = stripped.match(/delete\s*\[\s*\]\s*(\w+)/);
      let delSingleMatch = stripped.match(/delete\s+(\w+)/);
      let freeMatch = stripped.match(/\bfree\s*\(\s*(\w+)\s*\)/);
      if (delMatch) {
        deletedPointers.add(delMatch[1]);
      } else if (delSingleMatch) {
        deletedPointers.add(delSingleMatch[1]);
      } else if (freeMatch) {
        deletedPointers.add(freeMatch[1]);
      }
    }

    // Output the original line
    output.push(line);

  }

  // Return both the instrumented code and the list of global variable names
  return { code: output.join('\n'), globalVars: globalVars.map(g => g.name), staticVars: Array.from(staticVars) };
}

// Backward-compatible string return for any code that expects a string
// (instrumentCode now returns an object; cppworker.js handles both)

// ── cin-prompt protocol: post-read marker injection ──
// Appends a post-read check right after each plain std::cin READ STATEMENT so
// the runtime can tell when the pre-seeded input runs out. A "cin read" is a
// statement that pulls from std::cin in either of the two forms students use:
//   * `cin >> …`   (e.g. `std::cin >> x;`, chained `cin >> a >> b;`)
//   * `getline((std::)cin, …)`  (a line read; its first arg must be cin)
// For each such statement the runtime can tell when the pre-seeded input runs
// out:
//   * `__opt_cin_read_done__();` — the statement is NOT inside a for/while/do
//     loop body (i.e. the innermost open block is a function/if/else/switch
//     body). A failed read here means the pre-seeded input is exhausted: the
//     runtime freezes the trace and longjmps back to the worker, which flags
//     the prompt; __opt_finalize__ appends the {"event":"raw_input"} marker
//     the frontend turns into "Enter user input:", then re-executes the whole
//     program with the typed value appended to the input list (matching
//     Python Tutor's input() behavior).
//   * `__opt_cin_read_done_quiet__();` — the statement IS inside a for/while/
//     do loop body. A failed read here ends naturally, exactly like a real
//     C++ stream at EOF (the loop body has already run once on the input).
//     Loop-CONDITION reads (`while (cin >> x)`) are excluded outright — a
//     `while (cin >> x) sum += x;` "sum all inputs" idiom must be able to
//     finish on its own, and its terminating "value" is EOF, which the user
//     cannot type into the input box (a prompt there would be un-breakable).
// Chained reads (`cin >> a >> b;`) need no special handling: if any read in
// the statement fails, failbit stays set (until cin.clear()), so the single
// post-statement check sees it.
// This runs on the FINAL instrumented lines (after line-number remapping), so
// injected marker lines shift nothing and are safe for both the v2 and legacy
// instrumenter outputs.
const __CIN_MARK__ = '__opt_cin_read_done__();';
const __CIN_MARK_QUIET__ = '__opt_cin_read_done_quiet__();';

function __opt_cin_mask__(s) {
  // Blank out string/char literal CONTENTS (keep quote chars) so brace and
  // operator counting is not fooled by literals like "a{b" or '>>'.
  let out = '';
  let inStr = false, inChar = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\' && i + 1 < s.length) { out += '  '; i++; }
      else if (c === '"') { out += '"'; inStr = false; }
      else out += ' ';
      continue;
    }
    if (inChar) {
      if (c === '\\' && i + 1 < s.length) { out += '  '; i++; }
      else if (c === "'") { out += "'"; inChar = false; }
      else out += ' ';
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "'") { inChar = true; out += c; continue; }
    out += c;
  }
  return out;
}

function __opt_is_cin_read_stmt__(maskedLine) {
  if (!maskedLine || maskedLine.endsWith('{') || maskedLine === '}') return false;
  // Loop/control headers never get a marker: their conditions keep natural
  // EOF semantics, and their bodies are handled by the block-kind check. (This
  // also covers `while (getline(std::cin, s))` / `if (getline(std::cin, s))` —
  // a read used as a loop/condition must end naturally on EOF, exactly like
  // `while (cin >> x)`.)
  if (/^\s*(for|while|do|if|else|switch|return|break|continue)\b/.test(maskedLine)) return false;
  // A plain read from std::cin, in either of the two forms students use:
  //   * `cin >> …`  (e.g. `std::cin >> x;`, chained `cin >> a >> b;`)
  //   * `getline((std::)cin, …)`  (line read; getline returns void, so this is
  //     always a statement). Its FIRST arg must be cin — a getline from some
  //     other stream won't set std::cin's failbit, so it must not be marked.
  // (Both are plain reads; a failed one at this point means the pre-seeded
  // input is exhausted → prompt. The runtime check __opt_cin_read_done__() is
  // generic — std::cin.fail() — so it fires identically for >> and getline.)
  const isCinOp = /(^|[^A-Za-z0-9_])cin\s*>>/.test(maskedLine);
  const isGetline = /(^|[^A-Za-z0-9_])getline\s*\(\s*(std::)?cin\s*,/.test(maskedLine);
  if (!isCinOp && !isGetline) return false;
  // Require a top-level ';' (statement boundary).
  let depth = 0;
  for (let i = 0; i < maskedLine.length; i++) {
    const c = maskedLine[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ';' && depth === 0) return true;
  }
  return false;
}

// Kind of the block opened by a '{' at position i on this line: 'loop' if a
// for/while header immediately precedes it, 'plain' otherwise. for/while must
// have their condition ')' sitting right before the brace, so `do` (whose body
// brace is NOT preceded by a condition) is handled by the pendingDo flag in
// postprocessCinReads — a bare `do` can sit on its OWN line with the `{` on the
// next line (Allman style, or the v2 tree-sitter reformat), where a same-line
// check would see an empty `before` and miss it.
function __opt_cin_block_kind__(masked, i) {
  const before = masked.substring(0, i);
  if (/\b(for|while)\s*\([^()]*\)\s*$/.test(before)) {
    return 'loop';
  }
  return 'plain';
}

// True if the '{' at index i in `masked` opens the body of a `do` whose `do`
// keyword is on the SAME line (i.e. `do {`). `do` is only ever followed by its
// body brace, so the last keyword before the brace must be `do`.
function __opt_is_do_body_brace__(masked, i) {
  const before = masked.substring(0, i).replace(/\s+$/, '');
  return /\bdo$/.test(before);
}

function postprocessCinReads(instrumentedCode) {
  const lines = instrumentedCode.split('\n');
  const out = [];
  const blockKinds = []; // kind of each currently open block (innermost last)
  // A `do` keyword may sit on its OWN line with the `{` on the next line
  // (Allman style, or the v2 tree-sitter reformat that splits `do {` across
  // lines). Remember that bare trailing `do` so the next '{' is classified as
  // a loop body. A `do` is never an expression, so it must be followed by its
  // `{` before any other token; a for/while's own `{` overrides it.
  let pendingDo = false;
  for (const rawLine of lines) {
    const noComment = rawLine.replace(/\/\/.*$/, '');
    const masked = __opt_cin_mask__(noComment);
    const isCin = __opt_is_cin_read_stmt__(masked.trim());
    const inLoop = blockKinds.length > 0 && blockKinds[blockKinds.length - 1] === 'loop';
    // Update the block-kind stack with this line's braces (char scan, so
    // multiple blocks on one line like `} else if (...) {` are handled).
    for (let i = 0; i < masked.length; i++) {
      const c = masked[i];
      if (c === '{') {
        const before = masked.substring(0, i);
        const isForOrWhile = /\b(for|while)\s*\([^()]*\)\s*$/.test(before);
        const isDo = isForOrWhile ? false :
                     (__opt_is_do_body_brace__(masked, i) || pendingDo);
        // A for/while's own `{` (or any `{` that isn't a do-body) ends a
        // pending `do` — only the `{` that actually follows the `do` does.
        pendingDo = false;
        // for/while → 'loop' (cin reads stay QUIET / EOF-terminating), but a
        // do-while body → 'dowhile'. Why the distinction (and why this matters):
        //   * for/while body may NEVER run, and the canonical idiom
        //     `while (cin >> x) …` / `for(;;) cin >> x;` relies on the read
        //     failing cleanly at EOF — a prompt there would loop forever. So
        //     their reads get the no-op `_quiet` marker (EOF terminates).
        //   * A do-while body ALWAYS runs at least once, so its first
        //     `cin >> x` is a PRIMARY read the user must be able to answer —
        //     the command-menu idiom
        //         do { cin >> cmd; … } while (cmd != 'q');
        //     should behave exactly like Python Tutor's `input()`: prompt for
        //     the command when pre-seeded input runs out. Giving it 'dowhile'
        //     (not 'loop') makes `inLoop` below false, so postprocessCinReads
        //     emits the prompt (non-quiet) marker. Verified (g++, real header):
        //     empty input → prompt; 'a' → loop + prompt; 'aq' → break + exit.
        //     No hang. ('dowhile' never matches the `=== 'loop'` check below,
        //     and no other code reads blockKinds, so nothing else changes.)
        blockKinds.push(isDo ? 'dowhile' : __opt_cin_block_kind__(masked, i));
      }
      else if (c === '}' && blockKinds.length > 0) blockKinds.pop();
    }
    // A bare `do` at the very end of this line (no `{` yet) primes the next
    // '{' as a do-body. If a `{` is already on this line, the do-body is
    // handled by __opt_is_do_body_brace__ above and we don't need pendingDo.
    if (!masked.includes('{') && /\bdo\s*$/.test(masked.trim())) {
      pendingDo = true;
    }
    out.push(rawLine);
    if (isCin) out.push(inLoop ? __CIN_MARK_QUIET__ : __CIN_MARK__);
  }
  return out.join('\n');
}

self.postprocessCinReads = postprocessCinReads;

// Export for use in worker
self.instrumentCode = instrumentCode;
