// opt_trace.h — C++ trace runtime for OPT_CPP visualization
// Prepended to user code by cppworker.js.
// Produces JSON trace in Python Tutor C++ format.
//
// Type support:
#ifndef OPT_TRACE_H
#define OPT_TRACE_H
//   C_DATA:                   bool, char, std::string, arithmetic, pointer
//   C_ARRAY:                  T arr[N] (1-D arrays)
//   C_MULTIDIMENSIONAL_ARRAY: T arr[M][N] (2-D+ arrays)
//   C_STRUCT:                 user-defined structs/classes (via cap_struct)
//   Heap:                     dynamically allocated objects (new/malloc)
//   Call stack:               multiple frames for user-defined functions

#include <cstdio>
#include <cstdlib>
#include <cstdarg>
#include <cstring>
#include <csetjmp>
#include <string>
#include <sstream>
#include <typeinfo>
#include <type_traits>
#include <cxxabi.h>
#include <iostream>
#include <vector>
#include <list>
#include <deque>
#include <functional>

// ── C-stdio → std::cout bridge (per-step stdout correctness) ──
// The per-step SENTINEL (opt_trace.h) is emitted via std::cout, and xeus-cpp
// delivers std::cout to the main thread PER-STEP (so it interleaves correctly
// with the sentinels). C-stdio writers (printf/puts) instead reach the main
// thread as ONE batched stream AFTER all the sentinels, so their text lands on
// the LAST step, not the step that printed it. This is NOT a flush/buffering
// issue — fflush(stdout) and setvbuf(stdout,_IONBF) both still batch — it's
// the cross-channel delivery order. So we override printf/puts in this TU to
// emit via std::cout (same channel as the sentinel) → correct per-step order.
// We override by DEFINITION (not #define): a same-TU definition shadows the
// libc weak symbol, so the user's printf/puts bind to ours. The user's own
// `#include <cstdio>` redeclares the same signature — harmless. Verified
// in-browser: printf now shows A/AB/ABC across steps instead of ABC once.
#include <cstdarg>
static int __opt_vprintf(const char* __opt_fmt, va_list __opt_ap) {
  char __opt_b[8192];
  int __opt_n = vsnprintf(__opt_b, sizeof __opt_b, __opt_fmt, __opt_ap);
  if(__opt_n > 0) std::cout.write(__opt_b, __opt_n < (int)sizeof __opt_b ? __opt_n : (int)sizeof __opt_b);
  return __opt_n;
}
static int __opt_puts(const char* __opt_s) {
  if(__opt_s) std::cout << __opt_s;
  std::cout << '\n';
  return 0;
}
extern "C" int printf(const char* fmt, ...) {
  va_list ap; va_start(ap, fmt);
  int r = __opt_vprintf(fmt, ap);
  va_end(ap);
  return r;
}
extern "C" int puts(const char* s) { return __opt_puts(s); }

// ── cin-prompt protocol (Python Tutor's raw_input, adapted for C++) ──
// When the user's code does a plain `cin >>` read (a statement, NOT a loop
// condition) and the pre-seeded input runs out, we stop the run at that
// statement and ask the frontend for more input — like Python Tutor's
// input(). The instrumenter emits __opt_cin_read_done__() right after each
// plain cin-read statement; that call checks cin.fail() FOR THAT READ:
//   * if the read succeeded  → do nothing, keep running
//   * if it failed (input exhausted) and cin is active → set cin_prompt and
//     longjmp out of user code (a plain return can't unwind nested calls, and
//     an exception would be swallowed by a user's own `catch(...)`, which
//     would then keep running on the dead stream with stale values).
// Loop-condition reads (`while (cin >> x)`) are NOT marked by the
// instrumenter, so they end naturally on EOF — matching real C++ — instead of
// prompting. On finalize, a trailing {"event":"raw_input","prompt":...} entry
// is appended; the generic frontend (ExecutionVisualizer) pops it, shows the
// "Enter user input:" box, and re-executes the program with the typed value
// appended to the input list (see executeCodeWithRawInput).

// ── Persistent trace state ──
// NOTE: Meyers singleton (static local) doesn't work in clang-repl —
// each top-level statement may get a different static instance.
// Use a global variable instead, which is shared across all statements.
struct __opt_state__ {
  std::string trace_output;
  int step = 0;
  // cin-prompt protocol (see above)
  bool cin_active = false;      // set by the worker's cin wrapper around main()
  bool cin_prompt = false;      // set by __opt_cin_read_done__ when a cin read
                                // exhausted the input (trace frozen; finalize
                                // appends the raw_input marker)
  jmp_buf cin_jmpbuf;           // longjmp target (the worker's cin wrapper)
  // assert() visualization: a FAILED assert() (rewritten by the worker to
  // __opt_assert__((expr), L)) does NOT abort() the WASM kernel; it records
  // the failure and longjmps back to the worker's setjmp wrapper around
  // main(), so __opt_finalize__ runs normally, the trace up to the assert is
  // preserved, and finalize appends one final error step at the assert line.
  bool assert_fail = false;     // set by __opt_assert__ when the assert fails
  int assert_line = 0;          // 1-based source line of the failed assert()
  std::string last_step_json;   // last finalized step (set by
                                 // __opt_trace_append__) - the call stack
                                 // active when the assert fired
  // Call stack: each entry is {func_name, frame_id, line, locals_json, varnames}
  struct frame_info {
    std::string func_name;
    std::string frame_id;
    int line;
    std::string locals;   // JSON object string
    std::vector<std::string> names;
  };
  std::vector<frame_info> call_stack;

  void reset() {
    trace_output.clear(); step = 0;
    call_stack.clear();
    globals_json = "{}";
    globals_names.clear();
    cin_active = false;
    cin_prompt = false;
    assert_fail = false;
    assert_line = 0;
    last_step_json.clear();
  }
  // Globals storage
  std::string globals_json = "{}";
  std::vector<std::string> globals_names;
};

// Global state instance — shared across all clang-repl top-level statements
__opt_state__ __opt_global_state__;

__opt_state__& __opt_get_state__() {
  return __opt_global_state__;
}

// ── Single choke point for appending a trace entry ──
// Every trace call funnels through here. It appends the entry, EXCEPT once
// the cin-prompt has fired (cin_prompt set) — then the trace is frozen at the
// cin statement and nothing more is recorded. (The decision to prompt lives in
// __opt_cin_read_done__, emitted right after each plain cin-read statement by
// the instrumenter; see the header comment for why it's per-read, not a global
// cin.fail() check.)
void __opt_trace_append__(const std::string& entry) {
  auto& st = __opt_get_state__();
  // Remember the most recent finalized step (its stack_to_render holds the live
  // call stack) so a failed assert can re-show the frames active when it fired.
  st.last_step_json = entry;
  if (st.cin_prompt) return; // input exhausted — trace ends at the cin statement
  st.trace_output += (st.step > 0 ? ",\n" : "") + entry;
  st.step++;
}
// ── Address formatting ──
std::string __opt_addr__(const void* p) {
  char buf[32]; snprintf(buf, sizeof(buf), "0x%lx", (unsigned long)p); return buf;
}

// ── Demangling ──
std::string __opt_demangle__(const char* n) {
  int st=0; char* d=abi::__cxa_demangle(n,nullptr,nullptr,&st);
  std::string r=(st==0&&d)?d:n; free(d); return r;
}

// ── JSON escape ──
std::string __opt_esc__(const std::string& s) {
  std::string o; o.reserve(s.size()+8);
  for(char c: s) { switch(c){
    case '"': o+="\\\""; break; case '\\': o+="\\\\"; break;
    case '\n': o+="\\n"; break; case '\r': o+="\\r"; break;
    case '\t': o+="\\t"; break;
    default: if((unsigned char)c<0x20){char b[8];snprintf(b,8,"\\u%04x",(unsigned char)c);o+=b;}else o+=c;
  }} return o;
}

// ── Frame ID generation ──
static int __opt_frame_counter__ = 0;
std::string __opt_new_frame_id__() {
  char buf[32];
  snprintf(buf, sizeof(buf), "0x%08X", ++__opt_frame_counter__);
  return buf;
}

// Forward declarations
template<typename T> std::string __opt_encode_data__(const T& v);
template<typename T> std::string __opt_encode_value__(const T& v);

// ── Helper: encode a single element as C_DATA ──
template<typename T>
std::string __opt_encode_data__(const T& v) {
  if constexpr (std::is_same_v<T, bool>) {
    return "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"bool\","+(v?"true":"false")+",{\"bytes\":1}]";
  } else if constexpr (std::is_same_v<T, char>) {
    std::string charStr;
    if(v>=32&&v<127) { charStr=std::string("'")+v+"'"; }
    else if(v=='\n') { charStr="'\\n'"; }
    else if(v=='\t') { charStr="'\\t'"; }
    else if(v==0) { charStr="'\\0'"; }
    else { char b[8]; snprintf(b,8,"'\\x%02x'",(unsigned char)v); charStr=b; }
    return "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"char\",\""+__opt_esc__(charStr)+"\",{\"bytes\":1}]";
  } else if constexpr (std::is_same_v<T, std::string>) {
    return "[\"C_DATA\",\""+__opt_addr__(v.c_str())+"\",\"string\",\""+__opt_esc__(v)+"\",{\"bytes\":"+std::to_string(v.size()+1)+"}]";
  } else if constexpr (std::is_arithmetic_v<T>) {
    std::ostringstream os; os<<v;
    std::string typeName = __opt_demangle__(typeid(v).name());
    return "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\""+__opt_esc__(typeName)+"\","+os.str()+",{\"bytes\":"+std::to_string(sizeof(T))+"}]";
  } else if constexpr (std::is_pointer_v<T>) {
    using PointedType = std::remove_pointer_t<T>;
    std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
    return "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":"+std::to_string(sizeof(T))+"}]";
  } else if constexpr (std::is_class_v<T>) {
    // For class/struct types, emit C_STRUCT with the proper type name
    // instead of <unknown>. C++ has no reflection, so fields cannot be
    // enumerated automatically; the type name is shown for identification.
    std::string addr = __opt_addr__(&v);
    return "[\"C_STRUCT\",\""+addr+"\",\"" + __opt_esc__(__opt_demangle__(typeid(v).name()))+"\",[]]";
  } else {
    std::string addr = __opt_addr__(&v);
    return "[\"C_DATA\",\""+addr+"\",\"object\",\"<unknown>\",{\"bytes\":"+std::to_string(sizeof(T))+"}]";
  }
}

// ── Helper: encode value for struct fields (recursive) ──
// Same as __opt_encode_data__ but also handles structs and arrays
template<typename T>
std::string __opt_encode_value__(const T& v) {
  if constexpr (std::is_array_v<T>) {
    using InnerType = std::remove_extent_t<T>;
    if constexpr (std::is_array_v<InnerType>) {
      constexpr std::size_t M = std::extent_v<T>;
      constexpr std::size_t N = std::extent_v<InnerType>;
      const auto* ptr = &v[0][0];
      std::string s = "[\"C_MULTIDIMENSIONAL_ARRAY\",\""+__opt_addr__(ptr)+"\",["+std::to_string(M)+","+std::to_string(N)+"]";
      for(std::size_t i=0; i<M; i++) {
        for(std::size_t j=0; j<N; j++) {
          s += "," + __opt_encode_data__(ptr[i*N+j]);
        }
      }
      s += "]";
      return s;
    } else {
      constexpr std::size_t N = std::extent_v<T>;
      const auto* ptr = &v[0];
      std::string s = "[\"C_ARRAY\",\""+__opt_addr__(ptr)+"\"";
      for(std::size_t i=0; i<N; i++) {
        s += "," + __opt_encode_data__(ptr[i]);
      }
      s += "]";
      return s;
    }
  } else if constexpr (std::is_class_v<T>) {
    // C_STRUCT: encode as struct with type name
    // We can't iterate struct members in C++ without reflection,
    // so we rely on the struct having an __opt_cap__ method.
    // If it doesn't, we fall back to <unknown>.
    return "[\"C_STRUCT\",\""+__opt_addr__(&v)+"\",\""+
      __opt_esc__(__opt_demangle__(typeid(v).name()))+"\",[]]";
  } else {
    return __opt_encode_data__(v);
  }
}

// ── Tracer object — accumulates captured variables ──
struct __opt_tracer__ {
  std::string locals;
  std::vector<std::string> names;
  int ln;
  std::string func_name;
  std::string frame_id;
  std::string heapAccumulator; // accumulates multiple heap entries for one step

  __opt_tracer__(int line, const char* fn = "main", const char* fid = nullptr)
    : ln(line), func_name(fn) {
    locals = "{";
    if(fid) frame_id = fid;
    else frame_id = "0xFFF000BE0"; // default main frame
  }

  // ── cap() for all types — uses if constexpr for type dispatch ──
  template<typename T>
  void cap(const std::string& n, const T& v) {
    if constexpr (std::is_array_v<T>) {
      // Array: T is ElemType[N] (or ElemType[M][N] for 2D)
      using InnerType = std::remove_extent_t<T>;
      if constexpr (std::is_array_v<InnerType>) {
        // 2-D array: T is ElemType[M][N]
        constexpr std::size_t M = std::extent_v<T>;
        constexpr std::size_t N = std::extent_v<InnerType>;
        const auto* ptr = &v[0][0];
        std::string s = "[\"C_MULTIDIMENSIONAL_ARRAY\",\""+__opt_addr__(ptr)+"\",["+std::to_string(M)+","+std::to_string(N)+"]";
        for(std::size_t i=0; i<M; i++) {
          for(std::size_t j=0; j<N; j++) {
            s += "," + __opt_encode_data__(ptr[i*N+j]);
          }
        }
        s += "]";
        add(n, s);
      } else {
        // 1-D array: T is ElemType[N]
        constexpr std::size_t N = std::extent_v<T>;
        const auto* ptr = &v[0];
        std::string s = "[\"C_ARRAY\",\""+__opt_addr__(ptr)+"\"";
        for(std::size_t i=0; i<N; i++) {
          s += "," + __opt_encode_data__(ptr[i]);
        }
        s += "]";
        add(n, s);
      }
    } else if constexpr (std::is_class_v<T>) {
      // For class/struct types, use __opt_encode_value__ which emits
      // C_STRUCT with the proper type name (instead of the
      // __opt_encode_data__ fallthrough that produces <unknown>).
      add(n, __opt_encode_value__(v));
    } else {
      // For all other types (including pointers),
      // encode as C_DATA using __opt_encode_data__
      add(n, __opt_encode_data__(v));
    }
  }

  void cap_deleted_ptr(const std::string& n, int* v) {
    // Show pointer on stack as NULL (freed) — no heap entry
    // Setting address to 0x0 prevents isHeapRef from matching
    add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\"0x0\",{\"bytes\":"+std::to_string(sizeof(int*))+"}]");
  }

  // cap_this: capture the 'this' pointer in a member function
  // 'this' is a prvalue, so we can't take its address with &this
  // The caller passes the this pointer as a void*
  void cap_this(const std::string& typeName, void* thisPtr) {
    std::string addr = __opt_addr__(thisPtr);
    add("this", "[\"C_DATA\",\""+addr+"\",\"pointer\",\""+addr+"\",{\"bytes\":"+std::to_string(sizeof(void*))+"}]");
  }

  // cap_struct: capture a struct by building C_STRUCT JSON from pre-encoded fields
  // Called as: cap_struct("varName", "TypeName", var, "addr", encodedFields)
  // where encodedFields is a pre-built string like: ["x",3],["y",4]
  template<typename T>
  void cap_struct(const std::string& n, const std::string& typeName, const T& v, const std::string& fieldsStr) {
    std::string addr = __opt_addr__(&v);
    std::string s = "[\"C_STRUCT\",\""+addr+"\",\""+__opt_esc__(typeName)+"\"";
    if(!fieldsStr.empty()) s += "," + fieldsStr;
    s += "]";
    add(n, s);
  }

  // Helper to encode a single field value as JSON
  template<typename T>
  std::string __opt_field__(const std::string& name, const T& v) {
    return "[\"" + __opt_esc__(name) + "\"," + __opt_encode_data__(v) + "]";
  }

  // cap_ptr: capture a pointer, embeds heap data via string accumulation
  // Uses a std::string for heap accumulation (vectors don't work in clang-repl)
  void cap_ptr(const std::string& n, int* v, int arrSize = 0) {
    std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
    std::string typeLabel = "pointer";
    // Encode heap data in a special variable __heap__ that finish() extracts
    std::string heapEntry = "";
    if(arrSize > 0 && v) {
      heapEntry = "\"" + ptr + "\":[\"C_ARRAY\",\"" + ptr + "\"";
      for(int i = 0; i < arrSize; i++) {
        heapEntry += ",[\"C_DATA\",\"" + ptr + "\",\"int\"," + std::to_string(v[i]) + ",{\"bytes\":4}]";
      }
      heapEntry += "]";
    } else if(v) {
      heapEntry = "\"" + ptr + "\":[\"C_ARRAY\",\"" + ptr + "\",[\"C_DATA\",\"" + ptr + "\",\"int\"," + std::to_string(*v) + ",{\"bytes\":4}]]";
    } else {
      heapEntry = "\"0x0\":[\"C_DATA\",\"0x0\",\"null\",\"null\",{}]";
    }
    // Store heap entry as a fake variable (extracted by runner.ts)
    // The value is a string that runner.ts parses to build the heap object
    add("__heap__", "\"HEAP:" + __opt_esc__(heapEntry) + "\"");
    // Also add the pointer itself
    add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\""+__opt_esc__(typeLabel)+"\",\""+ptr+"\",{\"bytes\":"+std::to_string(sizeof(int*))+"}]");
  }

  void add(const std::string& n, const std::string& encoded) {
    if(locals.size()>1) locals+=",";
    locals+="\""+__opt_esc__(n)+"\":"+encoded;
    names.push_back(n);
  }

  // Accumulate heap entries and add as a single __heap__ variable.
  // Multiple const char* fields may each emit a heap entry; this method
  // concatenates them so runner.ts sees one __heap__ with all entries.
  void addHeapEntry(const std::string& entry) {
    if(!heapAccumulator.empty()) heapAccumulator += ",";
    heapAccumulator += entry;
    // Register __heap__ name only once
    bool found = false;
    for(const auto& n : names) if(n == "__heap__") { found = true; break; }
    if(!found) names.push_back("__heap__");
    // Update or add the __heap__ local
    std::string val = "\"HEAP:"+__opt_esc__(heapAccumulator)+"\"";
    // Check if __heap__ already in locals
    std::string key = "\"__heap__\":";
    size_t pos = locals.find(key);
    if(pos != std::string::npos) {
      // Replace existing value
      size_t valStart = pos + key.length();
      size_t valEnd = valStart;
      // The value is a quoted string, find matching close quote
      if(locals[valStart] == '"') {
        valEnd = valStart + 1;
        while(valEnd < locals.size() && locals[valEnd] != '"') {
          if(locals[valEnd] == '\\') valEnd++; // skip escaped char
          valEnd++;
        }
        valEnd++; // include closing quote
      }
      locals.replace(pos + key.length(), valEnd - (pos + key.length()), val);
    } else {
      if(locals.size()>1) locals+=",";
      locals += key + val;
    }
  }

  std::string finish() {
    locals+="}";

    std::string varnames="[";
    for(size_t i=0;i<names.size();i++){if(i)varnames+=",";varnames+="\""+__opt_esc__(names[i])+"\"";}
    varnames+="]";

    auto& st = __opt_get_state__();

    // Build stack_to_render from the call stack
    // For the top frame, use this tracer's locals/names (current step data)
    // Note: __heap__ entries in locals are extracted by runner.ts to build heap
    std::string stack_json = "[";
    for(size_t i=0;i<st.call_stack.size();i++){
      if(i) stack_json+=",";
      auto& f = st.call_stack[i];
      bool is_last = (i == st.call_stack.size()-1);
      std::string parent_ids = "[";
      if(i > 0) parent_ids += "\""+st.call_stack[i-1].frame_id+"\"";
      parent_ids += "]";
      std::string hash = f.func_name + "_" + f.frame_id;

      // For the top frame, use current tracer data
      std::string frame_locals = is_last ? locals : f.locals;
      std::string frame_varnames = is_last ? varnames : "[";
      if(!is_last) {
        for(size_t j=0;j<f.names.size();j++){if(j)frame_varnames+=",";frame_varnames+="\""+__opt_esc__(f.names[j])+"\"";}
        frame_varnames += "]";
      }
      int frame_line = is_last ? ln : f.line;

      stack_json += "{\"frame_id\":\""+f.frame_id+"\","
        "\"func_name\":\""+f.func_name+"\","
        "\"is_highlighted\":"+std::string(is_last?"true":"false")+","
        "\"is_parent\":"+std::string(i < st.call_stack.size()-1 ? "true":"false")+","
        "\"is_zombie\":false,"
        "\"line\":"+std::to_string(frame_line)+","
        "\"ordered_varnames\":"+frame_varnames+","
        "\"parent_frame_id_list\":"+parent_ids+","
        "\"unique_hash\":\""+hash+"\","
        "\"encoded_locals\":"+frame_locals+
        "}";
    }
    // If call_stack is empty, add a main frame
    if(st.call_stack.empty()) {
      std::string fid = "0xFFF000BE0";
      stack_json += "{\"frame_id\":\""+fid+"\","
        "\"func_name\":\"main\","
        "\"is_highlighted\":true,"
        "\"is_parent\":false,"
        "\"is_zombie\":false,"
        "\"line\":"+std::to_string(ln)+","
        "\"ordered_varnames\":"+varnames+","
        "\"parent_frame_id_list\":[],"
        "\"unique_hash\":\"main_"+fid+"\","
        "\"encoded_locals\":"+locals+
        "}";
    }
    stack_json += "]";

    // Build ordered_globals
    std::string globals_varnames="[";
    for(size_t j=0;j<st.globals_names.size();j++){if(j)globals_varnames+=",";globals_varnames+="\""+__opt_esc__(st.globals_names[j])+"\"";}
    globals_varnames+="]";

    // Heap is built by runner.ts from __heap__ entries in locals
    std::string heapJson = "{}";
    
    std::string e = "{\"line\":"+std::to_string(ln)+",\"event\":\"step_line\","
      "\"func_name\":\""+(st.call_stack.empty()?"main":st.call_stack.back().func_name)+"\","
      "\"globals\":"+st.globals_json+",\"ordered_globals\":"+globals_varnames+","
      "\"stack_to_render\":"+stack_json+","
      "\"heap\":"+heapJson+",\"stdout\":\"\"}";
    return e;
  }
};

// ── Sentinel for per-step stdout capture ──
static const char* __OPT_SENTINEL__ = "\x01\x02__OPT_STEP__\x02\x01";
// ── Crash-line marker ── Emitted to stdout (a plain text token, so it survives
// worker death — unlike the trace file which is only written at the very end).
// The runner counts these to recover the last line actually executed, and shows
// a "program crashed at runtime on line N" error instead of a misleading
// "compilation error". __opt_trace_impl__ runs right before a user statement,
// so the last marker seen == the line currently running when a fault occurs.
static const char* __OPT_STEP_LINE_MARK__ = "__OPT_STEP_LINE__:";

// Forward declaration: emitted by every per-line trace entry point (see
// __opt_step_mark__ definition below) before the user statement runs, so a
// runtime fault can be attributed to the exact source line.
void __opt_step_mark__(int line);

// ── Frame management ──
// Push a new frame onto the call stack
void __opt_push_frame__(const char* func_name, int line) {
  auto& st = __opt_get_state__();
  __opt_state__::frame_info fi;
  fi.func_name = func_name;
  fi.frame_id = __opt_new_frame_id__();
  fi.line = line;
  fi.locals = "{";
  st.call_stack.push_back(fi);
}

// Emit a "return" trace step after a frame has been popped (its function
// returned). Without this, a frame only ever APPEARS (on entry) and the call
// stack is frozen at its deepest point — a recursive run's final step would
// still show every frame stacked, because nothing records the unwinding.
//
// Mirrors __opt_tracer__::finish() but renders every frame from its STORED
// data (there is no active tracer at function exit — __opt_trace_end__ has
// already freed it), highlighting the newly-resumed top frame at its current
// line. Emits ONE __OPT_SENTINEL__ so the runner's per-step stdout chunking
// (runner.ts splits stdout on the sentinel and aligns it 1:1 with
// parsed.trace.length) stays in step with the extra entry appended below.
void __opt_emit_return_step__() {
  auto& st = __opt_get_state__();
  if(st.cin_prompt) return;       // input exhausted — trace frozen
  if(st.call_stack.empty()) return; // nothing left to resume to (defensive)
  auto& top = st.call_stack.back();

  // Build stack_to_render from stored frames; the top (resumed) frame is
  // highlighted. Every frame uses its own stored locals/names/line.
  std::string stack_json = "[";
  for(size_t i=0;i<st.call_stack.size();i++){
    if(i) stack_json+=",";
    auto& f = st.call_stack[i];
    bool is_last = (i == st.call_stack.size()-1);
    std::string parent_ids = "[";
    if(i > 0) parent_ids += "\""+st.call_stack[i-1].frame_id+"\"";
    parent_ids += "]";
    std::string hash = f.func_name + "_" + f.frame_id;
    std::string frame_varnames = "[";
    for(size_t j=0;j<f.names.size();j++){if(j)frame_varnames+=",";frame_varnames+="\""+__opt_esc__(f.names[j])+"\"";}
    frame_varnames += "]";
    stack_json += "{\"frame_id\":\""+f.frame_id+"\","
      "\"func_name\":\""+f.func_name+"\","
      "\"is_highlighted\":"+std::string(is_last?"true":"false")+","
      "\"is_parent\":"+std::string(i < st.call_stack.size()-1 ? "true":"false")+","
      "\"is_zombie\":false,"
      "\"line\":"+std::to_string(f.line)+","
      "\"ordered_varnames\":"+frame_varnames+","
      "\"parent_frame_id_list\":"+parent_ids+","
      "\"unique_hash\":\""+hash+"\","
      "\"encoded_locals\":"+f.locals+
      "}";
  }
  stack_json += "]";

  std::string globals_varnames="[";
  for(size_t j=0;j<st.globals_names.size();j++){if(j)globals_varnames+=",";globals_varnames+="\""+__opt_esc__(st.globals_names[j])+"\"";}
  globals_varnames+="]";

  std::string e = "{\"line\":"+std::to_string(top.line)+",\"event\":\"step_line\","
    "\"func_name\":\""+top.func_name+"\","
    "\"globals\":"+st.globals_json+",\"ordered_globals\":"+globals_varnames+","
    "\"stack_to_render\":"+stack_json+","
    "\"heap\":{},\"stdout\":\"\"}";

  // Drain any C-stdio, then emit a step sentinel so this entry aligns with its
  // own stdout chunk (matches the every-step-emits-one-sentinel invariant the
  // runner relies on). A return step executes no user statement, so it does
  // NOT emit a __OPT_STEP_LINE__ crash marker.
  std::fflush(stdout);
  std::cout << __OPT_SENTINEL__;
  std::cout.flush();
  __opt_trace_append__(e);
}

// Pop a frame from the call stack. After the pop, emit a "return" step so the
// call stack visibly unwinds one frame at a time (the parent resumes
// highlighted) — matching Python Tutor, whose final step has no frames left.
void __opt_pop_frame__() {
  auto& st = __opt_get_state__();
  if(!st.call_stack.empty()) {
    st.call_stack.pop_back();
    __opt_emit_return_step__();
  }
}

// RAII frame guard: popped when the function's scope exits (ANY return path).
// The instrumenter declares one at each non-main function entry, paired with
// __opt_trace_fn_enter__ (which pushes the frame). So every call pushes a frame
// and pops it exactly once, when the function returns — the standard
// call/return model. Destructors fire in LIFO order (matching frame push
// order), so __opt_pop_frame__ always removes the correct (top) frame. This is
// what makes recursive frames appear and disappear like Python Tutor: a child
// frame vanishes the moment its call returns, and the parent resumes. (The old
// name-based __opt_ensure_frame__ resumption could not pop, because after a
// same-name child returns the top is still that child → the parent's resume was
// misread as a continuation.)
struct __opt_frame_guard__ {
  __opt_frame_guard__() {}
  __opt_frame_guard__(const char* /*func_name*/) {}  // function name for trace/debug
  ~__opt_frame_guard__() { __opt_pop_frame__(); }
};

// Update the top frame's variables
void __opt_update_frame__(int line, const std::string& locals,
                          const std::vector<std::string>& names) {
  auto& st = __opt_get_state__();
  if(!st.call_stack.empty()) {
    st.call_stack.back().line = line;
    st.call_stack.back().locals = locals;
    st.call_stack.back().names = names;
  }
}

// ── Global current tracer pointer ──
// Set by __opt_trace_fn_impl__/__opt_trace_impl__ when creating a tracer.
// Used by __opt_cap__* non-template functions to add variables without
// requiring template instantiation (which fails in clang-repl WASM).
__opt_tracer__* __opt_current_tracer__ = nullptr;

// ── Trace macro ──
// Use std::function instead of template parameter to avoid per-lambda
// template instantiation in clang-repl, which fails silently for some types.
#define __opt_trace__(...) __opt_trace_impl__(__VA_ARGS__)
#define __opt_trace_fn__(...) __opt_trace_fn_impl__(__VA_ARGS__)

// Ensure a frame exists for the named function; push if not on top,
// pop if returning to a parent frame.
// For recursive calls (same function name on top), push a new frame.
void __opt_ensure_frame__(const char* func_name, int line) {
  auto& st = __opt_get_state__();
  if(st.call_stack.empty()) {
    __opt_push_frame__(func_name, line);
    return;
  }
  // If the top frame is already this function, it's a continuation of the
  // same frame (next line, loop iteration, etc.). Do NOT push a new frame.
  // (Previous code incorrectly detected "recursion" when line went backwards
  //  during loop iterations, creating multiple main frames.)
  if(st.call_stack.back().func_name == func_name) {
    return;
  }
  // Check if this function is already on the stack (returning to a parent)
  for(int i = (int)st.call_stack.size() - 1; i >= 0; i--) {
    if(st.call_stack[i].func_name == func_name) {
      // Pop frames down to this one
      while((int)st.call_stack.size() > i + 1) st.call_stack.pop_back();
      return;
    }
  }
  // Not on stack — push as a new child frame
  __opt_push_frame__(func_name, line);
}

// Use std::function instead of template F&& to avoid per-lambda template
// instantiation in clang-repl incremental compilation mode.
void __opt_trace_impl__(int line, const std::function<void(__opt_tracer__&)>& lambda) {
  auto& st = __opt_get_state__();
  if(st.call_stack.empty()) {
    __opt_push_frame__("main", line);
  }
  __opt_step_mark__(line);   // crash-line marker (see __opt_step_mark__)


  __opt_tracer__ __t__(line, st.call_stack.back().func_name.c_str(),
                        st.call_stack.back().frame_id.c_str());
  try {
    lambda(__t__);
  } catch (const std::exception& e) {
    // If cap() throws (e.g., bad pointer dereference), add error info
    __t__.add("__opt_error__", "[\"C_DATA\",\"0x0\",\"error\",\"" + __opt_esc__(e.what()) + "\",{}]");
  } catch (...) {
    __t__.add("__opt_error__", "[\"C_DATA\",\"0x0\",\"error\",\"unknown\",{}]");
  }
  std::fflush(stdout);  // drain C-stdio (std::print/printf) before the step sentinel
  std::cout << __OPT_SENTINEL__;
  std::cout.flush();
  std::string entry = __t__.finish();
  __opt_update_frame__(line, __t__.locals, __t__.names);
  __opt_trace_append__(entry);
}

// Overload with explicit function name for frame management
// Use std::function instead of template F&& to avoid per-lambda template
// instantiation in clang-repl incremental compilation mode.
void __opt_trace_fn_impl__(const char* func_name, int line, const std::function<void(__opt_tracer__&)>& lambda) {
  __opt_ensure_frame__(func_name, line);
  auto& st = __opt_get_state__();
  __opt_step_mark__(line);   // crash-line marker (see __opt_step_mark__)

  __opt_tracer__ __t__(line, st.call_stack.back().func_name.c_str(),
                        st.call_stack.back().frame_id.c_str());
  try {
    lambda(__t__);
  } catch (const std::exception& e) {
    __t__.add("__opt_error__", "[\"C_DATA\",\"0x0\",\"error\",\"" + __opt_esc__(e.what()) + "\",{}]");
  } catch (...) {
    __t__.add("__opt_error__", "[\"C_DATA\",\"0x0\",\"error\",\"unknown\",{}]");
  }
  std::fflush(stdout);  // drain C-stdio (std::print/printf) before the step sentinel
  std::cout << __OPT_SENTINEL__;
  std::cout.flush();
  std::string entry = __t__.finish();
  __opt_update_frame__(line, __t__.locals, __t__.names);
  __opt_trace_append__(entry);
}

void __opt_trace_impl__(int line) {
  auto& st = __opt_get_state__();
  if(st.call_stack.empty()) {
    __opt_push_frame__("main", line);
  }
  __opt_step_mark__(line);   // crash-line marker (see __opt_step_mark__)

  // Create tracer on heap so it persists for cap() calls
  // (freed by __opt_trace_end__)
  if(__opt_current_tracer__) delete __opt_current_tracer__;
  __opt_current_tracer__ = new __opt_tracer__(line, st.call_stack.back().func_name.c_str(),
                        st.call_stack.back().frame_id.c_str());
}

// Finalize the current trace step: write sentinel, build entry, update frame
void __opt_trace_end__() {
  if(!__opt_current_tracer__) return;
  auto& st = __opt_get_state__();
  std::fflush(stdout);  // drain C-stdio (std::print/printf) before the step sentinel
  std::cout << __OPT_SENTINEL__;
  std::cout.flush();
  std::string entry = __opt_current_tracer__->finish();
  __opt_update_frame__(__opt_current_tracer__->ln, __opt_current_tracer__->locals, __opt_current_tracer__->names);
  __opt_trace_append__(entry);
  delete __opt_current_tracer__;
  __opt_current_tracer__ = nullptr;
}

// ── cin-prompt protocol: post-read check (see header comment) ──
// Emitted by the instrumenter as a standalone statement right after a plain
// `cin >>` read (loop-condition reads are NOT marked, so they end naturally on
// EOF like real C++). It runs immediately after the read, before the next
// statement's pre-trace, with no active tracer (the statement's own
// __opt_trace_end__() already finalized and freed it).
//
// It checks cin.fail() FOR THIS READ:
//   * read succeeded → do nothing; the next statement's pre-trace will show
//     the value the user fed (Python Tutor state-before-line convention).
//   * read failed (pre-seeded input exhausted, cin redirection active) →
//     set cin_prompt and longjmp back to the worker's cin wrapper. That
//     wrapper then has __opt_finalize__ append the {"event":"raw_input"}
//     marker; the frontend shows "Enter user input:" and, on submit,
//     re-executes the whole program with the typed value appended to the
//     input list, resuming display one step past the cin line (which then
//     shows the fed value). longjmp is used (not an exception or return)
//     because a user's own `catch(...)` would swallow an exception, and a
//     return cannot unwind nested call frames.
void __opt_cin_read_done__() {
  auto& st = __opt_get_state__();
  // Prompt ONLY when the read failed because the input was EXHAUSTED (EOF),
  // NOT when it failed due to a format error (e.g. `q` typed for an `int`).
  //
  // std::cin.fail() is set by BOTH conditions, so a bare fail() check was a
  // bug: a wrong-type token format-errored the read (failbit set, eofbit NOT
  // set) and we'd prompt. But the bad token is never consumed, and the
  // frontend re-executes the whole program from the rebuilt input list — so
  // the unconsumed `q` sat at the front every time, format-errored again, and
  // prompted forever ("keeps asking for input even though the while
  // condition is false"). std::cin.eof() distinguishes the two:
  //   * input ran out  -> failbit AND eofbit  -> prompt (input() semantics)
  //   * wrong type     -> failbit only         -> do NOT prompt (real C++:
  //                                                value stays unchanged,
  //                                                no retry — and the stream
  //                                                is left failed, so the next
  //                                                read also no-ops, ending
  //                                                the run cleanly)
  //   * read succeeded -> neither              -> do nothing, keep running
  if (st.cin_active && !st.cin_prompt && std::cin.fail() && std::cin.eof()) {
    st.cin_prompt = true;
    longjmp(st.cin_jmpbuf, 1);
  }
}

// Quiet variant for cin reads inside for/while/do loop bodies: a failed read
// there ends naturally (real C++ EOF semantics — the loop body has already
// run once on the input), so we just return without prompting or stopping.
void __opt_cin_read_done_quiet__() {
  // No-op by design: the failed read is expected and ignored. (Kept as a
  // separate symbol so the instrumenter's intent is explicit in the output.)
}

// __opt_assert__: replacement for a failing assert(). The worker rewrites
// `assert(expr)` to `__opt_assert__((expr), L)`. A FAILED <cassert> assert()
// normally calls abort(), which kills the xeus-cpp WASM kernel; the trace is
// only written by __opt_finalize__ (AFTER main() returns), so a failed assert
// previously produced ZERO steps + "Compilation error (WASM aborted)".
//
// On failure __opt_assert__ does NOT abort: it records the failure line and
// longjmps back to the worker's setjmp wrapper around main() (same jmp_buf as
// the cin-prompt protocol). The wrapper falls through to __opt_finalize__,
// which appends a final error step, so the full execution up to the assert is
// preserved. On success it returns void; `assert(...);` stays a valid
// expression-statement and execution continues unchanged.
void __opt_assert__(bool cond, int line) {
  auto& st = __opt_get_state__();
  if (cond) return; // pass
  st.assert_fail = true;
  st.assert_line = line;
  longjmp(st.cin_jmpbuf, 2); // worker's main() wrapper
}

// Record the source line that is about to execute and emit a plain-text crash
// marker to stdout. Called by the per-line trace functions the instrumenter
// inserts, so it runs ONLY at execution time (never during clang compilation),
// meaning it can never leak into compiler diagnostics. The worker's print()
// parses + strips it (see cppworker.js) and posts the line number to the main
// thread immediately — BEFORE that line can fault — so the last marker seen ==
// the line that crashed, letting us report "crashed at runtime on line N"
// instead of the misleading "compilation error (WASM aborted)".
void __opt_step_mark__(int line) {
  std::cout << __OPT_STEP_LINE_MARK__ << line;
  std::cout.flush();
}

// ── Function ENTRY marker ──
// Emitted by the instrumenter exactly ONCE PER REAL CALL — at the function's
// opening '{' line. This is what makes genuine recursion show a GROWING call
// stack: a recursive call re-executes the '{' line, so it re-fires this marker
// and pushes a NEW frame. A loop iteration / same-frame continuation NEVER
// re-executes the '{' line, so it never fires here — which is exactly what
// preserves the v0.3.11 for-loop fix (commit e9597a9) that stopped loops from
// spawning duplicate frames.
//
// Why a separate entry marker: __opt_trace_fn__(name, line) is ALSO used for
// per-statement traces, where the same name on top must be treated as a
// continuation (NOT a new frame) or for-loops break. But at a genuine call
// entry, the same name on top IS a new frame (recursion). Those two cases are
// textually identical at the runtime, so the instrumenter disambiguates by
// emitting THIS marker for entries and __opt_trace_fn__ for per-statement
// traces. __opt_ensure_frame__ (used by the latter) is the resumption handler:
// it pops back to a parent frame when control returns after a child call.
void __opt_trace_fn_enter__(const char* func_name, int line) {
  auto& st = __opt_get_state__();
  __opt_push_frame__(func_name, line);   // always a fresh frame (a fresh call)
  __opt_step_mark__(line);
  if(__opt_current_tracer__) delete __opt_current_tracer__;
  __opt_current_tracer__ = new __opt_tracer__(line, st.call_stack.back().func_name.c_str(),
                        st.call_stack.back().frame_id.c_str());
}

void __opt_trace_fn_impl__(const char* func_name, int line) {
  __opt_ensure_frame__(func_name, line);
  auto& st = __opt_get_state__();
  __opt_step_mark__(line);
  if(__opt_current_tracer__) delete __opt_current_tracer__;
  __opt_current_tracer__ = new __opt_tracer__(line, st.call_stack.back().func_name.c_str(),
                        st.call_stack.back().frame_id.c_str());
}

// Variant for member functions: captures 'this' pointer
void __opt_trace_fn_this__(const char* func_name, int line, const char* typeName, void* thisPtr) {
  __opt_ensure_frame__(func_name, line);
  auto& st = __opt_get_state__();
  __opt_step_mark__(line);
  if(__opt_current_tracer__) delete __opt_current_tracer__;
  __opt_current_tracer__ = new __opt_tracer__(line, st.call_stack.back().func_name.c_str(),
                        st.call_stack.back().frame_id.c_str());
  __opt_current_tracer__->cap_this(typeName, thisPtr);
}
// ── Overloaded cap functions ──
// Use C++ function overloading so the compiler selects the correct
// function based on the actual argument type. No JS-side type guessing
// needed — the compiler knows the real type (including auto, arrays, etc.)
void __opt_cap__(const char* n, int v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"int\","+os.str()+",{\"bytes\":4}]");
}
void __opt_cap__(const char* n, unsigned v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"unsigned\","+os.str()+",{\"bytes\":4}]");
}
// short / unsigned short — separate overloads so the type label reports the
// real width (without these, integer promotion sent them to the int/unsigned
// overloads and they displayed as "int").
void __opt_cap__(const char* n, short v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"short\","+os.str()+",{\"bytes\":2}]");
}
void __opt_cap__(const char* n, unsigned short v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"unsigned short\","+os.str()+",{\"bytes\":2}]");
}
void __opt_cap__(const char* n, long v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"long\","+os.str()+",{\"bytes\":8}]");
}
void __opt_cap__(const char* n, unsigned long v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"unsigned long\","+os.str()+",{\"bytes\":8}]");
}
void __opt_cap__(const char* n, long long v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"long long\","+os.str()+",{\"bytes\":8}]");
}
void __opt_cap__(const char* n, unsigned long long v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"unsigned long long\","+os.str()+",{\"bytes\":8}]");
}
void __opt_cap__(const char* n, double v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"double\","+os.str()+",{\"bytes\":8}]");
}
void __opt_cap__(const char* n, float v) {
  if(!__opt_current_tracer__) return;
  std::ostringstream os; os<<v;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"float\","+os.str()+",{\"bytes\":4}]");
}
void __opt_cap__(const char* n, bool v) {
  if(!__opt_current_tracer__) return;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"bool\","+(v?"true":"false")+",{\"bytes\":1}]");
}
void __opt_cap__(const char* n, char v) {
  if(!__opt_current_tracer__) return;
  // Frontend adds single quotes for char display, so send raw char value
  std::string charVal;
  if(v>=32&&v<127) { charVal=std::string(1,v); }
  else if(v=='\n') { charVal="\\n"; }
  else if(v=='\t') { charVal="\\t"; }
  else if(v==0) { charVal="\\0"; }
  else { char b[8]; snprintf(b,8,"\\x%02x",(unsigned char)v); charVal=b; }
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"char\",\""+__opt_esc__(charVal)+"\",{\"bytes\":1}]");
}
void __opt_cap__(const char* n, const std::string& v) {
  if(!__opt_current_tracer__) return;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(v.c_str())+"\",\"string\",\""+__opt_esc__(v)+"\",{\"bytes\":"+std::to_string(v.size()+1)+"}]");
}
// Pointer overloads — captures the pointer address
void __opt_cap__(const char* n, int*& v) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]");
}
void __opt_cap__(const char* n, char*& v) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]");
}
void __opt_cap__(const char* n, const char*& v) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]");
}
// By-reference pointer capture — PREFERRED for any lvalue pointer variable
// (class pointers like `Shape* shape1 = &circle;`, `int*`, `void*`, ...).
// Capturing BY REFERENCE makes obj[1] = &v = the CALLER's real (unique)
// variable address. That uniqueness matters: the frontend builds each
// pointer's DOM id and arrow-source id from obj[1] (cdata_<obj[1]> /
// ptrSrc_<obj[1]>). If two pointers shared the same obj[1], their ids would
// collide and the arrows could not draw. The by-value const void* overload
// below uses the function's parameter slot (one shared stack location), so
// every pointer routed through it got the SAME obj[1] — which is why
// shape1 and shape2 collapsed onto one id. T*& binds by exact match for an
// lvalue pointer, which outranks the pointer->const void* conversion, so it
// wins here. The non-template int*/char*/const char* overloads above still
// win over this template on an exact-match tie (non-template preferred), so
// heap/pointer behavior is unchanged.
template<typename T>
void __opt_cap__(const char* n, T*& v) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]");
}
// Generic pointer catch-all (BY VALUE) — rvalue fallback for pointer
// EXPRESSIONS that can't bind to T*& (e.g. the auto-deduced `static_cast<...>`
// emission, a temporary, or a const pointer object). Still displays the
// address correctly; its obj[1] is the parameter slot, so it's not unique —
// acceptable for the rare non-lvalue case, since the common declared-pointer
// (lvalue) path uses T*& above.
void __opt_cap__(const char* n, const void* v) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__((void*)&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]");
}
// Fixed-size int arrays — show as C_ARRAY with element count
void __opt_cap_array__(const char* n, int* v, int sz) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  __opt_current_tracer__->add(n, "[\"C_ARRAY\",\""+ptr+"\",\"int\","+std::to_string(sz)+",\""+ptr+"\",{\"bytes\":4}]");
}
// Fixed-size char arrays (strings) — show as C_ARRAY of chars
void __opt_cap_array__(const char* n, char* v, int sz) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  __opt_current_tracer__->add(n, "[\"C_ARRAY\",\""+ptr+"\",\"char\","+std::to_string(sz)+",\""+ptr+"\",{\"bytes\":1}]");
}

// ── Heap pointer capture ──
// For new int(42): capture pointer on stack + create heap entry with the int value
void __opt_cap_heap__(const char* n, int*& v) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  // Stack: pointer C_DATA
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]");
  if(v) {
    // Heap: single int value as C_ARRAY with one element
    std::string heapEntry = "\""+ptr+"\":[\"C_ARRAY\",\""+ptr+"\",[\"C_DATA\",\""+ptr+"\",\"int\","+std::to_string(*v)+",{\"bytes\":4}]]";
    __opt_current_tracer__->addHeapEntry(heapEntry);
  }
}
// For new int[size]: capture pointer on stack + create heap entry with array elements
void __opt_cap_heap_arr__(const char* n, int*& v, int sz) {
  if(!__opt_current_tracer__) return;
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  // Stack: pointer C_DATA
  __opt_current_tracer__->add(n, "[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]");
  if(v && sz > 0) {
    // Heap: array of int elements
    std::string heapEntry = "\""+ptr+"\":[\"C_ARRAY\",\""+ptr+"\"";
    for(int i = 0; i < sz; i++) {
      heapEntry += ",[\"C_DATA\",\""+ptr+"\",\"int\","+std::to_string(v[i])+",{\"bytes\":4}]";
    }
    heapEntry += "]";
    __opt_current_tracer__->addHeapEntry(heapEntry);
  }
}
// For new ClassName(): capture the pointer on the stack + create a heap object
// rendered as a C_STRUCT (with its fields when the class is known, empty otherwise).
// Works for ANY pointer type — unlike __opt_cap_heap__, which only has int*
// overloads and made `Person* x = new Person();` fail with "no matching function".
//   ptr     = the address the pointer points to (the allocated object)
//   ptrAddr = the address of the pointer VARIABLE itself, so the stack frame shows
//             the pointer stored at its declared location (matches __opt_cap_heap__)
// Passing both by value (const void*) avoids a template — the codebase avoids
// templates here to prevent WASM traps from typeid/__cxa_demangle (see __opt_cap_struct__).
void __opt_cap_heap_obj__(const char* n, const char* typeName, const void* ptr, const void* ptrAddr, const char* fieldStr) {
  if(!__opt_current_tracer__) return;
  std::string p = ptr ? __opt_addr__(ptr) : "0x0";
  // Stack: pointer variable (value = p), stored at ptrAddr
  __opt_current_tracer__->add(n, "[\"C_DATA\",\"" + __opt_addr__(ptrAddr) + "\",\"pointer\",\"" + p + "\",{\"bytes\":8}]");
  if(ptr) {
    // Heap: the allocated object as a C_STRUCT (fields when available)
    std::string s = "[\"C_STRUCT\",\"" + p + "\",\"" + __opt_esc__(typeName) + "\"";
    std::string fs(fieldStr);
    if(!fs.empty()) s += "," + fs;
    s += "]";
    __opt_current_tracer__->addHeapEntry("\"" + p + "\":" + s);
  }
}
// ── std::vector<T> capture ──
// Render a vector's elements inline as a C_ARRAY (the frontend draws it in the
// stack frame; pointer elements draw arrows to their targets via the existing
// C_DATA-pointer rendering — no frontend change needed).
// We pass the RAW element pointer (v.data()) + size, NOT the vector by
// reference: a std::vector<T> parameter would require template instantiation in
// the tracer, which traps in the WASM clang-repl build (the same reason
// __opt_cap__ avoids templates). v.data()/v.size() are called in USER code
// (always safe) and arrive here as a plain pointer + int.
//
// vector of pointers (vector<int*>, vector<Person*>, ...): data is the array of
// pointers; each element renders as a pointer C_DATA whose obj[3] is the
// pointed-to address, so the frontend draws an arrow to cdata_<pointed addr>.
void __opt_cap_vector_ptr__(const char* n, const void** data, int sz) {
  if(!__opt_current_tracer__) return;
  std::string base = data ? __opt_addr__(data) : "0x0";
  std::string s = "[\"C_ARRAY\",\"" + base + "\"";
  for(int i = 0; i < sz; i++) {
    const void* elemAddr = (const void*)((const char*)data + (size_t)i * sizeof(void*));
    const void* pointed  = data[i];
    std::string pv = pointed ? __opt_addr__(pointed) : "0x0";
    s += ",[\"C_DATA\",\"" + __opt_addr__(elemAddr) + "\",\"pointer\",\"" + pv + "\",{\"bytes\":8}]";
  }
  s += "]";
  __opt_current_tracer__->add(n, s);
}
// vector of int: each element renders as an int C_DATA.
void __opt_cap_vector_int__(const char* n, const int* data, int sz) {
  if(!__opt_current_tracer__) return;
  std::string base = data ? __opt_addr__(data) : "0x0";
  std::string s = "[\"C_ARRAY\",\"" + base + "\"";
  for(int i = 0; i < sz; i++) {
    s += ",[\"C_DATA\",\"" + __opt_addr__((const void*)(data + i)) + "\",\"int\"," + std::to_string(data[i]) + ",{\"bytes\":4}]";
  }
  s += "]";
  __opt_current_tracer__->add(n, s);
}
// ── Sequence capture for NON-CONTIGUOUS containers: std::list / std::deque ──
// (replaces the old C_ARRAY rendering, which was WRONG — a list is a linked
// list, not a contiguous indexed array: its nodes are separately allocated and
// elements are reached by iterator, not by integer subscript. Rendering it as a
// C_ARRAY with columns 0,1,2 implied contiguity and indexing that a list does
// not have.)
//
// New rendering: the stack variable is a POINTER to the first node, and the
// nodes are drawn on the HEAP as C_STRUCT objects with fields val, next, prev,
// connected by the frontend's jsPlumb pointer arrows — the textbook
// linked-list diagram (stack pointer → [val|next|prev] → [val|next|prev] → 0x0).
//   * val  — __opt_encode_data__(v): arithmetic/string/pointer/etc.; a nested
//             list/deque renders as an opaque C_STRUCT with its type name
//             (matches Python Tutor's C++ view; avoids a heap-ref race).
//   * next — pointer to the next node's synthetic address, "0x0" for the tail
//   * prev — pointer to the previous node's synthetic address, "0x0" for the head
//
// Node addresses are SYNTHETIC and STABLE: base + (i+1)*0x1000 (i = element
// index), where base is the container's own address (&c). Stable because
// generateHeapObjID() keys off the address with NO step component
// (pytutor.ts:1318), so a node must keep the same address across steps for the
// frontend to persist its position. Synthetic (not real node pointers) because
// real std::list node pointers are NOT public (no portable way to read them).
//
// std::deque uses the same visual (a doubly-linked node chain). A small
// deliberate simplification — deque is not internally a list — but it conveys
// "non-contiguous, no O(1) indexing", which is the pedagogical point.
//
// The base is &c (the CONTAINER's own address) — exists for every T and is the
// natural "head of the list" pointer to show on the stack.
// Synthetic node address for element i (stable across steps for a given list).
inline std::string __opt_seq_node_addr__(const void* base, std::size_t i) {
  return __opt_addr__((const void*)((unsigned long)base + (unsigned long)(i + 1) * 0x1000UL));
}
// Storage address of a pointer FIELD inside node i. Each field gets a UNIQUE
// address (node base + (i+1)*0x1000 + offset) so the frontend's ptrSrc_/cdata_
// connection IDs (derived from this address) do NOT collide across fields —
// the reason the v357 arrows tangled (every field used the same "0x0").
inline std::string __opt_seq_field_addr__(const void* base, std::size_t i, unsigned long offset) {
  return __opt_addr__((const void*)((unsigned long)base + (unsigned long)(i + 1) * 0x1000UL + offset));
}
// A pointer field: obj[1] = the field's OWN unique storage address, obj[3] =
// the target node's address ("0x0" for NULL). The frontend draws an arrow from
// obj[1] to the heap object at obj[3], and (after the frontend fix) prints
// obj[3] as the cell value.
inline std::string __opt_seq_ptr_field__(const void* base, std::size_t i, unsigned long fieldOffset, const std::string& targetAddr) {
  return std::string("[\"C_DATA\",\"") + __opt_seq_field_addr__(base, i, fieldOffset)
       + "\",\"pointer\",\"" + targetAddr + "\",{\"bytes\":8}]";
}
// A C_STRUCT node. Fields are [name, value] PAIRS as DIRECT elements (indices
// 3, 4, 5…) — NOT wrapped in an inner array. This matches cap_struct's format
// (["C_STRUCT",addr,"type",["x",3],["y",4]]) and the frontend's renderCStructArray
// / traverseCStructArray, which $.each() over the array directly (skipping the 3
// header fields) and read kvPair[1] as the value, bailing if kvPair[0] is not a
// string (which is exactly what happens if the fields are wrongly nested).
//   ["C_STRUCT",ADDR,"list node",["val",VAL],["next",NEXT],["prev",PREV]]
template<class T>
inline std::string __opt_seq_node_struct__(const void* base, std::size_t i, const std::string& addr, const T& v, const std::string& nextAddr, const std::string& prevAddr) {
  return std::string("[\"C_STRUCT\",\"") + addr + "\",\"list node\","
         + "[\"val\","  + __opt_encode_data__(v)                 + "],"
         + "[\"next\","  + __opt_seq_ptr_field__(base, i, 8, nextAddr) + "],"
         + "[\"prev\","  + __opt_seq_ptr_field__(base, i, 16, prevAddr) + "]"
         + "]";
}
template<class T>
void __opt_cap_seq__(const char* n, const std::list<T>& c) {
  if(!__opt_current_tracer__) return;
  const void* base = &c;
  // Stack: pointer to the first node. The pointer VALUE (obj[3]) MUST be a
  // quoted string ("0x…"/"0x0") — an unquoted hex literal is not valid JSON and
  // crashes the frontend's JSON.parse, killing the whole run.
  __opt_current_tracer__->add(n, "[\"C_DATA\",\"" + __opt_addr__(base) + "\",\"pointer\",\""
                     + (c.empty() ? std::string("0x0") : __opt_seq_node_addr__(base, 0)) + "\",{\"bytes\":8}]");
  // Heap: one C_STRUCT per element, chained by next/prev pointers.
  std::size_t sz = c.size();
  std::size_t idx = 0;
  for(const auto& v : c) {
    std::string addr  = __opt_seq_node_addr__(base, idx);
    std::string next  = (idx + 1 < sz) ? __opt_seq_node_addr__(base, idx + 1) : std::string("0x0");
    std::string prev  = (idx > 0)     ? __opt_seq_node_addr__(base, idx - 1) : std::string("0x0");
    __opt_current_tracer__->addHeapEntry("\"" + addr + "\":" + __opt_seq_node_struct__(base, idx, addr, v, next, prev));
    idx++;
  }
}
template<class T>
void __opt_cap_seq__(const char* n, const std::deque<T>& c) {
  if(!__opt_current_tracer__) return;
  const void* base = &c;
  // pointer VALUE (obj[3]) MUST be a quoted string — unquoted hex breaks JSON.parse.
  __opt_current_tracer__->add(n, "[\"C_DATA\",\"" + __opt_addr__(base) + "\",\"pointer\",\""
                     + (c.empty() ? std::string("0x0") : __opt_seq_node_addr__(base, 0)) + "\",{\"bytes\":8}]");
  std::size_t sz = c.size();
  std::size_t idx = 0;
  for(const auto& v : c) {
    std::string addr  = __opt_seq_node_addr__(base, idx);
    std::string next  = (idx + 1 < sz) ? __opt_seq_node_addr__(base, idx + 1) : std::string("0x0");
    std::string prev  = (idx > 0)     ? __opt_seq_node_addr__(base, idx - 1) : std::string("0x0");
    __opt_current_tracer__->addHeapEntry("\"" + addr + "\":" + __opt_seq_node_struct__(base, idx, addr, v, next, prev));
    idx++;
  }
}
// Deleted pointer — show as NULL pointer, no heap entry
void __opt_cap_deleted__(const char* n) {
  if(!__opt_current_tracer__) return;
  __opt_current_tracer__->add(n, "[\"C_DATA\",\"0x0\",\"pointer\",\"0x0\",{\"bytes\":8}]");
}

// Generic fallback for unknown types — just show type name
void __opt_cap_unknown__(const char* n, const char* typeName, const void* addr) {
  if(!__opt_current_tracer__) return;
  __opt_current_tracer__->add(n, "[\"C_STRUCT\",\""+__opt_addr__(addr)+"\",\""+__opt_esc__(typeName)+"\",[]]");
}

// Type-deducing capture for `auto`-typed variables. The instrumenter cannot
// statically deduce an `auto` initializer (e.g. `auto ret = <multi-line
// ternary>;`), so it can't pick a concrete __opt_cap__ overload. But the
// COMPILER knows the real deduced type, so T is deduced here and
// __opt_encode_data__ renders it with the correct type name + value
// (arithmetic, string, bool, char, pointer, class). This is what makes
// `auto ret = <expr>` show e.g. "long long = 5" instead of the opaque "auto".
// Template precedent: __opt_cap_seq__<T> is likewise instantiated from
// generated code in the WASM worker, so per-type instantiation is safe.
template<typename T>
void __opt_cap_auto__(const char* n, const T& v) {
  if(!__opt_current_tracer__) return;
  __opt_current_tracer__->add(n, __opt_encode_data__(v));
}

// ── Non-template struct field encoding ──
// Each returns a JSON fragment like: ["x",["C_DATA","addr","int",3,{"bytes":4}]]
// The value part is a full C_DATA object so the frontend can render it
std::string __opt_field_int__(const char* name, int v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"int\","+os.str()+",{\"bytes\":4}]]";
}
std::string __opt_field_unsigned__(const char* name, unsigned v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"unsigned\","+os.str()+",{\"bytes\":4}]]";
}
// short / unsigned short struct-field encoders — report the real width in the
// struct field list (otherwise these were routed to the int/unsigned encoders
// and displayed as "int" / "unsigned").
std::string __opt_field_short__(const char* name, short v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"short\","+os.str()+",{\"bytes\":2}]]";
}
std::string __opt_field_ushort__(const char* name, unsigned short v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"unsigned short\","+os.str()+",{\"bytes\":2}]]";
}
std::string __opt_field_long__(const char* name, long v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"long\","+os.str()+",{\"bytes\":8}]]";
}
std::string __opt_field_ulong__(const char* name, unsigned long v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"unsigned long\","+os.str()+",{\"bytes\":8}]]";
}
std::string __opt_field_double__(const char* name, double v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"double\","+os.str()+",{\"bytes\":8}]]";
}
std::string __opt_field_float__(const char* name, float v) {
  std::ostringstream os; os<<v;
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"float\","+os.str()+",{\"bytes\":4}]]";
}
std::string __opt_field_bool__(const char* name, bool v) {
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"bool\","+(v?"true":"false")+",{\"bytes\":1}]]";
}
std::string __opt_field_char__(const char* name, char v) {
  // Frontend adds single quotes for char display, so send raw char value
  std::string charVal;
  if(v>=32&&v<127) { charVal=std::string(1,v); }
  else if(v=='\n') { charVal="\\n"; }
  else if(v=='\t') { charVal="\\t"; }
  else if(v==0) { charVal="\\0"; }
  else { char b[8]; snprintf(b,8,"\\x%02x",(unsigned char)v); charVal=b; }
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"char\",\""+__opt_esc__(charVal)+"\",{\"bytes\":1}]]";
}
std::string __opt_field_string__(const char* name, const std::string& v) {
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(v.c_str())+"\",\"string\",\""+__opt_esc__(v)+"\",{\"bytes\":"+std::to_string(v.size()+1)+"}]]";
}
// Pointer field — encodes as pointer type with target address
std::string __opt_field_ptr__(const char* name, const void*& v) {
  std::string ptr = v ? __opt_addr__(const_cast<void*>(v)) : "0x0";
  return "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]]";
}
// const char* field — encodes as pointer, and if non-null, also emits a heap
// entry for the string literal so the frontend can show the pointed-to chars.
// String literals reside in read-only storage, not the heap, but Python Tutor
// visualizes them in the heap area with a note.
std::string __opt_field_const_char_ptr__(const char* name, const char*& v) {
  std::string ptr = v ? __opt_addr__((void*)v) : "0x0";
  std::string result = "[\""+__opt_esc__(name)+"\",[\"C_DATA\",\""+__opt_addr__(&v)+"\",\"pointer\",\""+ptr+"\",{\"bytes\":8}]]";
  if(v && __opt_current_tracer__) {
    // Build a heap entry: a C_ARRAY of individual char elements
    // Frontend adds single quotes for char display, so send raw char value
    std::string str = v;
    std::string heapEntry = "\""+ptr+"\":[\"C_ARRAY\",\""+ptr+"\"";
    for(size_t i = 0; i <= str.size(); i++) {
      char c = str[i];
      std::string charVal;
      if(c>=32&&c<127) { charVal=std::string(1,c); }
      else if(c=='\n') { charVal="\\n"; }
      else if(c=='\t') { charVal="\\t"; }
      else if(c==0) { charVal="\\0"; }
      else { char b[8]; snprintf(b,8,"\\x%02x",(unsigned char)c); charVal=b; }
      heapEntry += ",[\"C_DATA\",\""+ptr+"\",\"char\",\""+__opt_esc__(charVal)+"\",{\"bytes\":1}]";
    }
    heapEntry += "]";
    // Accumulate heap entries: if __heap__ already exists, append; else create
    __opt_current_tracer__->addHeapEntry(heapEntry);
  }
  return result;
}

// ── Non-template struct capture ──
// Takes var name, type name, address, and pre-built field JSON string
// fieldStr is like: ["x","int",3],["y","int",4]
void __opt_cap_struct__(const char* n, const char* typeName, const void* addr, const char* fieldStr) {
  if(!__opt_current_tracer__) return;
  std::string s = "[\"C_STRUCT\",\""+__opt_addr__(addr)+"\",\""+__opt_esc__(typeName)+"\"";
  std::string fs(fieldStr);
  if(!fs.empty()) s += "," + fs;
  s += "]";
  __opt_current_tracer__->add(n, s);
}

// ── Finalizer ──
std::string __opt_finalize__() {
  auto& st = __opt_get_state__();
  std::string out = "{\"code\":\"\",\"trace\":[" + st.trace_output;
  // cin-prompt protocol: if a `cin >>` exhausted the pre-seeded input, append
  // the raw_input marker as the LAST entry. The frontend's ExecutionVisualizer
  // pops it, sets promptForUserInput + userInputPromptStr, and shows the
  // "Enter user input:" box when the trace plays to the end. It then re-executes
  // the program with the user's typed value appended to the input list and
  // resumes at the cin line (see executeCodeWithRawInput).
  if (st.cin_prompt) {
    if (st.step > 0) out += ",\n";
    out += "{\"line\":1,\"event\":\"raw_input\",\"func_name\":\"main\","
           "\"prompt\":\"Enter input for cin:\","
           "\"globals\":{},\"ordered_globals\":[],"
           "\"stack_to_render\":[],\"heap\":{},\"stdout\":\"\"}";
  }
  if (st.assert_fail) {
    // Re-show the call stack active when the assert fired: extract the
    // last finalized step's "stack_to_render" (balanced [...]).
    std::string stackStr = "[]";
    const std::string sk = "stack_to_render";
    size_t kp = st.last_step_json.find(sk);
    if (kp != std::string::npos) {
      size_t a = st.last_step_json.find('[', kp);
      if (a != std::string::npos) {
        int dp = 0; size_t z = a;
        for (; z < st.last_step_json.size(); z++) {
          char ch = st.last_step_json[z];
          if (ch == '[') dp++;
          else if (ch == ']') { dp--; if (dp == 0) { z++; break; } }
        }
        if (z < st.last_step_json.size()) stackStr = st.last_step_json.substr(a, z - a);
      }
    }
    int al = st.assert_line > 0 ? st.assert_line : 1;
    if (st.step > 0) out += ",\n";
    out += "{\"line\":" + std::to_string(al) +
           ",\"event\":\"uncaught_exception\",\"func_name\":\"main\",\"assert_failure\":true" +
           ",\"globals\":" + st.globals_json +
           ",\"ordered_globals\":[]" +
           ",\"stack_to_render\":" + stackStr +
           ",\"heap\":{},\"stdout\":\"\"" +
           ",\"exception_msg\":\"Assertion failed at line " + std::to_string(al) +
           ". Execution stopped at this statement.\"}";
  }
  out += "]}";
  return out;
}

#endif // OPT_TRACE_H
