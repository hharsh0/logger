import { useState, useCallback, useMemo, useEffect, useRef } from "react";

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const CONFIG = {
  timing: { slow: 1000, medium: 100 },
  files:  { maxFileSizeMB: 500, maxDecompressedMB: 1200 },
  importantContextKeys: [
    "TXNNAME","RC","SS","UPI_INSTITUTION","UPI_TRANLOG",
    "SWITCH","DURATION","REQUEST_START_TIME","API_NAME",
  ],
  layout: { listDefaultWidth: 300, listMinWidth: 220, listMaxWidth: 500 },
};

// ─── GLOBAL STYLES ────────────────────────────────────────────────────────────
const GLOBAL_CSS = `
@import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@300;400;500;600&family=Geist:wght@300;400;500;600;700&display=swap');
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
html, body, #root { height: 100%; overflow: hidden; background: #09090b; color: #fafafa; }
* { -webkit-font-smoothing: antialiased; }
body { font-family: 'Geist', system-ui, sans-serif; }
::-webkit-scrollbar { width: 4px; height: 4px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: #27272a; border-radius: 9999px; }
::-webkit-scrollbar-thumb:hover { background: #3f3f46; }
input, textarea, select, button { font-family: inherit; }
input::placeholder, textarea::placeholder { color: #52525b; }
@keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
.animate-in { animation: fadeIn 0.15s ease both; }
`;

// ─── HELPERS ─────────────────────────────────────────────────────────────────
const fmtMs   = n => n == null ? "—" : n >= 1000 ? `${(n/1000).toFixed(2)}s` : `${Math.round(n)}ms`;
const fmtSize = b => b > 1e6 ? `${(b/1e6).toFixed(1)} MB` : `${(b/1e3).toFixed(0)} KB`;
const rcOk    = rc => rc === "0000" || rc === "00" || rc === "SUCCESS";
const shortName = t => t.txnName ? t.txnName.split(":").pop().split(".")[0] : (t.realm || "Unknown");
const durVariant = n => n == null ? "neutral" : n > CONFIG.timing.slow ? "danger" : n > CONFIG.timing.medium ? "warning" : "success";

// ─── WEB WORKER ──────────────────────────────────────────────────────────────
const WORKER_SRC = `
function parseTxns(raw) {
  const logPat = /<log\\b([^>]*)>([\\s\\S]*?)<\\/log>/g;
  const out = []; let m;
  while ((m = logPat.exec(raw)) !== null) {
    const attrs = m[1], body = m[2];
    const realm    = (attrs.match(/realm="([^"]*)"/)    || [])[1] || "";
    const at       = (attrs.match(/at="([^"]*)"/)        || [])[1] || "";
    const lifespan = (attrs.match(/lifespan="([^"]*)"/)  || [])[1] || "";
    const isTM = realm.includes("TransactionManager") || body.includes("<commit>") || body.includes("<abort>");
    if (!isTM) continue;
    const type = /<commit>/.test(body) ? "commit" : /<abort>/.test(body) ? "abort" : "unknown";
    const context = {};
    const ctxM = body.match(/<context>([\\s\\S]*?)<\\/context>/);
    if (ctxM) {
      let k = null, v = [];
      for (const line of ctxM[1].split("\\n")) {
        const kv = line.match(/^\\s{6}(\\S[^:]*?):\\s*(.*)/);
        if (kv) { if (k) context[k] = v.join("\\n").trim(); k = kv[1].trim(); v = [kv[2]]; }
        else if (k) v.push(line);
      }
      if (k) context[k] = v.join("\\n").trim();
    }
    const participants = [];
    for (const p of body.matchAll(/\\s+(prepare|prepareForAbort|commit|abort):\\s+(\\S+):(\\S+)\\s*(.*)/g)) {
      const [, phase, className, name, flagStr] = p;
      participants.push({ phase, className, name, flags: (flagStr||"").trim().split(/\\s+/).filter(Boolean) });
    }
    const profiler = [];
    const pms = [...body.matchAll(/<profiler>([\\s\\S]*?)<\\/profiler>/g)];
    const lp = pms[pms.length - 1];
    if (lp) {
      for (const p of lp[1].matchAll(/\\s*(prepare|commit|abort|end):\\s*(\\S+)(?::(\\S+))?\\s*\\[([^\\]]+)\\]/g)) {
        const [, phase, cn, name, timing] = p;
        const [self, cumulative] = timing.split("/").map(s => parseFloat(s));
        profiler.push({ phase, name: name || cn, self, cumulative });
      }
    }
    const txnName  = context["TXNNAME"] || context["API_NAME"] || "";
    const rc       = context["RC"] || "";
    const ss       = context["SS"] || "";
    const duration = lifespan ? parseInt(lifespan) : (context["DURATION"] ? parseInt(context["DURATION"]) : null);
    const allIds   = [...new Set([
      ...[...body.matchAll(/\\bid="([^"]+)"/g)].map(x => x[1]),
      ...[...body.matchAll(/\\b(?:custRef|refId|orgTxnId|msgId)="([^"]+)"/g)].map(x => x[1]),
    ])];
    out.push({ realm, at, lifespan, type, txnName, rc, ss, duration, context, participants, profiler, rawBody: body, allIds });
  }
  return out;
}
function detectSegments(text) {
  const parts = text.split(/^[=*-]{3,}.*[=*-]{3,}$/m);
  if (parts.length > 1) {
    const names = [...text.matchAll(/^[=*-]{3,}\\s*(.+?)\\s*[=*-]{3,}$/mg)].map(m => m[1].trim());
    const segs = [];
    parts.forEach((p, i) => { if (p.trim()) segs.push({ name: names[i-1] || "Segment " + (i+1), text: p }); });
    return segs;
  }
  const days = new Set();
  for (const m of text.matchAll(/<log\\b[^>]*at="(\\d{4}-\\d{2}-\\d{2})/g)) days.add(m[1]);
  if (days.size > 1) {
    const segs = [];
    [...days].sort().forEach(day => {
      const relevant = text.split(new RegExp(\`(?=<log\\\\b[^>]*at="\${day})\`)).filter(c => c.includes(\`at="\${day}\`)).join("");
      if (relevant.trim()) segs.push({ name: day, text: relevant });
    });
    return segs;
  }
  return [{ name: "All logs", text }];
}
self.onmessage = function(e) {
  const { type, text, segmentIndex } = e.data;
  if (type === "detect") {
    const segs = detectSegments(text); self._segs = segs;
    self.postMessage({ type: "segments", segments: segs.map((s, i) => ({ index: i, name: s.name, size: s.text.length })) });
    return;
  }
  if (type === "parse") {
    const segs = self._segs || [{ name: "All", text }];
    const seg  = segs[segmentIndex !== undefined ? segmentIndex : 0];
    const src  = seg ? seg.text : text;
    self.postMessage({ type: "progress", percent: 10, message: "Scanning blocks…" });
    try {
      const txns = parseTxns(src);
      self.postMessage({ type: "progress", percent: 95, message: \`Found \${txns.length} transactions\` });
      self.postMessage({ type: "done", transactions: txns });
    } catch (err) { self.postMessage({ type: "error", message: err.message }); }
  }
};`;
const mkWorker = () => new Worker(URL.createObjectURL(new Blob([WORKER_SRC], { type: "application/javascript" })));

async function decompressGzip(ab) {
  const ds = new DecompressionStream("gzip");
  const w = ds.writable.getWriter(), r = ds.readable.getReader();
  w.write(new Uint8Array(ab)); w.close();
  const chunks = []; let total = 0;
  const max = CONFIG.files.maxDecompressedMB * 1024 * 1024;
  for (;;) {
    const { done, value } = await r.read(); if (done) break;
    total += value.byteLength;
    if (total > max) throw new Error(`Decompressed file exceeds ${CONFIG.files.maxDecompressedMB} MB limit`);
    chunks.push(value);
  }
  const out = new Uint8Array(total); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(out);
}

// ─── DRAG RESIZE ─────────────────────────────────────────────────────────────
function useDragResize(init, min, max) {
  const [w, setW] = useState(init);
  const s = useRef({});
  const down = useCallback(e => {
    s.current = { on: true, x0: e.clientX, w0: w }; e.preventDefault();
    const mv = ev => { if (!s.current.on) return; setW(Math.min(max, Math.max(min, s.current.w0 + ev.clientX - s.current.x0))); };
    const up = () => { s.current.on = false; window.removeEventListener("mousemove", mv); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", mv); window.addEventListener("mouseup", up);
  }, [w, min, max]);
  return [w, down];
}

// ─── VIRTUAL LIST ─────────────────────────────────────────────────────────────
const ROW_H = 68;
function VirtualList({ items, renderItem, emptyText = "No results" }) {
  const ref = useRef(null);
  const [scroll, setScroll] = useState(0);
  const [h, setH] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(() => setH(ref.current.clientHeight));
    ro.observe(ref.current); setH(ref.current.clientHeight);
    return () => ro.disconnect();
  }, []);
  const start = Math.max(0, Math.floor(scroll / ROW_H) - 1);
  const end   = Math.min(items.length - 1, Math.ceil((scroll + h) / ROW_H) + 1);
  const vis = []; for (let i = start; i <= end; i++) vis.push(i);
  return (
    <div ref={ref} onScroll={e => setScroll(e.target.scrollTop)} className="flex-1 overflow-y-auto relative min-h-0">
      {items.length === 0
        ? <div className="flex flex-col items-center justify-center h-full gap-2 text-zinc-600">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <span className="text-xs font-mono">{emptyText}</span>
          </div>
        : <div style={{ height: items.length * ROW_H, position: "relative" }}>
            {vis.map(i => (
              <div key={i} style={{ position: "absolute", top: i * ROW_H, left: 0, right: 0, height: ROW_H }}>
                {renderItem(items[i], i)}
              </div>
            ))}
          </div>
      }
    </div>
  );
}

// ─── DESIGN SYSTEM PRIMITIVES ─────────────────────────────────────────────────

// Badge — strict monochrome base, semantic variants only for status
function Badge({ children, variant = "default", className = "" }) {
  const variants = {
    default: "bg-zinc-900 text-zinc-400 border-zinc-800",
    outline: "bg-transparent text-zinc-500 border-zinc-700",
    success: "bg-emerald-950 text-emerald-400 border-emerald-900",
    danger:  "bg-red-950 text-red-400 border-red-900",
    warning: "bg-amber-950 text-amber-400 border-amber-900",
    sky:     "bg-sky-950 text-sky-400 border-sky-900",
    violet:  "bg-violet-950 text-violet-400 border-violet-900",
    neutral: "bg-zinc-900 text-zinc-500 border-zinc-800",
  };
  return (
    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-medium border leading-none ${variants[variant] ?? variants.default} ${className}`}>
      {children}
    </span>
  );
}

// StatusDot — only colored for commit/abort
function StatusDot({ type }) {
  const cls =
    type === "commit" ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.5)]" :
    type === "abort"  ? "bg-red-400 shadow-[0_0_6px_rgba(248,113,113,0.5)]" :
    "bg-zinc-700";
  return <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${cls}`} />;
}

// Button — ghost, solid variants; pure zinc palette
function Btn({ children, onClick, variant = "ghost", size = "sm", active = false, className = "", disabled = false }) {
  const base = "inline-flex items-center gap-1.5 rounded-md font-medium border transition-all select-none cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed";
  const sizes = { xs: "text-[11px] px-2 py-1", sm: "text-xs px-2.5 py-1.5", md: "text-sm px-3 py-2" };
  const variants = {
    ghost: `bg-transparent border-zinc-800 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 hover:border-zinc-700 ${active ? "bg-zinc-900 text-zinc-100 border-zinc-700" : ""}`,
    solid: "bg-zinc-100 border-zinc-100 text-zinc-900 hover:bg-white hover:border-white",
    outline: "bg-transparent border-zinc-700 text-zinc-300 hover:bg-zinc-900 hover:border-zinc-600",
  };
  return (
    <button onClick={onClick} disabled={disabled} className={`${base} ${sizes[size] ?? sizes.sm} ${variants[variant] ?? variants.ghost} ${className}`}>
      {children}
    </button>
  );
}

// Input — minimal zinc styled
function Input({ value, onChange, placeholder, className = "", ...rest }) {
  return (
    <input
      value={value} onChange={onChange} placeholder={placeholder} {...rest}
      className={`w-full bg-transparent border border-zinc-800 rounded-md text-xs font-mono text-zinc-200 placeholder-zinc-600 px-3 py-1.5 outline-none focus:border-zinc-600 transition-colors ${className}`}
    />
  );
}

// Separator
const Sep = ({ vertical = false }) => vertical
  ? <div className="w-px self-stretch bg-zinc-800 shrink-0" />
  : <div className="h-px w-full bg-zinc-800" />;

// Section label
const SectionLabel = ({ children }) => (
  <p className="text-[10px] font-semibold tracking-widest uppercase text-zinc-600">{children}</p>
);

// Tab bar
function Tabs({ tabs, active, onChange }) {
  return (
    <div className="flex border-b border-zinc-800 bg-zinc-950 shrink-0">
      {tabs.map(t => (
        <button key={t.id} onClick={() => onChange(t.id)}
          className={`px-4 py-2.5 text-[11px] font-medium transition-colors border-b-2 flex items-center gap-1.5 shrink-0
            ${active === t.id ? "border-zinc-100 text-zinc-100" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}>
          {t.label}
          {t.count != null && (
            <span className={`font-mono text-[10px] ${active === t.id ? "text-zinc-400" : "text-zinc-700"}`}>{t.count}</span>
          )}
        </button>
      ))}
    </div>
  );
}

// ─── UPLOAD SCREEN ───────────────────────────────────────────────────────────
function UploadScreen({ onParse }) {
  const [drag, setDrag]       = useState(false);
  const [paste, setPaste]     = useState("");
  const [error, setError]     = useState("");
  const [phase, setPhase]     = useState("idle"); // idle | loading | segments
  const [progress, setProg]   = useState(0);
  const [msg, setMsg]         = useState("");
  const [segments, setSegs]   = useState([]);
  const [fileName, setFName]  = useState("");
  const fileRef  = useRef(null);
  const wRef     = useRef(null);
  const textRef  = useRef("");

  const cancel = () => { wRef.current?.terminate(); wRef.current = null; setPhase("idle"); };

  const startWorker = (text, segIdx) => {
    const w = mkWorker(); wRef.current = w;
    w.onmessage = e => {
      const d = e.data;
      if (d.type === "segments") {
        if (d.segments.length > 1) { setSegs(d.segments); setPhase("segments"); }
        else { setMsg("Parsing…"); w.postMessage({ type: "parse", segmentIndex: 0 }); }
        return;
      }
      if (d.type === "progress") { setProg(d.percent); setMsg(d.message); }
      if (d.type === "done") {
        w.terminate(); wRef.current = null; setPhase("idle");
        if (!d.transactions.length) { setError("No TransactionManager entries found."); return; }
        onParse(d.transactions);
      }
      if (d.type === "error") { w.terminate(); wRef.current = null; setPhase("idle"); setError(d.message); }
    };
    if (segIdx !== undefined) w.postMessage({ type: "parse", text, segmentIndex: segIdx });
    else w.postMessage({ type: "detect", text });
  };

  const handleFile = async f => {
    if (!f) return;
    if (f.size > CONFIG.files.maxFileSizeMB * 1024 * 1024) {
      setError(`File too large (${fmtSize(f.size)}). Max ${CONFIG.files.maxFileSizeMB} MB`); return;
    }
    setError(""); setPhase("loading"); setProg(5); setFName(f.name);
    try {
      const gz = f.name.endsWith(".gz") || f.name.endsWith(".gzip");
      if (gz) {
        setMsg("Decompressing…"); const ab = await f.arrayBuffer(); setProg(25);
        const t = await decompressGzip(ab); textRef.current = t; setProg(35); setMsg("Detecting segments…"); startWorker(t);
      } else {
        setMsg("Reading…"); const t = await f.text(); textRef.current = t; setProg(20); setMsg("Detecting segments…"); startWorker(t);
      }
    } catch (e) { setPhase("idle"); setError(e.message); }
  };

  const handlePaste = () => {
    if (!paste.trim()) { setError("Nothing to parse."); return; }
    setError(""); setPhase("loading"); setProg(10); setFName("paste"); setMsg("Parsing…");
    textRef.current = paste; startWorker(paste, 0);
  };

  // Loading
  if (phase === "loading") return (
    <div className="flex-1 flex flex-col items-center justify-center gap-8">
      <div className="relative w-16 h-16">
        <svg className="w-16 h-16 -rotate-90" viewBox="0 0 64 64">
          <circle cx="32" cy="32" r="28" fill="none" stroke="#27272a" strokeWidth="2"/>
          <circle cx="32" cy="32" r="28" fill="none" stroke="#d4d4d8" strokeWidth="2"
            strokeDasharray={`${progress * 1.759} 175.9`} strokeLinecap="round"
            style={{ transition: "stroke-dasharray 0.4s ease" }}/>
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-[11px] font-mono text-zinc-400">{progress}%</span>
      </div>
      <div className="text-center space-y-1.5">
        <p className="text-sm font-semibold text-zinc-200 font-mono truncate max-w-xs">{fileName}</p>
        <p className="text-xs text-zinc-500">{msg}</p>
      </div>
      <Btn onClick={cancel} variant="ghost" size="xs">Cancel</Btn>
    </div>
  );

  // Segment picker
  if (phase === "segments") return (
    <div className="flex-1 flex items-center justify-center p-10">
      <div className="w-full max-w-sm space-y-4 animate-in">
        <div className="space-y-1">
          <p className="text-[11px] font-mono text-zinc-600">{fileName}</p>
          <h2 className="text-base font-semibold text-zinc-100">{segments.length} log segments detected</h2>
          <p className="text-xs text-zinc-500">Select a segment to parse, or combine all.</p>
        </div>
        <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
          {segments.map((s, i) => (
            <button key={i} onClick={() => { setPhase("loading"); setProg(20); setMsg("Parsing…"); startWorker(textRef.current, i); }}
              className="w-full flex justify-between items-center px-3 py-2.5 bg-zinc-900 border border-zinc-800 rounded-lg hover:border-zinc-700 hover:bg-zinc-800/80 transition-colors text-left">
              <span className="text-sm font-mono text-zinc-200">{s.name}</span>
              <span className="text-xs font-mono text-zinc-600">{fmtSize(s.size)}</span>
            </button>
          ))}
        </div>
        <Btn onClick={() => { setPhase("loading"); setProg(20); setMsg("Parsing all…"); startWorker(textRef.current); }}
          variant="outline" className="w-full justify-center">
          Parse all segments together
        </Btn>
      </div>
    </div>
  );

  // Default
  return (
    <div className="flex-1 flex items-center justify-center p-10"
      onDrop={e => { e.preventDefault(); setDrag(false); handleFile(e.dataTransfer.files[0]); }}
      onDragOver={e => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}>

      <div className="w-full max-w-[420px] space-y-3 animate-in">

        {/* Wordmark */}
        <div className="flex items-center gap-2.5 mb-7">
          <div className="w-7 h-7 rounded-lg bg-zinc-100 flex items-center justify-center shrink-0">
            <svg className="w-3.5 h-3.5 text-zinc-900" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" viewBox="0 0 24 24">
              <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
            </svg>
          </div>
          <div>
            <p className="text-sm font-semibold text-zinc-100 leading-none">jPOS Inspector</p>
            <p className="text-[11px] text-zinc-600 mt-0.5">TransactionManager log viewer</p>
          </div>
        </div>

        {/* Drop zone */}
        <button onClick={() => fileRef.current?.click()}
          className={`w-full border-2 border-dashed rounded-xl px-8 py-10 flex flex-col items-center gap-3 transition-all cursor-pointer
            ${drag ? "border-zinc-400 bg-zinc-900" : "border-zinc-800 hover:border-zinc-700 bg-zinc-950 hover:bg-zinc-900/50"}`}>
          <div className={`w-10 h-10 rounded-full border flex items-center justify-center transition-colors ${drag ? "border-zinc-300" : "border-zinc-700"}`}>
            <svg className={`w-5 h-5 transition-colors ${drag ? "text-zinc-200" : "text-zinc-600"}`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" viewBox="0 0 24 24">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
            </svg>
          </div>
          <div className="text-center">
            <p className={`text-sm font-medium transition-colors ${drag ? "text-zinc-100" : "text-zinc-300"}`}>
              {drag ? "Release to load" : "Drop your log file here"}
            </p>
            <p className="text-xs text-zinc-600 mt-1 font-mono">
              .log &nbsp;·&nbsp; .log.gz &nbsp;·&nbsp; up to {CONFIG.files.maxFileSizeMB} MB
            </p>
          </div>
        </button>
        <input ref={fileRef} type="file" accept=".log,.gz,.gzip,.txt,.xml" className="hidden" onChange={e => handleFile(e.target.files[0])} />

        {/* Divider */}
        <div className="flex items-center gap-3 py-1">
          <Sep /><span className="text-[11px] text-zinc-700 shrink-0">or paste XML</span><Sep />
        </div>

        {/* Paste */}
        <textarea value={paste} onChange={e => { setPaste(e.target.value); setError(""); }}
          placeholder={"<log realm=\"org.jpos.transaction.TransactionManager\" …>\n  <commit>…</commit>\n</log>"}
          className="w-full h-24 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2.5 text-xs font-mono text-zinc-300 placeholder-zinc-700 outline-none focus:border-zinc-700 resize-none transition-colors"
        />

        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 bg-red-950/60 border border-red-900 rounded-lg">
            <svg className="w-3.5 h-3.5 text-red-400 mt-0.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
              <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
            </svg>
            <p className="text-xs text-red-400">{error}</p>
          </div>
        )}

        <Btn onClick={paste.trim() ? handlePaste : () => fileRef.current?.click()} variant="solid" size="md" className="w-full justify-center">
          {paste.trim() ? "Parse pasted content →" : "Browse files →"}
        </Btn>
      </div>

      {/* Drag overlay */}
      {drag && (
        <div className="fixed inset-3 bg-zinc-950/90 backdrop-blur-sm flex items-center justify-center z-50 pointer-events-none border-2 border-dashed border-zinc-400 rounded-2xl">
          <div className="text-center">
            <div className="w-12 h-12 rounded-full border border-zinc-400 flex items-center justify-center mx-auto mb-3">
              <svg className="w-6 h-6 text-zinc-200" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
              </svg>
            </div>
            <p className="text-sm font-medium text-zinc-200">Drop to load</p>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── FILTER SIDEBAR ───────────────────────────────────────────────────────────
function Sidebar({ txns, filter, setFilter, typeFilter, setTypeFilter, rcFilter, setRcFilter, hideUnknown, setHideUnknown, ssFilter, setSsFilter, minDur, setMinDur, maxDur, setMaxDur, filtered, onSelect }) {
  const allSS   = [...new Set(txns.map(t => t.ss).filter(Boolean))];
  const hasUnk  = txns.some(t => t.type === "unknown");
  const active  = [typeFilter !== "all", rcFilter, ssFilter, minDur || maxDur, hideUnknown].filter(Boolean).length;
  const reset   = () => { setTypeFilter("all"); setRcFilter(""); setSsFilter(""); setMinDur(""); setMaxDur(""); setHideUnknown(false); onSelect(0); };

  const NavItem = ({ label, active: a, onClick, dot }) => (
    <button onClick={onClick}
      className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs transition-colors text-left
        ${a ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:text-zinc-300 hover:bg-zinc-900"}`}>
      {dot && <StatusDot type={dot} />}
      <span className="flex-1">{label}</span>
      {a && (
        <svg className="w-3 h-3 text-zinc-400 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
          <path d="M20 6 9 17l-5-5"/>
        </svg>
      )}
    </button>
  );

  return (
    <div className="flex flex-col h-full bg-zinc-950 border-r border-zinc-800 overflow-hidden">

      {/* Search */}
      <div className="p-3 border-b border-zinc-800">
        <div className="relative mb-2">
          <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3 h-3 text-zinc-600" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
          </svg>
          <Input value={filter} onChange={e => { setFilter(e.target.value); onSelect(0); }} placeholder="Search transactions…" className="pl-7 pr-7" />
          {filter && (
            <button onClick={() => { setFilter(""); onSelect(0); }} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-600 hover:text-zinc-300 transition-colors">
              <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          )}
        </div>
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-mono text-zinc-700">{filtered.length} / {txns.length}</span>
          {active > 0 && (
            <button onClick={reset} className="text-[10px] text-zinc-500 hover:text-zinc-200 transition-colors">
              Clear {active} filter{active > 1 ? "s" : ""}
            </button>
          )}
        </div>
      </div>

      {/* Filter sections */}
      <div className="flex-1 overflow-y-auto p-3 space-y-5">

        <div className="space-y-1">
          <SectionLabel>Status</SectionLabel>
          <div className="space-y-0.5 mt-2">
            <NavItem label="All types"  active={typeFilter === "all"}    onClick={() => { setTypeFilter("all"); onSelect(0); }} />
            <NavItem label="Commit"     active={typeFilter === "commit"} onClick={() => { setTypeFilter("commit"); onSelect(0); }} dot="commit" />
            <NavItem label="Abort"      active={typeFilter === "abort"}  onClick={() => { setTypeFilter("abort"); onSelect(0); }}  dot="abort" />
            {hasUnk && <NavItem label="Hide unknown" active={hideUnknown} onClick={() => { setHideUnknown(h => !h); onSelect(0); }} />}
          </div>
        </div>

        <Sep />

        <div className="space-y-1">
          <SectionLabel>Result Code</SectionLabel>
          <div className="space-y-0.5 mt-2">
            <NavItem label="Any"     active={rcFilter === ""}     onClick={() => { setRcFilter(""); onSelect(0); }} />
            <NavItem label="Success" active={rcFilter === "0000"} onClick={() => { setRcFilter("0000"); onSelect(0); }} dot="commit" />
            <NavItem label="Error"   active={rcFilter === "error"} onClick={() => { setRcFilter("error"); onSelect(0); }} dot="abort" />
          </div>
        </div>

        {allSS.length > 0 && (
          <>
            <Sep />
            <div className="space-y-2">
              <SectionLabel>Source System</SectionLabel>
              <select value={ssFilter} onChange={e => { setSsFilter(e.target.value); onSelect(0); }}
                className="w-full bg-zinc-900 border border-zinc-800 rounded-md text-xs font-mono text-zinc-300 px-2.5 py-1.5 outline-none focus:border-zinc-600 transition-colors">
                <option value="">Any</option>
                {allSS.map(ss => <option key={ss} value={ss}>{ss}</option>)}
              </select>
            </div>
          </>
        )}

        <Sep />

        <div className="space-y-2">
          <SectionLabel>Duration</SectionLabel>
          <div className="grid grid-cols-2 gap-1">
            {[["< 1s", "", "1000"], ["> 1s", "1000", ""], ["> 5s", "5000", ""], ["> 30s", "30000", ""]].map(([l, mn, mx]) => {
              const a = minDur === mn && maxDur === mx && (mn || mx);
              return (
                <button key={l} onClick={() => { setMinDur(mn); setMaxDur(mx); onSelect(0); }}
                  className={`px-2 py-1.5 rounded-md text-[11px] font-mono border transition-colors
                    ${a ? "bg-zinc-800 border-zinc-700 text-zinc-100" : "bg-transparent border-zinc-800 text-zinc-600 hover:border-zinc-700 hover:text-zinc-300"}`}>
                  {l}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-1.5">
            <Input value={minDur} onChange={e => { setMinDur(e.target.value); onSelect(0); }} placeholder="Min ms" />
            <span className="text-zinc-700 text-xs shrink-0">—</span>
            <Input value={maxDur} onChange={e => { setMaxDur(e.target.value); onSelect(0); }} placeholder="Max ms" />
          </div>
        </div>

      </div>
    </div>
  );
}

// ─── STAT STRIP ───────────────────────────────────────────────────────────────
function StatStrip({ txns }) {
  const commits = txns.filter(t => t.type === "commit").length;
  const aborts  = txns.filter(t => t.type === "abort").length;
  const ok      = txns.filter(t => rcOk(t.rc)).length;
  const durs    = txns.filter(t => t.duration != null).map(t => t.duration);
  const avg     = durs.length ? durs.reduce((a, b) => a + b, 0) / durs.length : null;
  const peak    = durs.length ? Math.max(...durs) : null;
  const v       = durVariant;

  const stats = [
    { label: "Total",  value: txns.length, cls: "text-zinc-100" },
    { label: "Commit", value: commits,      cls: "text-emerald-400" },
    { label: "Abort",  value: aborts,       cls: aborts > 0 ? "text-red-400" : "text-zinc-700" },
    { label: "OK RC",  value: ok,           cls: "text-emerald-400" },
    avg  != null && { label: "Avg",  value: fmtMs(avg),  cls: v(avg) === "danger" ? "text-red-400" : v(avg) === "warning" ? "text-amber-400" : "text-emerald-400", mono: true },
    peak != null && { label: "Peak", value: fmtMs(peak), cls: v(peak) === "danger" ? "text-red-400" : v(peak) === "warning" ? "text-amber-400" : "text-emerald-400", mono: true },
  ].filter(Boolean);

  return (
    <div className="flex shrink-0 border-b border-zinc-800">
      {stats.map((s, i) => (
        <div key={s.label} className={`flex-1 px-3 py-2.5 ${i < stats.length - 1 ? "border-r border-zinc-800" : ""}`}>
          <p className="text-[9px] font-medium tracking-widest uppercase text-zinc-600 mb-0.5">{s.label}</p>
          <p className={`text-sm font-bold leading-none ${s.cls} ${s.mono ? "font-mono" : ""}`}>{s.value}</p>
        </div>
      ))}
    </div>
  );
}

// ─── TRANSACTION ROW ─────────────────────────────────────────────────────────
function TxnRow({ txn, selected, onClick, highlight }) {
  const name    = shortName(txn);
  const matchId = highlight ? txn.allIds.find(id => id.toLowerCase().includes(highlight.toLowerCase())) : null;
  const dv      = durVariant(txn.duration);

  return (
    <button onClick={onClick}
      className={`w-full h-[68px] px-4 flex items-center gap-3 text-left border-b border-zinc-800/60 transition-colors relative
        ${selected ? "bg-zinc-800/50" : "hover:bg-zinc-900/40"}`}>
      {/* Left accent bar */}
      <div className={`absolute left-0 top-0 bottom-0 w-0.5 transition-colors ${selected ? "bg-zinc-300" : "bg-transparent"}`} />
      <StatusDot type={txn.type} />
      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex items-center gap-2">
          <span className={`text-[13px] font-medium truncate flex-1 tracking-tight leading-none ${selected ? "text-zinc-100" : "text-zinc-300"}`}>{name}</span>
          {txn.rc && <Badge variant={rcOk(txn.rc) ? "success" : "danger"} className="shrink-0">RC {txn.rc}</Badge>}
        </div>
        <div className="flex items-center gap-2">
          {txn.duration != null && (
            <span className={`text-[11px] font-mono font-semibold shrink-0 ${dv === "danger" ? "text-red-400" : dv === "warning" ? "text-amber-400" : "text-emerald-400"}`}>
              {fmtMs(txn.duration)}
            </span>
          )}
          {txn.ss && <span className="text-[11px] font-mono text-zinc-600 truncate">{txn.ss}</span>}
          {matchId && <span className="text-[10px] font-mono text-amber-500/80 truncate flex-1">↳ {matchId}</span>}
          {!matchId && txn.at && (
            <span className="text-[10px] font-mono text-zinc-700 ml-auto shrink-0 tabular-nums">{txn.at.slice(0, 19).replace("T", " ")}</span>
          )}
        </div>
      </div>
    </button>
  );
}

// ─── DETAIL PANEL ─────────────────────────────────────────────────────────────
function Detail({ txn }) {
  const [tab, setTab]       = useState("flow");
  const [exp, setExp]       = useState({});
  const [copied, setCopied] = useState(false);

  const prepares   = txn.participants.filter(p => p.phase === "prepare");
  const prepAborts = txn.participants.filter(p => p.phase === "prepareForAbort");
  const commits    = txn.participants.filter(p => p.phase === "commit");
  const aborts     = txn.participants.filter(p => p.phase === "abort");

  const IMP = CONFIG.importantContextKeys;
  const ctxEntries = useMemo(() =>
    Object.entries(txn.context).sort(([a], [b]) => {
      const ai = IMP.indexOf(a), bi = IMP.indexOf(b);
      if (ai >= 0 && bi >= 0) return ai - bi;
      if (ai >= 0) return -1; if (bi >= 0) return 1;
      return a.localeCompare(b);
    }), [txn]);

  const maxT     = txn.profiler.length ? Math.max(...txn.profiler.map(p => p.cumulative)) : 1;
  const fullLog  = `<log realm="${txn.realm}" at="${txn.at}"${txn.lifespan ? ` lifespan="${txn.lifespan}"` : ""}>${txn.rawBody}</log>`;
  const doCopy   = () => { navigator.clipboard?.writeText(fullLog); setCopied(true); setTimeout(() => setCopied(false), 2000); };
  const doSave   = () => { const u = URL.createObjectURL(new Blob([fullLog], { type: "text/plain" })); const a = document.createElement("a"); a.href = u; a.download = `jpos_${(txn.txnName || "txn").replace(/[^a-zA-Z0-9._-]/g, "_")}.log`; a.click(); URL.revokeObjectURL(u); };

  const flagCls = f => ({
    PREPARED:   "text-sky-400 bg-sky-950 border-sky-900",
    NO_JOIN:    "text-zinc-600 bg-transparent border-zinc-800",
    READONLY:   "text-violet-400 bg-violet-950 border-violet-900",
    ABORTED:    "text-red-400 bg-red-950 border-red-900",
  }[f] ?? "text-amber-400 bg-amber-950 border-amber-900");

  const PhaseGroup = ({ items, label, barCls }) => {
    if (!items.length) return null;
    return (
      <div>
        <div className="flex items-center gap-2 px-4 py-2 border-b border-zinc-800 bg-zinc-900/30 sticky top-0 z-10">
          <div className={`w-0.5 h-3.5 rounded-full shrink-0 ${barCls}`} />
          <span className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500">{label}</span>
          <span className="text-[10px] font-mono text-zinc-700 ml-auto">{items.length}</span>
        </div>
        {items.map((p, i) => (
          <div key={i} className="flex items-center gap-3 px-4 py-2.5 border-b border-zinc-800/40 hover:bg-zinc-900/20 transition-colors">
            <span className="text-[10px] font-mono text-zinc-700 w-5 text-right shrink-0">{i + 1}</span>
            <div className="flex-1 min-w-0">
              <p className="text-[12px] font-mono font-medium text-zinc-200 truncate">{p.name}</p>
              <p className="text-[10px] text-zinc-600 truncate">{p.className}</p>
            </div>
            <div className="flex gap-1 flex-wrap justify-end shrink-0 max-w-[45%]">
              {p.flags.map(f => (
                <span key={f} className={`text-[9px] font-mono px-1.5 py-0.5 rounded border font-medium ${flagCls(f)}`}>{f}</span>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  };

  const dv = durVariant(txn.duration);

  return (
    <div className="flex flex-col h-full overflow-hidden">

      {/* Header */}
      <div className="px-5 py-4 border-b border-zinc-800 shrink-0 space-y-3 bg-zinc-950">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={txn.type === "commit" ? "success" : txn.type === "abort" ? "danger" : "neutral"} className="uppercase tracking-wide">
            <StatusDot type={txn.type} />
            {txn.type}
          </Badge>
          {txn.rc && <Badge variant={rcOk(txn.rc) ? "success" : "danger"}>RC {txn.rc}</Badge>}
          {txn.duration != null && <Badge variant={dv}>{fmtMs(txn.duration)}</Badge>}
          {txn.ss && <Badge variant="outline">{txn.ss}</Badge>}
        </div>

        <div>
          <h2 className="text-sm font-semibold text-zinc-100 leading-snug tracking-tight">
            {txn.txnName || txn.realm || "Unknown Transaction"}
          </h2>
          {txn.at && <p className="text-[11px] font-mono text-zinc-500 mt-0.5">{txn.at}</p>}
        </div>

        {txn.allIds.length > 0 && (
          <div className="space-y-1.5">
            <SectionLabel>Identifiers — click to copy</SectionLabel>
            <div className="flex flex-wrap gap-1.5 mt-1">
              {txn.allIds.map(id => (
                <button key={id} onClick={() => navigator.clipboard?.writeText(id)}
                  className="text-[10px] font-mono text-amber-400/70 bg-amber-950/40 border border-amber-900/50 rounded px-2 py-1 hover:text-amber-300 hover:bg-amber-950 hover:border-amber-800 transition-colors">
                  {id}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex gap-5 pt-1">
          {[["PREPARE", prepares.length, "text-sky-400"], ["COMMIT", commits.length, "text-emerald-400"], ["ABORT", aborts.length, aborts.length ? "text-red-400" : "text-zinc-700"], ["NO_JOIN", txn.participants.filter(p => p.flags.includes("NO_JOIN")).length, "text-zinc-600"]].map(([l, v, c]) => (
            <div key={l}>
              <p className={`text-base font-bold font-mono leading-none ${c}`}>{v}</p>
              <p className="text-[9px] text-zinc-700 uppercase tracking-widest mt-0.5">{l}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Tabs */}
      <Tabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: "flow",    label: "Flow",    count: txn.participants.length },
          { id: "timings", label: "Timings", count: txn.profiler.length },
          { id: "context", label: "Context", count: ctxEntries.length },
          { id: "raw",     label: "Raw" },
        ]}
      />

      {/* Tab content */}
      <div className="flex-1 overflow-y-auto min-h-0 bg-zinc-950">

        {tab === "flow" && (
          <div>
            <PhaseGroup items={prepares}   label="Prepare"            barCls="bg-sky-400" />
            <PhaseGroup items={prepAborts} label="Prepare for Abort"  barCls="bg-amber-400" />
            <PhaseGroup items={commits}    label="Commit"             barCls="bg-emerald-400" />
            <PhaseGroup items={aborts}     label="Abort"              barCls="bg-red-400" />
            {!txn.participants.length && <p className="p-10 text-center text-xs text-zinc-600">No participants recorded</p>}
          </div>
        )}

        {tab === "timings" && (
          <div>
            {!txn.profiler.length && <p className="p-10 text-center text-xs text-zinc-600">No profiler data</p>}
            {txn.profiler.map((e, i) => {
              const sp  = Math.min(100, (e.self / maxT) * 100);
              const cp  = Math.min(100, (e.cumulative / maxT) * 100);
              const dv2 = durVariant(e.self);
              const barCls = dv2 === "danger" ? "bg-red-400" : dv2 === "warning" ? "bg-amber-400" : "bg-emerald-400";
              const txtCls = dv2 === "danger" ? "text-red-400" : dv2 === "warning" ? "text-amber-400" : "text-emerald-400";
              return (
                <div key={i} className="px-4 py-3 border-b border-zinc-800/50 hover:bg-zinc-900/20 transition-colors">
                  <div className="flex items-center gap-3 mb-2">
                    <span className="text-[10px] font-mono text-zinc-600 w-14 shrink-0">{e.phase}</span>
                    <span className="text-[11px] font-mono text-zinc-300 flex-1 truncate">{e.name}</span>
                    <span className={`text-[11px] font-mono font-bold shrink-0 ${txtCls}`}>{fmtMs(e.self)}</span>
                    <span className="text-[10px] font-mono text-zinc-600 shrink-0">/ {fmtMs(e.cumulative)}</span>
                  </div>
                  <div className="h-0.5 bg-zinc-800 rounded-full ml-[68px] relative overflow-hidden">
                    <div className="absolute inset-y-0 left-0 bg-zinc-700/50 rounded-full transition-all" style={{ width: `${cp}%` }} />
                    <div className={`absolute inset-y-0 left-0 rounded-full opacity-90 ${barCls} transition-all`} style={{ width: `${sp}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {tab === "context" && (
          <div>
            {ctxEntries.map(([k, v]) => {
              const imp  = IMP.includes(k);
              const long = v.length > 120;
              const open = exp[k];
              return (
                <div key={k} className={`flex gap-3 px-4 py-2 border-b border-zinc-800/40 items-start group transition-colors ${imp ? "bg-zinc-900/20" : ""}`}>
                  <span className={`text-[11px] font-mono w-48 shrink-0 pt-px truncate leading-relaxed ${imp ? "text-zinc-200 font-medium" : "text-zinc-500"}`}>{k}</span>
                  <span onClick={() => long && setExp(e => ({ ...e, [k]: !e[k] }))}
                    className={`text-[11px] font-mono flex-1 text-zinc-400 leading-relaxed break-all ${long ? "cursor-pointer" : ""} ${open ? "whitespace-pre-wrap" : "line-clamp-1"}`}>
                    {long && !open ? v.slice(0, 120) + " …" : v}
                  </span>
                  {long && (
                    <button onClick={() => setExp(e => ({ ...e, [k]: !e[k] }))} className="shrink-0 text-zinc-700 hover:text-zinc-400 pt-0.5 transition-colors">
                      <svg className={`w-3 h-3 transition-transform ${open ? "rotate-180" : ""}`} fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
                        <path d="m6 9 6 6 6-6"/>
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tab === "raw" && (
          <div className="flex flex-col h-full">
            <div className="flex items-center gap-2 px-4 py-2 border-b border-zinc-800 shrink-0">
              <span className="text-[11px] font-mono text-zinc-600 flex-1">{fullLog.length.toLocaleString()} chars</span>
              <button onClick={doCopy}
                className={`flex items-center gap-1.5 px-2.5 py-1 text-[11px] border rounded-md transition-colors
                  ${copied ? "bg-emerald-950 border-emerald-900 text-emerald-400" : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700"}`}>
                {copied
                  ? <><svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>Copied</>
                  : <><svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy</>}
              </button>
              <button onClick={doSave}
                className="flex items-center gap-1.5 px-2.5 py-1 text-[11px] bg-zinc-900 border border-zinc-800 rounded-md text-zinc-400 hover:text-zinc-200 hover:border-zinc-700 transition-colors">
                <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
                </svg>
                Download
              </button>
            </div>
            <pre className="flex-1 overflow-auto p-4 font-mono text-[11px] text-zinc-500 leading-relaxed whitespace-pre-wrap break-all">{fullLog}</pre>
          </div>
        )}

      </div>
    </div>
  );
}

// ─── ROOT APP ─────────────────────────────────────────────────────────────────
export default function App() {
  const [txns,        setTxns]       = useState(null);
  const [sel,         setSel]        = useState(0);
  const [filter,      setFilter]     = useState("");
  const [typeFilter,  setTypeFilter] = useState("all");
  const [rcFilter,    setRcFilter]   = useState("");
  const [hideUnknown, setHideUnk]    = useState(false);
  const [ssFilter,    setSsFilter]   = useState("");
  const [minDur,      setMinDur]     = useState("");
  const [maxDur,      setMaxDur]     = useState("");
  const [showSidebar, setShowSidebar]= useState(true);
  const [listW, listDrag]            = useDragResize(CONFIG.layout.listDefaultWidth, CONFIG.layout.listMinWidth, CONFIG.layout.listMaxWidth);

  // Inject global CSS
  useEffect(() => {
    const el = document.createElement("style");
    el.textContent = GLOBAL_CSS;
    document.head.appendChild(el);
    return () => document.head.removeChild(el);
  }, []);

  const filtered = useMemo(() => {
    if (!txns) return [];
    return txns.filter(t => {
      if (typeFilter !== "all" && t.type !== typeFilter) return false;
      if (hideUnknown && t.type === "unknown") return false;
      if (rcFilter === "0000" && !rcOk(t.rc)) return false;
      if (rcFilter === "error" && rcOk(t.rc)) return false;
      if (ssFilter && t.ss !== ssFilter) return false;
      if (minDur && (t.duration == null || t.duration < parseInt(minDur))) return false;
      if (maxDur && (t.duration == null || t.duration > parseInt(maxDur))) return false;
      if (filter) {
        const q = filter.toLowerCase();
        return t.txnName.toLowerCase().includes(q) || t.rc.includes(q) || t.ss.toLowerCase().includes(q) ||
          t.allIds.some(id => id.toLowerCase().includes(q)) || t.rawBody.toLowerCase().includes(q);
      }
      return true;
    });
  }, [txns, filter, typeFilter, rcFilter, hideUnknown, ssFilter, minDur, maxDur]);

  const selTxn = filtered[sel] || null;
  const handleParse = t => { setTxns(t); setSel(0); setFilter(""); setTypeFilter("all"); setRcFilter(""); setHideUnk(false); setSsFilter(""); setMinDur(""); setMaxDur(""); };
  const sProps = { txns: txns || [], filter, setFilter, typeFilter, setTypeFilter, rcFilter, setRcFilter, hideUnknown, setHideUnknown: setHideUnk, ssFilter, setSsFilter, minDur, setMinDur, maxDur, setMaxDur, filtered, onSelect: setSel };

  return (
    <div className="flex flex-col h-screen overflow-hidden bg-zinc-950 text-zinc-100">

      {/* Top bar */}
      <header className="h-10 flex items-center px-4 gap-3 border-b border-zinc-800 bg-zinc-950 shrink-0">
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-5 h-5 rounded bg-zinc-100 flex items-center justify-center">
            <svg className="w-3 h-3 text-zinc-900" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" viewBox="0 0 24 24">
              <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
            </svg>
          </div>
          <span className="text-xs font-semibold text-zinc-100 tracking-tight">jPOS Inspector</span>
        </div>

        {txns && (
          <>
            <Sep vertical />
            <div className="flex items-center gap-1.5">
              <Badge variant="default">{txns.length} txns</Badge>
              <Badge variant="success">{txns.filter(t => t.type === "commit").length} commit</Badge>
              {txns.filter(t => t.type === "abort").length > 0 && (
                <Badge variant="danger">{txns.filter(t => t.type === "abort").length} abort</Badge>
              )}
            </div>
          </>
        )}

        <div className="ml-auto flex items-center gap-2">
          {txns && (
            <>
              <Btn onClick={() => setShowSidebar(s => !s)} variant="ghost" size="xs" active={showSidebar}>
                <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24">
                  <line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="14" y2="12"/><line x1="4" y1="18" x2="18" y2="18"/>
                </svg>
                Filters
              </Btn>
              <Sep vertical />
              <Btn onClick={() => setTxns(null)} variant="ghost" size="xs">
                <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" viewBox="0 0 24 24">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
                </svg>
                Load file
              </Btn>
            </>
          )}
        </div>
      </header>

      {/* Body */}
      {!txns
        ? <UploadScreen onParse={handleParse} />
        : (
          <div className="flex flex-1 overflow-hidden min-h-0">

            {/* Filter sidebar */}
            {showSidebar && <div className="w-52 shrink-0 flex flex-col overflow-hidden"><Sidebar {...sProps} /></div>}

            {/* Transaction list */}
            <div className="shrink-0 flex flex-col overflow-hidden border-r border-zinc-800" style={{ width: listW }}>
              <StatStrip txns={txns} />
              <VirtualList items={filtered} emptyText="No matching transactions" renderItem={(t, i) => (
                <TxnRow txn={t} selected={sel === i} onClick={() => setSel(i)} highlight={filter} />
              )} />
            </div>

            {/* Resize handle */}
            <div onMouseDown={listDrag}
              className="w-px bg-zinc-800 cursor-col-resize hover:bg-zinc-500 active:bg-zinc-400 transition-colors shrink-0 relative before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:content-['']"
            />

            {/* Detail panel */}
            <div className="flex-1 min-w-0 overflow-hidden">
              {selTxn
                ? <Detail key={`${sel}-${filter}`} txn={selTxn} />
                : (
                  <div className="flex flex-col items-center justify-center h-full gap-2.5 text-zinc-700">
                    <div className="w-9 h-9 rounded-xl border border-zinc-800 flex items-center justify-center">
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" viewBox="0 0 24 24">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
                      </svg>
                    </div>
                    <p className="text-xs">Select a transaction to inspect</p>
                  </div>
                )
              }
            </div>

          </div>
        )
      }
    </div>
  );
}