import { useState, useCallback, useMemo, useEffect, useRef } from "react";

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║  CONFIG — edit anything here to customise the app                      ║
// ╚══════════════════════════════════════════════════════════════════════════╝
const CONFIG = {
  colors: {
    bg:       "#000000",
    surface:  "#0a0a0a",
    elevated: "#111111",
    border:   "#1f1f1f",
    borderHi: "#2e2e2e",
    text:     "#ededed",
    textDim:  "#8a8a8a",
    textMute: "#3d3d3d",
    green:    "#4ade80",
    yellow:   "#fcd34d",
    orange:   "#fb923c",
    red:      "#f87171",
    blue:     "#60a5fa",
    purple:   "#c084fc",
  },
  font: "'Geist Mono','Fira Code','Cascadia Code',monospace",
  layout: {
    overviewDefaultWidth: 260,
    overviewMinWidth:     180,
    overviewMaxWidth:     480,
    listDefaultWidth:     280,
    listMinWidth:         200,
    listMaxWidth:         520,
    showOverviewDefault:  false,
  },
  timing: {
    slow:   1000,   // ms → red
    medium: 100,    // ms → yellow
  },
  files: {
    maxFileSizeMB:      500,   // reject files larger than this (MB)
    maxDecompressedMB: 1200,   // reject decompressed content larger than this (MB)
  },
  importantContextKeys: [
    "TXNNAME","RC","SS","UPI_INSTITUTION","UPI_TRANLOG",
    "SWITCH","DURATION","REQUEST_START_TIME","API_NAME",
  ],
};

const CFG  = CONFIG;
const C    = CONFIG.colors;
const FONT = CONFIG.font;

// ─── Global CSS ───────────────────────────────────────────────────────────────
const GLOBAL_STYLE = `
  @import url('https://fonts.googleapis.com/css2?family=Geist+Mono:wght@300;400;500;600;700&display=swap');
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  html,body,#root{height:100%;width:100%;overflow:hidden;background:${C.bg}}
  ::-webkit-scrollbar{width:4px;height:4px}
  ::-webkit-scrollbar-track{background:transparent}
  ::-webkit-scrollbar-thumb{background:#222;border-radius:2px}
  ::-webkit-scrollbar-thumb:hover{background:#333}
  input::placeholder{color:#3a3a3a}
  textarea::placeholder{color:#2a2a2a}
  button,select{font-family:inherit}
  *{-webkit-font-smoothing:antialiased}
  .drag-h{cursor:col-resize;user-select:none;flex-shrink:0;width:4px;background:transparent;transition:background .15s;position:relative;z-index:10}
  .drag-h:hover,.drag-h.active{background:${C.blue}55}
  .drag-h::after{content:'';position:absolute;top:0;bottom:0;left:-3px;right:-3px}
`;

// ─── Helpers ──────────────────────────────────────────────────────────────────
const fmtMs   = n => n >= 1000 ? `${(n/1000).toFixed(2)}s` : `${n.toFixed(0)}ms`;
const fmtSize = b => b > 1e9 ? `${(b/1e9).toFixed(1)} GB` : b > 1e6 ? `${(b/1e6).toFixed(1)} MB` : `${(b/1e3).toFixed(0)} KB`;
const rcOk    = rc => rc === "0000" || rc === "00" || rc === "SUCCESS";
const tColor  = n => n > CFG.timing.slow ? C.red : n > CFG.timing.medium ? C.yellow : C.green;

// ─── Web Worker source (stringified, runs off main thread) ────────────────────
// The worker receives {type:"parse", text} and replies with batches of transactions
// plus progress updates so the UI can show a progress bar without hanging.
const WORKER_SRC = `
  function parseTxns(raw) {
    const logPat = /<log\\b([^>]*)>([\\s\\S]*?)<\\/log>/g;
    const out = [];
    let m;
    while ((m = logPat.exec(raw)) !== null) {
      const attrs = m[1], body = m[2];
      const realm    = (attrs.match(/realm="([^"]*)"/)    || [])[1] || "";
      const at       = (attrs.match(/at="([^"]*)"/)       || [])[1] || "";
      const lifespan = (attrs.match(/lifespan="([^"]*)"/) || [])[1] || "";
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
      for (const p of body.matchAll(/\\s+(prepare|commit|abort):\\s+(\\S+):(\\S+)\\s+(.*)/g)) {
        const [,phase,className,name,flags] = p;
        participants.push({phase,className,name,flags:flags.trim().split(/\\s+/).filter(Boolean)});
      }
      const profiler = [];
      const pms = [...body.matchAll(/<profiler>([\\s\\S]*?)<\\/profiler>/g)];
      const lp  = pms[pms.length-1];
      if (lp) {
        for (const p of lp[1].matchAll(/\\s*(prepare|commit|abort|end):\\s*(\\S+)(?::(\\S+))?\\s*\\[([^\\]]+)\\]/g)) {
          const [,phase,cn,name,timing] = p;
          const [self,cumulative] = timing.split("/").map(s=>parseFloat(s));
          profiler.push({phase,name:name||cn,self,cumulative});
        }
      }
      const txnName  = context["TXNNAME"] || context["API_NAME"] || "";
      const rc       = context["RC"] || "";
      const ss       = context["SS"] || "";
      const duration = lifespan ? parseInt(lifespan) : (context["DURATION"] ? parseInt(context["DURATION"]) : null);
      const allIds   = [...new Set([
        ...[...body.matchAll(/\\bid="([^"]+)"/g)].map(x=>x[1]),
        ...[...body.matchAll(/\\b(?:custRef|refId|orgTxnId|msgId)="([^"]+)"/g)].map(x=>x[1]),
      ])];
      out.push({realm,at,lifespan,type,txnName,rc,ss,duration,context,participants,profiler,rawBody:body,allIds});
    }
    return out;
  }

  // Detect embedded file boundaries (e.g. === filename === headers in concatenated logs)
  function detectSegments(text) {
    const segs = [];
    // Pattern: lines like "==> filename <==" or "*** filename ***" or just consecutive <log> clusters by date
    const sepPat = /^[=*-]{3,}\\s*(.+?)\\s*[=*-]{3,}$/m;
    // Try explicit separators first
    const parts = text.split(/^[=*-]{3,}.*[=*-]{3,}$/m);
    if (parts.length > 1) {
      const names = [...text.matchAll(/^[=*-]{3,}\\s*(.+?)\\s*[=*-]{3,}$/mg)].map(m=>m[1].trim());
      parts.forEach((p,i) => { if (p.trim()) segs.push({name: names[i-1] || "Segment "+(i+1), text: p}); });
      return segs;
    }
    // Otherwise split by day boundaries from <log at="YYYY-MM-DD
    const dayPat = /(?=<log\\b[^>]*at="(\\d{4}-\\d{2}-\\d{2}))/g;
    const days   = new Set();
    for (const m of text.matchAll(/<log\\b[^>]*at="(\\d{4}-\\d{2}-\\d{2})/g)) days.add(m[1]);
    if (days.size > 1) {
      const sorted = [...days].sort();
      sorted.forEach(day => {
        const chunk = text.split(new RegExp(\`(?=<log\\\\b[^>]*at="\${day})\`));
        const relevant = chunk.filter(c => c.includes(\`at="\${day}\`)).join("");
        if (relevant.trim()) segs.push({name: day, text: relevant});
      });
      return segs;
    }
    // Single segment
    return [{name: "All logs", text}];
  }

  self.onmessage = function(e) {
    const {type, text, segmentIndex} = e.data;
    if (type === "detect") {
      const segs = detectSegments(text);
      self.postMessage({type:"segments", segments: segs.map((s,i)=>({index:i, name:s.name, size:s.text.length}))});
      // Store for later parse requests
      self._segs = segs;
      return;
    }
    if (type === "parse") {
      const segs = self._segs || [{name:"All", text}];
      const seg  = segs[segmentIndex !== undefined ? segmentIndex : 0];
      const src  = seg ? seg.text : text;
      self.postMessage({type:"progress", percent:5, message:"Scanning log blocks…"});
      try {
        const txns = parseTxns(src);
        self.postMessage({type:"progress", percent:90, message:\`Parsed \${txns.length} transactions…\`});
        self.postMessage({type:"done", transactions: txns});
      } catch(err) {
        self.postMessage({type:"error", message: err.message});
      }
    }
  };
`;

function createWorker() {
  const blob = new Blob([WORKER_SRC], { type: "application/javascript" });
  return new Worker(URL.createObjectURL(blob));
}

// ─── GZ decompression ─────────────────────────────────────────────────────────
async function decompressGzip(arrayBuffer) {
  const ds     = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  writer.write(new Uint8Array(arrayBuffer));
  writer.close();
  const chunks = [];
  let totalLen = 0;
  const maxBytes = CFG.files.maxDecompressedMB * 1024 * 1024;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalLen += value.byteLength;
    if (totalLen > maxBytes) throw new Error(`Decompressed size exceeds ${CFG.files.maxDecompressedMB} MB limit.`);
    chunks.push(value);
  }
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(combined);
}

// ─── Draggable panel hook ─────────────────────────────────────────────────────
function useDragResize(initial, min, max) {
  const [size, setSize] = useState(initial);
  const state = useRef({ dragging: false, startX: 0, startW: 0 });

  const onMouseDown = useCallback((e) => {
    state.current = { dragging: true, startX: e.clientX, startW: size };
    e.preventDefault();
    const onMove = ev => {
      if (!state.current.dragging) return;
      setSize(Math.min(max, Math.max(min, state.current.startW + ev.clientX - state.current.startX)));
    };
    const onUp = () => {
      state.current.dragging = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [size, min, max]);

  return [size, onMouseDown];
}

// ─── Virtualized list ─────────────────────────────────────────────────────────
// Renders only visible rows — critical for 10k+ transaction files
const ITEM_H = 76; // px per list item (approximate)
function VirtualList({ items, renderItem, emptyMsg }) {
  const containerRef = useRef(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height,    setHeight]    = useState(600);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    setHeight(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const totalH   = items.length * ITEM_H;
  const startIdx = Math.max(0, Math.floor(scrollTop / ITEM_H) - 2);
  const endIdx   = Math.min(items.length - 1, Math.ceil((scrollTop + height) / ITEM_H) + 2);
  const visible  = [];
  for (let i = startIdx; i <= endIdx; i++) visible.push(i);

  return (
    <div ref={containerRef} onScroll={e => setScrollTop(e.target.scrollTop)}
      style={{ flex: 1, overflowY: "auto", position: "relative" }}>
      {items.length === 0
        ? <div style={{ padding: 24, textAlign: "center" }}>
            <div style={{ color: C.textMute, fontSize: 11, marginBottom: 4 }}>{emptyMsg || "No matches"}</div>
            <div style={{ color: C.textMute, fontSize: 9 }}>Try adjusting your filters</div>
          </div>
        : (
          <div style={{ height: totalH, position: "relative" }}>
            {visible.map(i => (
              <div key={i} style={{ position: "absolute", top: i * ITEM_H, left: 0, right: 0, height: ITEM_H }}>
                {renderItem(items[i], i)}
              </div>
            ))}
          </div>
        )
      }
    </div>
  );
}

// ─── Atoms ────────────────────────────────────────────────────────────────────
function Chip({ children, color, dot, sm, onClick }) {
  const col = color || C.textDim;
  return (
    <span onClick={onClick} style={{
      display:"inline-flex",alignItems:"center",gap:4,
      background:col+"14",color:col,border:`1px solid ${col}28`,
      borderRadius:4,padding:sm?"0 5px":"1px 7px",
      fontSize:sm?9:10,fontFamily:FONT,fontWeight:500,
      whiteSpace:"nowrap",lineHeight:1.7,cursor:onClick?"pointer":"default",
    }}>
      {dot && <span style={{width:5,height:5,borderRadius:"50%",background:col,flexShrink:0}}/>}
      {children}
    </span>
  );
}

function FlagChip({ flag }) {
  const map = { PREPARED:C.blue, NO_JOIN:C.textMute, READONLY:C.purple, ABORTED:C.red };
  return <Chip color={map[flag]||C.yellow} sm>{flag}</Chip>;
}

// ─── Overview ─────────────────────────────────────────────────────────────────
function OverviewPanel({ transactions }) {
  const total     = transactions.length;
  const commits   = transactions.filter(t => t.type === "commit").length;
  const aborts    = transactions.filter(t => t.type === "abort").length;
  const unknowns  = transactions.filter(t => t.type === "unknown").length;
  const successRc = transactions.filter(t => rcOk(t.rc)).length;
  const durs      = transactions.filter(t => t.duration).map(t => t.duration);
  const avgDur    = durs.length ? durs.reduce((a,b)=>a+b,0)/durs.length : null;
  const maxDur    = durs.length ? Math.max(...durs) : null;

  const txnTypes = {};
  for (const t of transactions) {
    const k = t.txnName ? t.txnName.split(":").pop().split(".")[0] : "Unknown";
    txnTypes[k] = (txnTypes[k]||0)+1;
  }

  const stats = [
    {l:"TOTAL",  v:total,     c:C.text},
    {l:"COMMIT", v:commits,   c:C.green},
    {l:"ABORT",  v:aborts,    c:aborts>0?C.red:C.textMute},
    {l:"OK RC",  v:successRc, c:C.green},
    avgDur?{l:"AVG",    v:fmtMs(avgDur), c:tColor(avgDur)}:{l:"UNKN",v:unknowns,c:unknowns>0?C.yellow:C.textMute},
    maxDur?{l:"SLOWEST",v:fmtMs(maxDur),c:tColor(maxDur)}:null,
  ].filter(Boolean);

  return (
    <div style={{padding:"16px"}}>
      <div style={{fontSize:9,color:C.textMute,letterSpacing:2,marginBottom:12,fontWeight:600}}>OVERVIEW</div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:1,marginBottom:16,background:C.border,borderRadius:6,overflow:"hidden"}}>
        {stats.map(s=>(
          <div key={s.l} style={{background:C.elevated,padding:"10px 10px 8px"}}>
            <div style={{color:C.textMute,fontSize:8,letterSpacing:1.5,marginBottom:3}}>{s.l}</div>
            <div style={{color:s.c,fontSize:17,fontFamily:FONT,fontWeight:600,lineHeight:1}}>{s.v}</div>
          </div>
        ))}
      </div>
      {Object.keys(txnTypes).length>0&&(
        <>
          <div style={{fontSize:9,color:C.textMute,letterSpacing:2,marginBottom:10,fontWeight:600}}>BY TYPE</div>
          {Object.entries(txnTypes).sort(([,a],[,b])=>b-a).slice(0,10).map(([name,count])=>(
            <div key={name} style={{marginBottom:8}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:3}}>
                <span style={{fontSize:9,color:C.textDim,fontFamily:FONT,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",flex:1,marginRight:8}}>{name}</span>
                <span style={{color:C.text,fontSize:9,fontFamily:FONT,fontWeight:600,flexShrink:0}}>{count}</span>
              </div>
              <div style={{height:2,background:C.border,borderRadius:1}}>
                <div style={{height:"100%",width:`${(count/total)*100}%`,background:C.blue,borderRadius:1,opacity:.7}}/>
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// ─── Filters ──────────────────────────────────────────────────────────────────
function FilterBar({ transactions, filter, setFilter, typeFilter, setTypeFilter,
  hideUnknown, setHideUnknown, rcFilter, setRcFilter,
  minDuration, setMinDuration, maxDuration, setMaxDuration,
  ssFilter, setSsFilter, filtered, setSelected }) {

  const [showAdv,   setShowAdv]   = useState(false);
  const hasUnknown    = transactions.some(t => t.type === "unknown");
  const allSS         = [...new Set(transactions.map(t=>t.ss).filter(Boolean))];
  const hasActiveAdv  = !!(rcFilter || minDuration || maxDuration || ssFilter);
  const advCount      = [rcFilter, minDuration||maxDuration, ssFilter].filter(Boolean).length;
  const reset         = () => setSelected(0);

  const inputStyle = (active) => ({
    background: C.elevated, border:`1px solid ${active?C.borderHi:C.border}`,
    borderRadius:4, color:C.text, fontFamily:FONT, fontSize:9,
    padding:"4px 7px", outline:"none",
  });

  return (
    <div style={{borderBottom:`1px solid ${C.border}`,background:C.surface,flexShrink:0}}>
      <div style={{padding:"10px 10px 0"}}>
        {/* Search */}
        <div style={{position:"relative",marginBottom:8}}>
          <span style={{position:"absolute",left:9,top:"50%",transform:"translateY(-50%)",color:C.textMute,fontSize:12,pointerEvents:"none"}}>⌕</span>
          <input value={filter} onChange={e=>{setFilter(e.target.value);reset();}}
            placeholder="ID, name, RC, SS, anything…"
            style={{...inputStyle(!!filter),padding:"6px 28px 6px 26px",width:"100%"}}
          />
          {filter&&<button onClick={()=>{setFilter("");reset();}} style={{position:"absolute",right:7,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",color:C.textDim,cursor:"pointer",fontSize:14,lineHeight:1,padding:0}}>×</button>}
        </div>
        {/* Type pills */}
        <div style={{display:"flex",gap:3,marginBottom:8}}>
          {[{v:"all",l:"All"},{v:"commit",l:"Commit",c:C.green},{v:"abort",l:"Abort",c:C.red}].map(f=>{
            const col=f.c||C.text; const active=typeFilter===f.v;
            return <button key={f.v} onClick={()=>{setTypeFilter(f.v);reset();}} style={{flex:1,background:active?col+"15":"transparent",color:active?col:C.textDim,border:`1px solid ${active?col+"40":C.border}`,borderRadius:4,padding:"4px 0",cursor:"pointer",fontSize:9,fontFamily:FONT,fontWeight:active?600:400}}>{f.l}</button>;
          })}
        </div>
        {/* Hide unknown + adv */}
        <div style={{display:"flex",gap:4,marginBottom:8}}>
          {hasUnknown&&<button onClick={()=>{setHideUnknown(h=>!h);reset();}} style={{flex:1,background:hideUnknown?C.yellow+"12":"transparent",color:hideUnknown?C.yellow:C.textMute,border:`1px solid ${hideUnknown?C.yellow+"35":C.border}`,borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:9,fontFamily:FONT}}>{hideUnknown?"✓ Hide Unknown":"Hide Unknown"}</button>}
          <button onClick={()=>setShowAdv(s=>!s)} style={{flex:1,background:(showAdv||hasActiveAdv)?C.blue+"12":"transparent",color:(showAdv||hasActiveAdv)?C.blue:C.textMute,border:`1px solid ${(showAdv||hasActiveAdv)?C.blue+"35":C.border}`,borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:9,fontFamily:FONT}}>
            {hasActiveAdv?`⚙ Filters (${advCount})`:"⚙ Filters"}
          </button>
        </div>
      </div>

      {/* Advanced */}
      {showAdv&&(
        <div style={{padding:"10px 10px 12px",background:C.bg,borderTop:`1px solid ${C.border}`}}>
          <div style={{fontSize:9,color:C.textMute,letterSpacing:2,marginBottom:10,fontWeight:600}}>ADVANCED FILTERS</div>
          {/* RC */}
          <div style={{marginBottom:10}}>
            <div style={{fontSize:9,color:C.textDim,marginBottom:4}}>RESULT CODE</div>
            <div style={{display:"flex",gap:3}}>
              {[["","Any"],["0000","Success"],["error","Error"]].map(([v,l])=>(
                <button key={v||"any"} onClick={()=>{setRcFilter(v);reset();}} style={{flex:1,background:rcFilter===v?C.blue+"15":"transparent",color:rcFilter===v?C.blue:C.textDim,border:`1px solid ${rcFilter===v?C.blue+"40":C.border}`,borderRadius:4,padding:"3px 0",cursor:"pointer",fontSize:9,fontFamily:FONT}}>{l}</button>
              ))}
            </div>
          </div>
          {/* SS */}
          {allSS.length>0&&(
            <div style={{marginBottom:10}}>
              <div style={{fontSize:9,color:C.textDim,marginBottom:4}}>SOURCE SYSTEM</div>
              <select value={ssFilter} onChange={e=>{setSsFilter(e.target.value);reset();}} style={{...inputStyle(!!ssFilter),width:"100%"}}>
                <option value="">Any</option>
                {allSS.map(ss=><option key={ss} value={ss}>{ss}</option>)}
              </select>
            </div>
          )}
          {/* Duration */}
          <div style={{marginBottom:8}}>
            <div style={{fontSize:9,color:C.textDim,marginBottom:4}}>DURATION</div>
            <div style={{display:"flex",gap:4,alignItems:"center",marginBottom:6}}>
              <input value={minDuration} onChange={e=>{setMinDuration(e.target.value);reset();}} placeholder="Min ms" style={{...inputStyle(!!minDuration),width:"50%"}}/>
              <span style={{color:C.textMute,fontSize:9}}>–</span>
              <input value={maxDuration} onChange={e=>{setMaxDuration(e.target.value);reset();}} placeholder="Max ms" style={{...inputStyle(!!maxDuration),width:"50%"}}/>
            </div>
            <div style={{display:"flex",gap:3,flexWrap:"wrap"}}>
              {[["<1s","","1000"],[">1s","1000",""],[">5s","5000",""],[">30s","30000",""]].map(([l,mn,mx])=>{
                const active=minDuration===mn&&maxDuration===mx&&(mn||mx);
                return <button key={l} onClick={()=>{setMinDuration(mn);setMaxDuration(mx);reset();}} style={{background:active?C.blue+"15":"transparent",color:active?C.blue:C.textMute,border:`1px solid ${active?C.blue+"40":C.border}`,borderRadius:3,padding:"2px 8px",cursor:"pointer",fontSize:8,fontFamily:FONT}}>{l}</button>;
              })}
            </div>
          </div>
          {hasActiveAdv&&<button onClick={()=>{setRcFilter("");setMinDuration("");setMaxDuration("");setSsFilter("");reset();}} style={{background:"transparent",color:C.red,border:`1px solid ${C.red}28`,borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:9,fontFamily:FONT,width:"100%",marginTop:4}}>✕ Clear Filters</button>}
        </div>
      )}
      <div style={{padding:"5px 10px 8px",fontSize:9,color:C.textMute,fontFamily:FONT}}>
        {filtered.length} of {transactions.length} transactions
        {filtered.length!==transactions.length&&<span style={{color:C.blue}}> (filtered)</span>}
      </div>
    </div>
  );
}

// ─── List item ────────────────────────────────────────────────────────────────
function TxnListItem({ txn, index, selected, onClick, highlight }) {
  const prepC   = txn.participants.filter(p=>p.phase==="prepare").length;
  const commitC = txn.participants.filter(p=>p.phase==="commit").length;
  const abortC  = txn.participants.filter(p=>p.phase==="abort").length;
  const sc = txn.type==="commit"?C.green:txn.type==="abort"?C.red:C.textMute;
  const matchedIds = highlight ? txn.allIds.filter(id=>id.toLowerCase().includes(highlight.toLowerCase())) : [];

  return (
    <div onClick={onClick} style={{padding:"9px 12px",borderBottom:`1px solid ${C.border}`,cursor:"pointer",background:selected?"#ffffff08":"transparent",borderLeft:`2px solid ${selected?C.text:"transparent"}`,height:ITEM_H,overflow:"hidden"}}>
      <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:4}}>
        <span style={{color:C.textMute,fontSize:9,fontFamily:FONT,flexShrink:0,width:22}}>#{index+1}</span>
        <Chip color={sc} dot sm>{txn.type.toUpperCase()}</Chip>
        <span style={{color:selected?C.text:C.textDim,fontSize:10,fontFamily:FONT,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",flex:1,fontWeight:selected?600:400}}>
          {txn.txnName?txn.txnName.split(":").pop().split(".")[0]:txn.realm||"Unknown"}
        </span>
      </div>
      <div style={{display:"flex",gap:4,flexWrap:"wrap",alignItems:"center",paddingLeft:28}}>
        {txn.rc&&<Chip color={rcOk(txn.rc)?C.green:C.red} sm>RC:{txn.rc}</Chip>}
        {txn.duration&&<Chip color={tColor(txn.duration)} sm>{fmtMs(txn.duration)}</Chip>}
        <span style={{color:C.textMute,fontSize:8,fontFamily:FONT}}>P:{prepC} C:{commitC} A:{abortC}</span>
      </div>
      {matchedIds.length>0&&(
        <div style={{marginTop:3,paddingLeft:28}}>
          <span style={{fontSize:8,fontFamily:FONT,color:C.yellow,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",display:"block"}}>↳ {matchedIds[0]}</span>
        </div>
      )}
      {txn.at&&<div style={{color:C.textMute,fontSize:8,fontFamily:FONT,marginTop:3,paddingLeft:28}}>{txn.at.replace("T"," ").split(".")[0]}</div>}
    </div>
  );
}

// ─── Detail panel ─────────────────────────────────────────────────────────────
function DetailPanel({ txn }) {
  const [tab,    setTab]    = useState("participants");
  const [exp,    setExp]    = useState({});
  const [copied, setCopied] = useState(false);

  const prepares = txn.participants.filter(p=>p.phase==="prepare");
  const commits  = txn.participants.filter(p=>p.phase==="commit");
  const aborts   = txn.participants.filter(p=>p.phase==="abort");
  const maxCum   = txn.profiler.length?Math.max(...txn.profiler.map(p=>p.cumulative)):1;
  const toggleCtx = k => setExp(e=>({...e,[k]:!e[k]}));

  const IMP = CFG.importantContextKeys;
  const ctxEntries = Object.entries(txn.context).sort(([a],[b])=>{
    const ai=IMP.indexOf(a),bi=IMP.indexOf(b);
    if(ai>=0&&bi>=0)return ai-bi; if(ai>=0)return -1; if(bi>=0)return 1; return a.localeCompare(b);
  });

  const fullLog = `<log realm="${txn.realm}" at="${txn.at}"${txn.lifespan?` lifespan="${txn.lifespan}"`:""}>${txn.rawBody}</log>`;

  const download = () => {
    const url = URL.createObjectURL(new Blob([fullLog],{type:"text/plain"}));
    const a   = document.createElement("a");
    const sn  = (txn.txnName||"txn").replace(/[^a-zA-Z0-9._-]/g,"_");
    const sa  = txn.at?txn.at.replace(/[:.+]/g,"-"):"log";
    a.href = url; a.download = `jpos_${sn}_${sa}.log`;
    a.click(); URL.revokeObjectURL(url);
  };

  const copy = () => { navigator.clipboard?.writeText(fullLog); setCopied(true); setTimeout(()=>setCopied(false),1500); };

  const tabs = [
    {id:"participants",label:"Flow",    count:txn.participants.length},
    {id:"profiler",    label:"Timings", count:txn.profiler.length},
    {id:"context",     label:"Context", count:ctxEntries.length},
    {id:"raw",         label:"Raw",     count:null},
  ];

  const PhaseSection = ({items,label,color}) => !items.length?null:(
    <div>
      <div style={{padding:"5px 16px",background:color+"06",borderBottom:`1px solid ${color}14`,fontSize:9,color,letterSpacing:2,fontWeight:600}}>{label} <span style={{opacity:.5}}>({items.length})</span></div>
      {items.map((p,i)=>(
        <div key={i} style={{display:"flex",alignItems:"center",gap:10,padding:"6px 16px",borderBottom:`1px solid ${C.border}`,background:i%2===0?"#ffffff02":"transparent"}}>
          <span style={{color:C.textMute,fontSize:9,fontFamily:FONT,width:20,textAlign:"right",flexShrink:0}}>{i+1}</span>
          <span style={{color:C.text,fontSize:11,fontFamily:FONT,flex:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.name}<span style={{color:C.textMute}}> · {p.className}</span></span>
          <div style={{display:"flex",gap:3,flexShrink:0,flexWrap:"wrap",justifyContent:"flex-end"}}>{p.flags.map(f=><FlagChip key={f} flag={f}/>)}</div>
        </div>
      ))}
    </div>
  );

  return (
    <div style={{display:"flex",flexDirection:"column",height:"100%",overflow:"hidden"}}>
      {/* Header */}
      <div style={{padding:"14px 18px 12px",borderBottom:`1px solid ${C.border}`,flexShrink:0}}>
        <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:8,flexWrap:"wrap"}}>
          <Chip color={txn.type==="commit"?C.green:txn.type==="abort"?C.red:C.textMute} dot>{txn.type.toUpperCase()}</Chip>
          {txn.rc&&<Chip color={rcOk(txn.rc)?C.green:C.red}>RC {txn.rc}</Chip>}
          {txn.duration&&<Chip color={tColor(txn.duration)}>{fmtMs(txn.duration)}</Chip>}
          {txn.ss&&<Chip>{txn.ss}</Chip>}
        </div>
        <div style={{color:C.text,fontFamily:FONT,fontSize:13,fontWeight:600,lineHeight:1.3,marginBottom:2}}>{txn.txnName||txn.realm||"Unknown"}</div>
        {txn.at&&<div style={{color:C.textMute,fontSize:10,fontFamily:FONT}}>{txn.at}</div>}
        {txn.allIds.length>0&&(
          <div style={{marginTop:10}}>
            <div style={{fontSize:8,color:C.textMute,letterSpacing:2,marginBottom:5,fontWeight:600}}>IDs — click to copy</div>
            <div style={{display:"flex",flexWrap:"wrap",gap:4}}>
              {txn.allIds.map(id=>(
                <span key={id} title="Click to copy" onClick={()=>navigator.clipboard?.writeText(id)} style={{fontSize:9,fontFamily:FONT,color:C.yellow,background:C.yellow+"0a",border:`1px solid ${C.yellow}22`,borderRadius:3,padding:"2px 7px",cursor:"pointer"}}>{id}</span>
              ))}
            </div>
          </div>
        )}
        <div style={{display:"flex",gap:22,marginTop:12}}>
          {[{l:"PREPARE",v:prepares.length,c:C.blue},{l:"COMMIT",v:commits.length,c:C.green},{l:"ABORT",v:aborts.length,c:aborts.length>0?C.red:C.textMute},{l:"NO_JOIN",v:txn.participants.filter(p=>p.flags.includes("NO_JOIN")).length,c:C.textMute}].map(s=>(
            <div key={s.l}>
              <div style={{color:s.c,fontSize:18,fontFamily:FONT,fontWeight:600,lineHeight:1}}>{s.v}</div>
              <div style={{color:C.textMute,fontSize:8,letterSpacing:1,marginTop:3}}>{s.l}</div>
            </div>
          ))}
        </div>
      </div>
      {/* Tabs */}
      <div style={{display:"flex",borderBottom:`1px solid ${C.border}`,flexShrink:0,background:C.surface}}>
        {tabs.map(t=>(
          <button key={t.id} onClick={()=>setTab(t.id)} style={{background:"transparent",color:tab===t.id?C.text:C.textDim,border:"none",borderBottom:tab===t.id?`1px solid ${C.text}`:"1px solid transparent",padding:"9px 16px",cursor:"pointer",fontSize:11,fontFamily:FONT,fontWeight:tab===t.id?600:400,whiteSpace:"nowrap"}}>
            {t.label}{t.count!=null&&<span style={{color:C.textMute,fontSize:9,marginLeft:5}}>{t.count}</span>}
          </button>
        ))}
      </div>
      {/* Content */}
      <div style={{flex:1,overflowY:"auto",minHeight:0}}>
        {tab==="participants"&&<div><PhaseSection items={prepares} label="PREPARE" color={C.blue}/><PhaseSection items={commits} label="COMMIT" color={C.green}/><PhaseSection items={aborts} label="ABORT" color={C.red}/></div>}
        {tab==="profiler"&&(
          <div>
            {txn.profiler.map((e,i)=>{
              const pct=Math.min(100,(e.cumulative/maxCum)*100);
              const sp=Math.min(100,(e.self/maxCum)*100);
              const col=tColor(e.self);
              return (
                <div key={i} style={{padding:"7px 16px",borderBottom:`1px solid ${C.border}`}}>
                  <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:4}}>
                    <span style={{color:C.textMute,fontSize:9,fontFamily:FONT,width:50,flexShrink:0}}>{e.phase}</span>
                    <span style={{color:C.text,fontSize:11,fontFamily:FONT,flex:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{e.name}</span>
                    <span style={{color:col,fontSize:11,fontFamily:FONT,fontWeight:600,flexShrink:0}}>{fmtMs(e.self)}</span>
                    <span style={{color:C.textMute,fontSize:9,flexShrink:0}}>/ {fmtMs(e.cumulative)}</span>
                  </div>
                  <div style={{height:2,background:C.border,borderRadius:1,position:"relative"}}>
                    <div style={{position:"absolute",inset:0,width:`${pct}%`,background:"#1c1c1c",borderRadius:1}}/>
                    <div style={{position:"absolute",inset:0,width:`${sp}%`,background:col,borderRadius:1,opacity:.85}}/>
                  </div>
                </div>
              );
            })}
            <div style={{padding:"10px 16px",fontSize:9,color:C.textMute}}><span style={{color:C.red}}>●</span> &gt;{CFG.timing.slow}ms &nbsp;<span style={{color:C.yellow}}>●</span> &gt;{CFG.timing.medium}ms &nbsp;<span style={{color:C.green}}>●</span> fast</div>
          </div>
        )}
        {tab==="context"&&(
          <div>
            {ctxEntries.map(([k,v])=>{
              const isL=v.length>120; const isI=IMP.includes(k); const isO=exp[k];
              return (
                <div key={k} style={{padding:"6px 16px",borderBottom:`1px solid ${C.border}`,background:isI?"#ffffff03":"transparent"}}>
                  <div style={{display:"flex",gap:12,alignItems:"flex-start"}}>
                    <span style={{color:isI?C.text:C.textDim,fontFamily:FONT,fontSize:10,fontWeight:isI?600:400,width:210,flexShrink:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{k}</span>
                    <span onClick={()=>isL&&toggleCtx(k)} style={{color:C.textDim,fontFamily:FONT,fontSize:11,flex:1,lineHeight:1.5,whiteSpace:isO?"pre-wrap":"nowrap",overflow:"hidden",textOverflow:isO?"unset":"ellipsis",cursor:isL?"pointer":"default",wordBreak:"break-all"}}>
                      {isL&&!isO?v.slice(0,120)+" …":v}
                    </span>
                    {isL&&<span onClick={()=>toggleCtx(k)} style={{color:C.textMute,cursor:"pointer",fontSize:9,flexShrink:0,paddingTop:2}}>{isO?"▲":"▼"}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {tab==="raw"&&(
          <div style={{display:"flex",flexDirection:"column",height:"100%"}}>
            <div style={{padding:"7px 16px",borderBottom:`1px solid ${C.border}`,display:"flex",alignItems:"center",gap:8,background:C.surface,flexShrink:0}}>
              <span style={{color:C.textMute,fontSize:9,fontFamily:FONT}}>{fullLog.length.toLocaleString()} chars</span>
              <div style={{marginLeft:"auto",display:"flex",gap:6}}>
                <button onClick={copy} style={{background:copied?C.green+"15":C.elevated,color:copied?C.green:C.textDim,border:`1px solid ${copied?C.green+"30":C.border}`,borderRadius:4,padding:"4px 12px",cursor:"pointer",fontSize:10,fontFamily:FONT}}>{copied?"✓ Copied":"⎘ Copy"}</button>
                <button onClick={download} style={{background:C.elevated,color:C.text,border:`1px solid ${C.borderHi}`,borderRadius:4,padding:"4px 12px",cursor:"pointer",fontSize:10,fontFamily:FONT}}>⬇ Download</button>
              </div>
            </div>
            <pre style={{flex:1,overflow:"auto",margin:0,padding:"14px 16px",fontFamily:FONT,fontSize:11,color:C.textDim,lineHeight:1.75,whiteSpace:"pre-wrap",wordBreak:"break-all",background:"transparent"}}>{fullLog}</pre>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Loading screen ───────────────────────────────────────────────────────────
function LoadingScreen({ fileName, progress, message, onCancel }) {
  return (
    <div style={{display:"flex",flexDirection:"column",height:"100%",alignItems:"center",justifyContent:"center",background:C.bg,color:C.text,fontFamily:FONT,gap:16}}>
      <div style={{fontSize:11,color:C.textDim}}>{fileName}</div>
      <div style={{width:320}}>
        <div style={{height:2,background:C.border,borderRadius:1,overflow:"hidden"}}>
          <div style={{height:"100%",width:`${progress}%`,background:C.blue,borderRadius:1,transition:"width .3s"}}/>
        </div>
      </div>
      <div style={{fontSize:10,color:C.textMute}}>{message}</div>
      <button onClick={onCancel} style={{background:"transparent",color:C.textMute,border:`1px solid ${C.border}`,borderRadius:4,padding:"4px 12px",cursor:"pointer",fontSize:10,fontFamily:FONT}}>Cancel</button>
    </div>
  );
}

// ─── Segment picker ───────────────────────────────────────────────────────────
function SegmentPicker({ segments, onSelect, fileName }) {
  return (
    <div style={{display:"flex",flexDirection:"column",height:"100%",alignItems:"center",justifyContent:"center",background:C.bg,color:C.text,fontFamily:FONT,padding:32}}>
      <div style={{width:"100%",maxWidth:500}}>
        <div style={{fontSize:11,color:C.textDim,marginBottom:6}}>{fileName}</div>
        <div style={{fontSize:16,fontWeight:600,marginBottom:4,letterSpacing:-.5}}>Multiple log segments detected</div>
        <div style={{fontSize:11,color:C.textDim,marginBottom:24}}>This file contains {segments.length} segments. Choose which one to parse.</div>
        <div style={{display:"flex",flexDirection:"column",gap:4,maxHeight:400,overflowY:"auto"}}>
          {segments.map((seg,i)=>(
            <div key={i} onClick={()=>onSelect(i)} style={{padding:"12px 16px",border:`1px solid ${C.border}`,borderRadius:6,cursor:"pointer",background:C.surface,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <div>
                <div style={{fontSize:11,color:C.text,fontWeight:500}}>{seg.name}</div>
                <div style={{fontSize:9,color:C.textDim,marginTop:2}}>{(seg.size/1024).toFixed(0)} KB</div>
              </div>
              <span style={{color:C.textMute,fontSize:12}}>→</span>
            </div>
          ))}
          <div onClick={()=>onSelect("all")} style={{padding:"12px 16px",border:`1px solid ${C.blue}30`,borderRadius:6,cursor:"pointer",background:C.blue+"08",display:"flex",justifyContent:"space-between",alignItems:"center",marginTop:4}}>
            <div>
              <div style={{fontSize:11,color:C.blue,fontWeight:500}}>Parse all segments together</div>
              <div style={{fontSize:9,color:C.textDim,marginTop:2}}>{segments.reduce((a,s)=>a+s.size,0)/1024|0} KB total</div>
            </div>
            <span style={{color:C.blue,fontSize:12}}>→</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Input screen ─────────────────────────────────────────────────────────────
function InputScreen({ onParse }) {
  const [raw,      setRaw]      = useState("");
  const [err,      setErr]      = useState("");
  const [dragging, setDragging] = useState(false);
  const [filePath, setFilePath] = useState("");
  const [phase,    setPhase]    = useState("idle"); // idle | loading | segments | parsing
  const [progress, setProgress] = useState(0);
  const [progMsg,  setProgMsg]  = useState("");
  const [segments, setSegments] = useState([]);
  const workerRef   = useRef(null);
  const fileRef     = useRef(null);
  const rawTextRef  = useRef("");

  const cancelLoad = () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    setPhase("idle");
    setProgress(0);
  };

  const startParsing = useCallback((segIndex) => {
    const worker = workerRef.current;
    if (!worker) return;
    setPhase("parsing");
    setProgress(10);
    setProgMsg("Parsing transactions…");

    worker.onmessage = e => {
      const d = e.data;
      if (d.type === "progress") { setProgress(d.percent); setProgMsg(d.message); }
      if (d.type === "done") {
        worker.terminate();
        workerRef.current = null;
        if (!d.transactions.length) { setErr("No TransactionManager transactions found in this segment."); setPhase("idle"); return; }
        onParse(d.transactions);
      }
      if (d.type === "error") { setErr(d.message); setPhase("idle"); }
    };

    if (segIndex === "all") {
      worker.postMessage({ type: "parse", text: rawTextRef.current });
    } else {
      worker.postMessage({ type: "parse", segmentIndex: segIndex });
    }
  }, [onParse]);

  const processText = useCallback((text, name) => {
    rawTextRef.current = text;
    const worker = createWorker();
    workerRef.current = worker;

    setPhase("loading");
    setProgress(30);
    setProgMsg("Detecting log segments…");

    worker.onmessage = e => {
      const d = e.data;
      if (d.type === "segments") {
        if (d.segments.length > 1) {
          setSegments(d.segments);
          setPhase("segments");
        } else {
          startParsing(0);
        }
      }
    };
    worker.postMessage({ type: "detect", text });
  }, [startParsing]);

  const handleFile = useCallback(async (file) => {
    if (!file) return;
    setErr(""); setFilePath(file.name);

    const maxBytes = CFG.files.maxFileSizeMB * 1024 * 1024;
    if (file.size > maxBytes) {
      setErr(`File too large: ${fmtSize(file.size)}. Max allowed is ${CFG.files.maxFileSizeMB} MB. Increase CONFIG.files.maxFileSizeMB to override.`);
      return;
    }

    setPhase("loading"); setProgress(5); setProgMsg("Reading file…");

    const isGz = file.name.endsWith(".gz") || file.name.endsWith(".gzip");
    try {
      if (isGz) {
        setProgMsg("Decompressing .gz…");
        const buf  = await file.arrayBuffer();
        setProgress(15); setProgMsg("Decompressing…");
        const text = await decompressGzip(buf);
        setProgress(25); setProgMsg(`Decompressed: ${fmtSize(text.length)} — detecting segments…`);
        processText(text, file.name);
      } else {
        const text = await file.text();
        setProgress(20); setProgMsg(`Loaded ${fmtSize(text.length)} — detecting segments…`);
        processText(text, file.name);
      }
    } catch (e) {
      setErr("Error reading file: " + e.message);
      setPhase("idle");
    }
  }, [processText]);

  const parseManual = () => {
    if (!raw.trim()) { setErr("No content to parse."); return; }
    processText(raw, "pasted text");
  };

  const onDrop      = e => { e.preventDefault(); setDragging(false); handleFile(e.dataTransfer.files[0]); };
  const onDragOver  = e => { e.preventDefault(); setDragging(true); };
  const onDragLeave = () => setDragging(false);

  if (phase === "loading" || phase === "parsing") {
    return <LoadingScreen fileName={filePath||"text"} progress={progress} message={progMsg} onCancel={cancelLoad}/>;
  }
  if (phase === "segments") {
    return <SegmentPicker segments={segments} fileName={filePath} onSelect={idx => { setSegments([]); startParsing(idx); }}/>;
  }

  return (
    <div onDrop={onDrop} onDragOver={onDragOver} onDragLeave={onDragLeave}
      style={{display:"flex",flexDirection:"column",height:"100%",width:"100%",background:C.bg,color:C.text,fontFamily:FONT}}>
      {/* Nav */}
      <div style={{borderBottom:`1px solid ${C.border}`,padding:"12px 24px",display:"flex",alignItems:"center",gap:8,flexShrink:0}}>
        <span style={{fontSize:14,fontWeight:700,letterSpacing:-.5}}>jPOS</span>
        <span style={{color:C.textMute,fontSize:13}}>/</span>
        <span style={{fontSize:11,color:C.textDim}}>Log Inspector</span>
      </div>
      {/* Body */}
      <div style={{flex:1,display:"flex",alignItems:"center",justifyContent:"center",padding:"32px 24px",overflow:"auto"}}>
        <div style={{width:"100%",maxWidth:660}}>
          <div style={{marginBottom:28}}>
            <h2 style={{fontSize:20,fontWeight:600,letterSpacing:-.5,marginBottom:6}}>Parse jPOS Transaction Log</h2>
            <p style={{color:C.textDim,fontSize:12,lineHeight:1.6}}>
              Drop a log file, click to browse, or paste content below.<br/>
              Supports <code style={{color:C.textDim,background:C.elevated,padding:"1px 5px",borderRadius:3,fontSize:11}}>.log</code>, <code style={{color:C.textDim,background:C.elevated,padding:"1px 5px",borderRadius:3,fontSize:11}}>.log.gz</code>, and multi-transaction files up to <strong style={{color:C.text}}>{CFG.files.maxFileSizeMB} MB</strong>.
            </p>
          </div>
          {/* Drop zone */}
          <div onClick={()=>fileRef.current?.click()} style={{border:`1px dashed ${dragging?C.text:C.borderHi}`,borderRadius:8,padding:"28px 24px",textAlign:"center",cursor:"pointer",background:dragging?"#ffffff05":C.surface,marginBottom:16,transition:"all .15s"}}>
            <div style={{fontSize:20,marginBottom:8,color:C.textDim}}>⬆</div>
            <div style={{color:dragging?C.text:C.textDim,fontSize:12,fontWeight:500}}>{dragging?"Drop to load":"Drop a .log or .log.gz file or click to browse"}</div>
            <div style={{color:C.textMute,fontSize:10,marginTop:4}}>.log · .log.gz · .txt · .xml — max {CFG.files.maxFileSizeMB} MB</div>
          </div>
          <input ref={fileRef} type="file" accept=".log,.gz,.gzip,.txt,.xml,text/*" onChange={e=>handleFile(e.target.files[0])} style={{display:"none"}}/>
          {/* Divider */}
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:16}}>
            <div style={{flex:1,height:1,background:C.border}}/><span style={{color:C.textMute,fontSize:10}}>or paste</span><div style={{flex:1,height:1,background:C.border}}/>
          </div>
          <textarea value={raw} onChange={e=>{setRaw(e.target.value);setErr("");setFilePath("");}} placeholder={'<log realm="org.jpos.transaction.TransactionManager" at="..." lifespan="...">\n  <commit>...</commit>\n</log>'} style={{width:"100%",height:160,background:C.surface,border:`1px solid ${err?C.red:C.border}`,borderRadius:8,color:C.text,fontFamily:FONT,fontSize:11,padding:14,resize:"vertical",outline:"none",lineHeight:1.65,marginBottom:10}}/>
          {err&&<div style={{color:C.red,fontSize:11,marginBottom:10,padding:"8px 12px",background:C.red+"0a",border:`1px solid ${C.red}22`,borderRadius:6}}>⚠ {err}</div>}
          {filePath&&!err&&<div style={{color:C.green,fontSize:10,marginBottom:10,padding:"6px 12px",background:C.green+"0a",border:`1px solid ${C.green}22`,borderRadius:6}}>✓ Loaded: {filePath}</div>}
          <button onClick={parseManual} style={{background:C.text,color:C.bg,border:"none",borderRadius:6,padding:"11px 0",fontWeight:700,fontSize:12,cursor:"pointer",letterSpacing:.5,fontFamily:FONT,width:"100%"}}>Parse Log →</button>
        </div>
      </div>
      {/* Drag overlay */}
      {dragging&&<div style={{position:"fixed",inset:0,background:"#000000cc",display:"flex",alignItems:"center",justifyContent:"center",zIndex:100,border:`2px dashed ${C.borderHi}`,pointerEvents:"none"}}><div style={{color:C.text,fontSize:16,fontWeight:600,textAlign:"center"}}><div style={{fontSize:40,marginBottom:10}}>⬆</div>Drop log file to parse</div></div>}
    </div>
  );
}

// ─── App ──────────────────────────────────────────────────────────────────────
export default function App() {
  const [transactions, setTransactions] = useState(null);
  const [selected,     setSelected]     = useState(0);
  const [filter,       setFilter]       = useState("");
  const [typeFilter,   setTypeFilter]   = useState("all");
  const [hideUnknown,  setHideUnknown]  = useState(false);
  const [rcFilter,     setRcFilter]     = useState("");
  const [minDuration,  setMinDuration]  = useState("");
  const [maxDuration,  setMaxDuration]  = useState("");
  const [ssFilter,     setSsFilter]     = useState("");
  const [showOverview, setShowOverview] = useState(CFG.layout.showOverviewDefault);

  const L = CFG.layout;
  const [overviewW, ovDrag] = useDragResize(L.overviewDefaultWidth, L.overviewMinWidth, L.overviewMaxWidth);
  const [listW,     listDrag] = useDragResize(L.listDefaultWidth,   L.listMinWidth,     L.listMaxWidth);

  useEffect(() => {
    const id = "jpos-gs";
    if (!document.getElementById(id)) {
      const el = document.createElement("style"); el.id=id; el.textContent=GLOBAL_STYLE;
      document.head.appendChild(el);
    }
  }, []);

  const filtered = useMemo(() => {
    if (!transactions) return [];
    return transactions.filter(t => {
      if (typeFilter!=="all" && t.type!==typeFilter) return false;
      if (hideUnknown && t.type==="unknown") return false;
      if (rcFilter==="0000" && !rcOk(t.rc)) return false;
      if (rcFilter==="error" && rcOk(t.rc)) return false;
      if (ssFilter && t.ss!==ssFilter) return false;
      if (minDuration && t.duration<parseInt(minDuration)) return false;
      if (maxDuration && t.duration>parseInt(maxDuration)) return false;
      if (filter) {
        const q = filter.toLowerCase();
        return (
          t.txnName.toLowerCase().includes(q) ||
          t.rc.includes(q) ||
          t.ss.toLowerCase().includes(q) ||
          t.allIds.some(id=>id.toLowerCase().includes(q)) ||
          t.rawBody.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [transactions, filter, typeFilter, hideUnknown, rcFilter, minDuration, maxDuration, ssFilter]);

  const selTxn = filtered[selected] || null;

  if (!transactions) return <InputScreen onParse={txns=>{setTransactions(txns);setSelected(0);}}/>;

  const filterProps = {
    transactions, filter, setFilter, typeFilter, setTypeFilter,
    hideUnknown, setHideUnknown, rcFilter, setRcFilter,
    minDuration, setMinDuration, maxDuration, setMaxDuration,
    ssFilter, setSsFilter, filtered, setSelected,
  };

  const reset = () => { setTransactions(null); setFilter(""); setTypeFilter("all"); setRcFilter(""); setMinDuration(""); setMaxDuration(""); setSsFilter(""); };

  return (
    <div style={{display:"flex",flexDirection:"column",height:"100%",width:"100%",background:C.bg,color:C.text,fontFamily:FONT,overflow:"hidden"}}>
      {/* Topbar */}
      <div style={{borderBottom:`1px solid ${C.border}`,padding:"0 18px",height:42,display:"flex",alignItems:"center",gap:10,flexShrink:0}}>
        <div style={{display:"flex",alignItems:"center",gap:6}}>
          <span style={{fontSize:13,fontWeight:700,letterSpacing:-.5}}>jPOS</span>
          <span style={{color:C.textMute,fontSize:12}}>/</span>
          <span style={{fontSize:11,color:C.textDim}}>Log Inspector</span>
        </div>
        <div style={{width:1,height:16,background:C.border,margin:"0 2px"}}/>
        <Chip>{transactions.length} txns</Chip>
        <Chip color={C.green} dot>{transactions.filter(t=>t.type==="commit").length} commit</Chip>
        {transactions.filter(t=>t.type==="abort").length>0&&<Chip color={C.red} dot>{transactions.filter(t=>t.type==="abort").length} abort</Chip>}
        <div style={{marginLeft:"auto",display:"flex",gap:6,alignItems:"center"}}>
          <button onClick={()=>setShowOverview(s=>!s)} style={{background:showOverview?"#ffffff0a":"transparent",color:showOverview?C.text:C.textMute,border:`1px solid ${showOverview?C.borderHi:C.border}`,borderRadius:4,padding:"3px 10px",cursor:"pointer",fontSize:9,fontFamily:FONT}}>
            {showOverview?"Hide Overview":"Overview"}
          </button>
          <button onClick={reset} style={{background:"transparent",color:C.textMute,border:`1px solid ${C.border}`,borderRadius:4,padding:"3px 10px",cursor:"pointer",fontSize:9,fontFamily:FONT}}>← New Log</button>
        </div>
      </div>
      {/* Body */}
      <div style={{flex:1,display:"flex",overflow:"hidden",minHeight:0}}>
        {showOverview&&(
          <>
            <div style={{width:overviewW,flexShrink:0,borderRight:`1px solid ${C.border}`,overflowY:"auto",background:C.surface}}>
              <OverviewPanel transactions={transactions}/>
            </div>
            <div className="drag-h" onMouseDown={ovDrag}/>
          </>
        )}
        <div style={{width:listW,flexShrink:0,borderRight:`1px solid ${C.border}`,display:"flex",flexDirection:"column",overflow:"hidden",background:C.surface}}>
          <FilterBar {...filterProps}/>
          <VirtualList
            items={filtered}
            emptyMsg="No matches"
            renderItem={(txn,i)=>(
              <TxnListItem txn={txn} index={i} selected={selected===i} onClick={()=>setSelected(i)} highlight={filter}/>
            )}
          />
        </div>
        <div className="drag-h" onMouseDown={listDrag}/>
        <div style={{flex:1,overflow:"hidden",display:"flex",flexDirection:"column",minWidth:0}}>
          {selTxn
            ? <DetailPanel key={`${selected}-${typeFilter}-${filter}`} txn={selTxn}/>
            : <div style={{display:"flex",height:"100%",alignItems:"center",justifyContent:"center",flexDirection:"column",gap:6}}><div style={{color:C.textMute,fontSize:12}}>No transaction selected</div><div style={{color:C.textMute,fontSize:10}}>Pick one from the list</div></div>
          }
        </div>
      </div>
    </div>
  );
}