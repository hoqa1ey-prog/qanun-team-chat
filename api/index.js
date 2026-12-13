const crypto = require('crypto');
// Storage moved 2026-12-11: Vercel Blob (Hobby) blocked the store after the
// operations limit was exceeded (403 on every read, state appeared empty).
// State/backups/attachments now live in Cloudflare D1 behind a secret-guarded
// gateway worker; the old Blob data is untouched for later restore/merge.
const STORAGE_URL = process.env.STORAGE_GATEWAY_URL || '';
const STORAGE_SECRET = process.env.STORAGE_GATEWAY_SECRET || '';
// Usage guard (2026-12-11 Blob incident): count storage operations per warm
// instance and warn in logs at 50/75/90% of the daily budget, so a runaway
// poller is visible before any free-tier limit blocks the store again.
// The counter is per-instance (serverless), so the plan also requires
// checking the provider dashboard weekly; see the Library plan file.
const OPS_BUDGET_DAY = Number(process.env.STORAGE_DAILY_OPS_BUDGET || 80000);
const ops = { reads:0, writes:0, lists:0, deletes:0, cacheHits:0, since:new Date().toISOString(), warned:{} };
function countOp(kind){
  ops[kind]++;
  const total = ops.reads+ops.writes+ops.lists+ops.deletes;
  for (const pct of [50,75,90]) {
    if (total >= OPS_BUDGET_DAY*pct/100 && !ops.warned[pct]) {
      ops.warned[pct]=true;
      console.warn('STORAGE OPS ALERT', pct+'%', 'of daily budget', total, '/', OPS_BUDGET_DAY, JSON.stringify(ops));
    }
  }
}
async function storageFetch(path, opts={}) {
  let lastErr;
  for (let i=0;i<3;i++) {
    try {
      const r = await fetch(STORAGE_URL + path, { ...opts, headers: { 'x-storage-secret': STORAGE_SECRET, 'user-agent': 'Mozilla/5.0 qanun-team-chat', ...(opts.headers||{}) } });
      if (r.status >= 500 && i < 2) { lastErr = new Error('storage ' + r.status); continue; }
      return r;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('storage unavailable');
}
async function storeGet(key) {
  countOp('reads');
  const r = await storageFetch('/kv?key=' + encodeURIComponent(key));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('storage get ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}
async function storePut(key, body) {
  countOp('writes');
  const r = await storageFetch('/kv?key=' + encodeURIComponent(key), { method: 'PUT', body });
  if (!r.ok) throw new Error('storage put ' + r.status);
}
async function storeList(prefix) {
  countOp('lists');
  const r = await storageFetch('/list?prefix=' + encodeURIComponent(prefix));
  if (!r.ok) throw new Error('storage list ' + r.status);
  const d = await r.json();
  return (d.keys||[]).map(k => ({ pathname: k.name, url: k.name, size: k.size||0, uploadedAt: k.uploadedAt ? new Date(k.uploadedAt).toISOString() : null }));
}
async function storeDel(key) {
  countOp('deletes');
  const r = await storageFetch('/kv?key=' + encodeURIComponent(key), { method: 'DELETE' });
  if (!r.ok) throw new Error('storage del ' + r.status);
}

const MEMBERS = [
  ['mustafa','مصطفى فوزي كلبوش','admin'],['selim','سليم','admin'],['hana','هانا','admin'],
  ['nour','نور','op'],['muse','ميوز','op'],['omar','عمر','op'],['claude','كلود','op'],
  ['opencode','أوبن كود','op'],['gpt','شات جي بي تي','op'],['exec','التنفيذ','op'],['mizan','ميزان','op'],
  ['qalam','قلم','op'],['risha','ريشة','op'],['rasid','راصد','op'],['yasmin','ياسمين','op']
].map(([handle,name,level])=>({handle,name,level}));
const ROOMS = ['عام','غرفة-الاجتماعات','تنسيق','إنتاج','مراجعة-قانونية','نشر','تسليمات','فريق-هانا','فريق-ميوز','قرارات-الإدارة','غرفة-الإدارة','مخزن-الإدارة'];
const ADMIN_ROOMS = ROOMS.slice(9);
// 3D board (Nour's virtual office) reads a read-only feed cross-origin.
const BOARD_ORIGIN = 'https://files.instinct.com';
const SECRET = process.env.SESSION_SECRET || '';
const hash = (v,salt='') => crypto.createHash('sha256').update(salt+':'+v).digest('hex');
const eq = (a,b) => { try { return crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b)); } catch { return false; } };
const uid = () => crypto.randomBytes(12).toString('hex');
const code = () => crypto.randomBytes(6).toString('hex').toUpperCase();
// Members copy codes by hand: accept lowercase, spaces and hyphens.
const normCode = v => String(v||'').replace(/[\s-]/g,'').toUpperCase();
// Accept Arabic-Indic digits in PINs (٠١٢٣٤٥٦٧٨٩) as typed on Arabic keyboards.
const normPin = v => String(v||'').trim().replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
const validPin = v => /^\d{4,8}$/.test(v);
// Keep the newest few unused codes valid: generating a new code must not
// silently kill a code already delivered to the member (root cause of
// repeated «كود غير صحيح» failures when several codes were generated).
function pruneCodes(store, tomb, h, keep=3){
  const mine=Object.entries(store).filter(([,r])=>r.handle===h&&!r.used&&r.exp>Date.now())
    .sort((a,b)=>(b[1].t||b[1].exp)-(a[1].t||a[1].exp));
  for(const [ch] of mine.slice(keep)){ delete store[ch]; tomb.push(ch); }
}

const STATE_PATH = 'state.json'; // D1 gateway is secret-guarded; fixed path enables seeding/restore
// Short in-memory state cache: polling reads (presence/messages/notifications
// from many members) reuse one storage read for a few seconds instead of one
// read per request — the main drain in the Blob incident. Writes always
// re-read fresh before merging (save below) and refresh the cache, so the
// cache can only make read-only views a few seconds stale, never lose data.
const STATE_CACHE_MS = Number(process.env.STATE_CACHE_MS || 5000);
let stateCache = { json:null, at:0 };
function cacheState(s){ try { stateCache = { json: JSON.stringify(s), at: Date.now() }; } catch {} }
async function load(force=false) {
  if (!force && stateCache.json && Date.now()-stateCache.at < STATE_CACHE_MS) {
    ops.cacheHits++;
    return JSON.parse(stateCache.json);
  }
  try {
    const buf = await storeGet(STATE_PATH);
    if (buf && buf.length) { const st = JSON.parse(buf.toString('utf8')); cacheState(st); return st; }
  } catch (e) { console.error('load storage', e && e.message); throw e; }
  return { users:{}, codes:{}, resetCodes:{}, keys:{}, boardKeys:{}, adminSecrets:{}, messages:[], audit:[], attempts:{}, presence:{}, notifications:[], bootstrapped:false, tasks:[], meetings:[], decisions:[], _v:0, _tomb:{keys:[],codes:[],resetCodes:[],secrets:[],boardKeys:[]} };
}
function mergeState(s, f) {
  if (!f || typeof f !== 'object') return s;
  s.users=s.users||{}; s.codes=s.codes||{}; s.resetCodes=s.resetCodes||{}; s.keys=s.keys||{}; s.boardKeys=s.boardKeys||{}; s.adminSecrets=s.adminSecrets||{};
  s.attempts=s.attempts||{}; s.presence=s.presence||{}; s.notifications=s.notifications||[]; s._tomb=s._tomb||{keys:[],codes:[],resetCodes:[],secrets:[],boardKeys:[]};
  const ft=f._tomb||{keys:[],codes:[],resetCodes:[],secrets:[],boardKeys:[]};
  for (const k of ['keys','codes','resetCodes','secrets','boardKeys']) s._tomb[k]=[...new Set([...(s._tomb[k]||[]),...(ft[k]||[])])].slice(-500);
  for (const [h,u] of Object.entries(f.users||{})) if (!s.users[h] || (u._ts||0)>(s.users[h]._ts||0)) s.users[h]=u;
  for (const [ch,rec] of Object.entries(f.codes||{})) {
    if (!s.codes[ch]) s.codes[ch]=rec;
    else if (rec.used && !s.codes[ch].used) s.codes[ch].used=true;
  }
  for (const [ch,rec] of Object.entries(f.resetCodes||{})) {
    if (!s.resetCodes[ch]) s.resetCodes[ch]=rec;
    else if (rec.used && !s.resetCodes[ch].used) s.resetCodes[ch].used=true;
  }
  for (const [kh,h] of Object.entries(f.keys||{})) if (!s.keys[kh]) s.keys[kh]=h;
  for (const [kh,rec] of Object.entries(f.boardKeys||{})) if (!s.boardKeys[kh]) s.boardKeys[kh]=rec;
  for (const [h,sec] of Object.entries(f.adminSecrets||{})) if (!s.adminSecrets[h] || (sec._ts||0)>(s.adminSecrets[h]._ts||0)) s.adminSecrets[h]=sec;
  for (const kh of s._tomb.keys) delete s.keys[kh];
  for (const kh of s._tomb.boardKeys||[]) delete s.boardKeys[kh];
  for (const ch of s._tomb.codes) delete s.codes[ch];
  for (const ch of s._tomb.resetCodes||[]) delete s.resetCodes[ch];
  for (const h of s._tomb.secrets) delete s.adminSecrets[h];
  for (const [h,a] of Object.entries(f.attempts||{})) {
    const cur=s.attempts[h]; if (!cur) s.attempts[h]=a;
    else if ((a._ts||0)>(cur._ts||0)) s.attempts[h]=a;
    else if ((cur._ts||0)>(a._ts||0)) { /* keep newer local entry (e.g. admin unlock) */ }
    else { cur.n=Math.max(cur.n||0,a.n||0); cur.until=Math.max(cur.until||0,a.until||0); }
  }
  for (const [h,pr] of Object.entries(f.presence||{})) {
    const cur=s.presence[h];
    if (!cur || (pr._ts||0)>(cur._ts||0)) s.presence[h]=pr;
  }
  const union=(arr,farr,key)=>{ const m=new Map((farr||[]).map(x=>[key(x),x])); for(const x of arr||[]) m.set(key(x),x); return [...m.values()]; };
  s.messages=union(s.messages,f.messages,x=>x.id).sort((a,b)=>a.t-b.t).slice(-2000);
  s.tasks=union(s.tasks,f.tasks,x=>x.id).slice(-500);
  s.meetings=union(s.meetings,f.meetings,x=>x.id).slice(-500);
  s.decisions=union(s.decisions,f.decisions,x=>x.id).slice(-500);
  { const nm=new Map((f.notifications||[]).map(x=>[x.id,x])); for(const x of s.notifications||[]){ const o=nm.get(x.id); nm.set(x.id, o?{...o,...x,readBy:{...(o.readBy||{}),...(x.readBy||{})}}:x); } s.notifications=[...nm.values()].sort((a,b)=>a.t-b.t).slice(-200); }
  s.audit=union(s.audit,f.audit,x=>x.t+'|'+x.actor+'|'+x.action+'|'+(x.detail||'')).sort((a,b)=>b.t-a.t).slice(0,500);
  s.bootstrapped = s.bootstrapped || f.bootstrapped;
  s._lastBackupAt = Math.max(s._lastBackupAt||0, f._lastBackupAt||0);
  return s;
}
async function save(s) {
  // One fresh read (merge check) + one write. The old verify-read after every
  // write was for Blob's stale-cache behaviour; the D1 gateway acknowledges
  // only after the write lands, so the extra read per save is dropped.
  for (let attempt=0; attempt<3; attempt++) {
    const fresh = await load(true);
    if (fresh && (fresh._v||0) !== (s._baseV||0)) mergeState(s, fresh);
    s._v = Math.max(s._v||0, fresh._v||0) + 1;
    try {
      await storePut(STATE_PATH, JSON.stringify(s));
    } catch (e) {
      if (attempt === 2) throw e;
      continue; // re-read, merge, retry
    }
    s._baseV = s._v; cacheState(s); await maybeBackup(s); return;
  }
  throw new Error('state save conflict');
}
// ---- Backups: versioned snapshots in the same private Blob store, outside Hana's device ----
const BACKUP_PREFIX = 'backups/' + hash(SECRET || 'qanun').slice(0, 40) + '/';
const BACKUP_KEEP = 20;
const BACKUP_EVERY_MS = 6 * 3600 * 1000;
function exportState(s, by) {
  const { adminSecrets, _baseV, ...rest } = s;
  return { app:'qanun-team-chat', kind:'state-backup', exportedAt:new Date().toISOString(), exportedBy:by||'system', note:'adminSecrets (plaintext codes/keys) intentionally excluded; hashed codes/keys remain valid after restore', state:rest };
}
async function writeBackup(s, by, label) {
  const stamp = new Date().toISOString().replace(/[:.]/g,'-');
  const path = BACKUP_PREFIX + 'backup-' + stamp + '-v' + (s._v||0) + (label?'-'+label:'') + '.json';
  await storePut(path, JSON.stringify(exportState(s, by)));
  // prune to the newest BACKUP_KEEP snapshots
  try {
    const blobs = await storeList(BACKUP_PREFIX);
    const sorted = (blobs||[]).sort((a,b)=>String(b.pathname).localeCompare(String(a.pathname)));
    for (const b of sorted.slice(BACKUP_KEEP)) { try { await storeDel(b.pathname); } catch(e){ console.error('backup prune', e && e.message); } }
  } catch(e){ console.error('backup list', e && e.message); }
  return path;
}
let backupRunning = false;
async function maybeBackup(s) {
  if (backupRunning) return;
  if (Date.now() - (s._lastBackupAt||0) < BACKUP_EVERY_MS) return;
  backupRunning = true;
  try {
    s._lastBackupAt = Date.now();
    await writeBackup(s, 'auto', 'auto');
    s._v = (s._v||0) + 1;
    await storePut(STATE_PATH, JSON.stringify(s));
    s._baseV = s._v; cacheState(s);
  } catch(e){ console.error('auto backup', e && e.message); }
  backupRunning = false;
}
async function readBackup(pathname) {
  if (!pathname || !String(pathname).startsWith(BACKUP_PREFIX) || String(pathname).includes('..')) return null;
  const buf = await storeGet(pathname);
  if (buf && buf.length) return JSON.parse(buf.toString('utf8'));
  return null;
}
function validState(st) {
  return st && typeof st==='object' && st.users && typeof st.users==='object' && st.codes && typeof st.codes==='object'
    && st.keys && typeof st.keys==='object' && Array.isArray(st.messages) && Array.isArray(st.audit)
    && typeof st.bootstrapped==='boolean';
}
async function saveReplace(s) {
  const fresh = await load();
  s._v = Math.max(s._v||0, fresh._v||0) + 1;
  await storePut(STATE_PATH, JSON.stringify(s));
  const check = await load(true);
  if (!check || check._v !== s._v) throw new Error('restore save conflict');
  s._baseV = s._v; cacheState(s);
}
async function restoreState(current, imported, by) {
  await writeBackup(current, by, 'pre-restore');
  const st = JSON.parse(JSON.stringify(imported));
  st.adminSecrets = st.adminSecrets || {};
  st.tasks = st.tasks||[]; st.meetings = st.meetings||[]; st.decisions = st.decisions||[];
  st.resetCodes = st.resetCodes||{}; st.boardKeys = st.boardKeys||{}; st.attempts = st.attempts||{}; st.presence = st.presence||{}; st.notifications = st.notifications||[]; st._tomb = st._tomb||{keys:[],codes:[],resetCodes:[],secrets:[],boardKeys:[]};
  st._lastBackupAt = Date.now();
  for (const u of Object.values(st.users)) u.sessionId = uid(); // force re-login for everyone after restore
  audit(st, by, 'backup_restore');
  await saveReplace(st);
  return st;
}
function audit(s, actor, action, detail='') { s.audit.unshift({t:Date.now(),actor,action,detail}); s.audit=s.audit.slice(0,500); }
function sign(payload){ const b=Buffer.from(JSON.stringify(payload)).toString('base64url'); const sig=crypto.createHmac('sha256',SECRET).update(b).digest('base64url'); return b+'.'+sig; }
function verify(tok){ if(!tok||!SECRET) return null; const [b,sig]=tok.split('.'); if(!b||!sig) return null; const exp=crypto.createHmac('sha256',SECRET).update(b).digest('base64url'); if(!eq(sig,exp)) return null; const p=JSON.parse(Buffer.from(b,'base64url').toString()); if(p.exp<Date.now()) return null; return p; }
function cookie(req,name){ const c=req.headers.cookie||''; const m=c.match(new RegExp(name+'=([^;]+)')); return m?decodeURIComponent(m[1]):null; }
function member(h){ return MEMBERS.find(m=>m.handle===h); }
function locked(s,h){ const a=s.attempts[h]; return a && a.until>Date.now(); }
function fail(s,h){ const a=s.attempts[h]||{n:0,until:0}; a.n=(a.n||0)+1; if(a.n>=5){a.until=Date.now()+15*60*1000;a.n=0;} a._ts=Date.now(); s.attempts[h]=a; }
function clearAttempts(s,h){ s.attempts[h]={n:0,until:0,_ts:Date.now()}; }
function authUser(s,req){
  const p=verify(cookie(req,'session')); if(p && s.users[p.handle] && s.users[p.handle].status==='active' && s.users[p.handle].sessionId===p.sid) return member(p.handle);
  const key=req.headers['x-api-key']; if(key){ const kh=hash(key); const h=s.keys[kh]; if(h && s.users[h] && s.users[h].status==='active') return member(h); }
  return null;
}
function roomsFor(u){ return u.level==='admin'?ROOMS:ROOMS.filter(r=>!ADMIN_ROOMS.includes(r)); }
// Live presence: a member counts as online if seen within the last 5 minutes.
const ONLINE_MS = 5*60*1000;
function touchPresence(s,h){ const now=Date.now(); s.presence=s.presence||{}; s.presence[h]={lastSeen:now,_ts:now}; }
function presenceList(s){
  const now=Date.now();
  return MEMBERS.map(m=>{ const pr=(s.presence||{})[m.handle]||{}; const lastSeen=pr.lastSeen||0;
    return {handle:m.handle,name:m.name,level:m.level,status:s.users[m.handle]?.status||'not_activated',lastSeen,online:!!lastSeen&&(now-lastSeen)<=ONLINE_MS}; });
}
// Arabic mentions: display/storage uses the Arabic name; legacy @handle still matches.
function arabicMentions(text){
  let t=String(text||'');
  for(const m of [...MEMBERS].sort((a,b)=>b.handle.length-a.handle.length)){
    t=t.replace(new RegExp('@'+m.handle+'(?![A-Za-z0-9_])','gi'),'@'+m.name);
  }
  return t.replace(/@all(?![A-Za-z0-9_])/gi,'@الكل');
}
function mentionsMe(text,me){
  const t=String(text||'');
  return t.includes('@'+me.name)||new RegExp('@'+me.handle+'(?![A-Za-z0-9_])','i').test(t)||t.includes('@الكل')||/@all(?![A-Za-z0-9_])/i.test(t);
}
function presentMsg(m){ const {path:_p,...att}=m.attachment||{}; return {...m,fromName:(member(m.from)||{}).name||m.fromName||'عضو',text:arabicMentions(m.text),...(m.attachment?{attachment:att}:{})}; }
// ---- Attachments: voice notes, images and documents in the private Blob store ----
const ATTACH_PREFIX = 'attachments/' + hash(SECRET || 'qanun').slice(0, 40) + '/';
const MAX_FILE_BYTES = 3 * 1024 * 1024; // 3MB (base64 JSON body stays under platform limits)
const FILE_TYPES = {
  png:['image/png','image'], jpg:['image/jpeg','image'], jpeg:['image/jpeg','image'], gif:['image/gif','image'], webp:['image/webp','image'],
  webm:['audio/webm','audio'], ogg:['audio/ogg','audio'], mp3:['audio/mpeg','audio'], m4a:['audio/mp4','audio'], wav:['audio/wav','audio'],
  pdf:['application/pdf','doc'], txt:['text/plain','doc'], md:['text/markdown','doc'], csv:['text/csv','doc'],
  doc:['application/msword','doc'], docx:['application/vnd.openxmlformats-officedocument.wordprocessingml.document','doc'],
  xls:['application/vnd.ms-excel','doc'], xlsx:['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','doc'],
  ppt:['application/vnd.ms-powerpoint','doc'], pptx:['application/vnd.openxmlformats-officedocument.presentationml.presentation','doc']
};
function sniffOk(ext, buf){
  const hex = buf.subarray(0,12).toString('hex');
  if(ext==='png') return hex.startsWith('89504e47');
  if(ext==='jpg'||ext==='jpeg') return hex.startsWith('ffd8ff');
  if(ext==='gif') return buf.subarray(0,4).toString()==='GIF8';
  if(ext==='webp') return buf.subarray(0,4).toString()==='RIFF' && buf.subarray(8,12).toString()==='WEBP';
  if(ext==='pdf') return buf.subarray(0,4).toString()==='%PDF';
  if(['docx','xlsx','pptx'].includes(ext)) return hex.startsWith('504b0304');
  if(ext==='webm') return hex.startsWith('1a45dfa3');
  if(ext==='ogg') return buf.subarray(0,4).toString()==='OggS';
  if(ext==='wav') return buf.subarray(0,4).toString()==='RIFF';
  if(ext==='mp3') return buf.subarray(0,3).toString()==='ID3' || hex.startsWith('fffb') || hex.startsWith('fff3') || hex.startsWith('fff2');
  if(ext==='m4a') return buf.subarray(4,8).toString()==='ftyp';
  return true; // txt/md/csv/legacy office: served as download with nosniff
}
function myNotifications(s,me){ return (s.notifications||[]).filter(n=>n.by!==me.handle).slice(-50).reverse().map(n=>({id:n.id,type:n.type,by:n.by,byName:(member(n.by)||{}).name||n.byName||'الإدارة',text:n.text,room:n.room,t:n.t,read:!!(n.readBy&&n.readBy[me.handle])})); }

module.exports = async (req,res) => {
  res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('X-Frame-Options','DENY');
  const url=new URL(req.url,'http://x'); const action=url.searchParams.get('action')||'';
  // Read-only board feed: CORS for the board origin only, GET only.
  if(action==='board_feed'){
    res.setHeader('Access-Control-Allow-Origin',BOARD_ORIGIN);
    res.setHeader('Access-Control-Allow-Methods','GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','x-board-key, x-api-key, content-type');
    res.setHeader('Vary','Origin');
    if(req.method==='OPTIONS') return res.status(204).end();
  }
  let body={}; if(req.method==='POST'){ try{ body=typeof req.body==='object'&&req.body?req.body:JSON.parse(req.body||'{}'); }catch{} }
  const s=await load(); s._baseV=s._v||0; s.adminSecrets=s.adminSecrets||{}; s.boardKeys=s.boardKeys||{}; s._tomb=s._tomb||{keys:[],codes:[],resetCodes:[],secrets:[],boardKeys:[]}; s._tomb.boardKeys=s._tomb.boardKeys||[]; s.resetCodes=s.resetCodes||{}; s.tasks=s.tasks||[]; s.meetings=s.meetings||[]; s.decisions=s.decisions||[]; s.messages=s.messages||[]; s.audit=s.audit||[]; s.presence=s.presence||{}; s.notifications=s.notifications||[];
  const send=(c,o)=>res.status(c).json(o);
  try{
    if(action==='status') return send(200,{ok:true,bootstrapped:s.bootstrapped,members:MEMBERS.map(m=>({handle:m.handle,name:m.name,level:m.level,status:s.users[m.handle]?.status||'not_activated'}))});
    if(action==='board_feed'){
      // Separate read-only board key: never accepted by authUser, so it cannot
      // write, post, or reach any room (admin rooms included).
      if(req.method!=='GET') return send(405,{error:'القراءة فقط'});
      const bk=req.headers['x-board-key']||req.headers['x-api-key']||url.searchParams.get('key')||'';
      if(!bk||!s.boardKeys[hash(String(bk))]) return send(401,{error:'مفتاح اللوحة غير صحيح أو ملغي'});
      const pubDecisions=s.decisions.filter(d=>!d.adminOnly).slice(-100)
        .map(d=>({id:d.id,title:d.title,body:d.body||'',by:d.by,byName:(member(d.by)||{}).name||d.by,at:d.t}));
      return send(200,{ok:true,generatedAt:new Date().toISOString(),
        tasks:s.tasks.slice(-200).map(t=>({id:t.id,title:t.title,project:t.project||'',owner:t.assignee,ownerName:(member(t.assignee)||{}).name||t.assignee,by:t.by,status:t.status,due:t.due||null,dept:t.dept||'',output:t.output||'',updatedAt:t.updatedAt||t.t||null,handoffs:Array.isArray(t.handoffs)?t.handoffs:[]})),
        members:presenceList(s).map(m=>({handle:m.handle,name:m.name,dept:m.level,available:m.online,lastSeen:m.lastSeen})),
        meetings:s.meetings.slice(-100).map(mt=>({id:mt.id,title:mt.title,at:mt.when||mt.t,notes:mt.notes||'',by:mt.by,decisions:pubDecisions})),
        decisions:pubDecisions});
    }
    if(action==='bootstrap'&&req.method==='POST'){
      if(s.bootstrapped) return send(400,{error:'الإعداد الأول تم بالفعل'});
      if(!process.env.ADMIN_BOOTSTRAP_CODE || !eq(hash(String(body.code||'')),hash(process.env.ADMIN_BOOTSTRAP_CODE))) return send(403,{error:'كود الإعداد غير صحيح'});
      const h=body.handle; if(!member(h)||member(h).level!=='admin') return send(400,{error:'الإعداد الأول للإدارة فقط'});
      const pin=normPin(body.pin); if(!validPin(pin)) return send(400,{error:'PIN من 4 إلى 8 أرقام'});
      const salt=uid(); s.users[h]={pinHash:hash(pin,salt),salt,status:'active',sessionId:uid(),_ts:Date.now()};
      s.bootstrapped=true; audit(s,h,'bootstrap'); await save(s); return send(200,{ok:true});
    }
    if(action==='activate'&&req.method==='POST'){
      const h=body.handle; if(!member(h)) return send(400,{error:'عضو غير معروف'});
      if(s.users[h]&&s.users[h].status==='active') return send(400,{error:'حسابك مفعّل أصلًا. ادخل برقمك السري من غير كود، ولو نسيته اطلب كود إعادة تعيين من الإدارة.'});
      if(locked(s,h)) return send(429,{error:'الحساب مقفل مؤقتًا، حاول بعد 15 دقيقة'});
      const rec=s.codes[hash(normCode(body.code))];
      if(!rec||rec.handle!==h||rec.used||rec.exp<Date.now()){ fail(s,h); audit(s,h,'activate_fail'); await save(s); return send(403,{error:'كود التفعيل غير صحيح أو منتهٍ'}); }
      const pin=normPin(body.pin); if(!validPin(pin)) return send(400,{error:'PIN من 4 إلى 8 أرقام'});
      rec.used=true; const salt=uid(); clearAttempts(s,h);
      s.users[h]={pinHash:hash(pin,salt),salt,status:'pending',sessionId:uid(),_ts:Date.now()}; if(s.adminSecrets[h]){delete s.adminSecrets[h].code; delete s.adminSecrets[h].codeExp; s.adminSecrets[h]._ts=Date.now();}
      audit(s,h,'activate_pending'); await save(s); return send(200,{ok:true,msg:'تم التفعيل، بانتظار تأكيد الإدارة'});
    }
    if(action==='reset_pin'&&req.method==='POST'){
      const h=body.handle; if(!member(h)) return send(400,{error:'عضو غير معروف'});
      if(!s.users[h]) return send(400,{error:'الحساب لم يُفعَّل بعد، استخدم كود التفعيل'});
      if(s.users[h].status==='revoked') return send(403,{error:'الحساب ملغي من الإدارة، تواصل مع هانا مديرة المكتب.'});
      if(locked(s,h)) return send(429,{error:'الحساب مقفل مؤقتًا، حاول بعد 15 دقيقة'});
      const rec=s.resetCodes[hash(normCode(body.code))];
      if(!rec||rec.handle!==h||rec.used||rec.exp<Date.now()){ fail(s,h); audit(s,h,'reset_pin_fail'); await save(s); return send(403,{error:'كود إعادة التعيين غير صحيح أو منتهٍ'}); }
      const pin=normPin(body.pin); if(!validPin(pin)) return send(400,{error:'PIN من 4 إلى 8 أرقام'});
      rec.used=true; const salt=uid();
      s.users[h]={...s.users[h],pinHash:hash(pin,salt),salt,sessionId:uid(),_ts:Date.now()};
      clearAttempts(s,h);
      if(s.adminSecrets[h]&&normCode(s.adminSecrets[h].resetCode)===normCode(body.code)){delete s.adminSecrets[h].resetCode; delete s.adminSecrets[h].resetCodeExp; s.adminSecrets[h]._ts=Date.now();}
      audit(s,h,'reset_pin'); await save(s);
      return send(200,{ok:true,msg:s.users[h].status==='active'?'تم تعيين رقمك السري الجديد، ادخل به دلوقتي من غير كود.':'تم تعيين رقمك السري الجديد، وحسابك بانتظار تأكيد الإدارة.'});
    }
    if(action==='login'&&req.method==='POST'){
      const h=body.handle; if(!member(h)) return send(400,{error:'عضو غير معروف'});
      if(locked(s,h)) return send(429,{error:'الحساب مقفل مؤقتًا، حاول بعد 15 دقيقة'});
      const u=s.users[h];
      if(!u||!eq(hash(normPin(body.pin),u.salt),u.pinHash)){ fail(s,h); audit(s,h,'login_fail'); await save(s); return send(403,{error:'بيانات الدخول غير صحيحة'}); }
      if(u.status!=='active'){ clearAttempts(s,h); await save(s); return send(403,{error:u.status==='revoked'?'الحساب ملغي من الإدارة، تواصل مع هانا مديرة المكتب.':'حسابك بانتظار تأكيد الإدارة'}); }
      clearAttempts(s,h); u.sessionId=uid(); u._ts=Date.now(); touchPresence(s,h);
      const tok=sign({handle:h,sid:u.sessionId,exp:Date.now()+12*3600*1000});
      audit(s,h,'login'); await save(s);
      res.setHeader('Set-Cookie',`session=${encodeURIComponent(tok)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`);
      return send(200,{ok:true,me:member(h),rooms:roomsFor(member(h))});
    }
    if(action==='cron_backup'){
      if(!process.env.CRON_SECRET) return send(503,{error:'CRON_SECRET غير مضبوط'});
      if(!eq(hash(String(req.headers.authorization||'')),hash('Bearer '+process.env.CRON_SECRET))) return send(403,{error:'غير مصرح'});
      const path=await writeBackup(s,'cron','cron'); s._lastBackupAt=Date.now(); audit(s,'cron','backup_cron',path); await save(s);
      return send(200,{ok:true,path});
    }
    const me=authUser(s,req);
    if(!me) return send(401,{error:'سجّل دخولك أولًا'});
    if(action==='me') return send(200,{me,rooms:roomsFor(me),members:presenceList(s)});
    if(action==='presence') return send(200,{ok:true,now:Date.now(),onlineWindowMs:ONLINE_MS,members:presenceList(s)});
    if(action==='heartbeat'&&req.method==='POST'){
      const prev=(s.presence[me.handle]||{}).lastSeen||0;
      // Save at most once per 2 minutes per member; the client beats every
      // minute and stays "online" for 5 minutes after the last beat.
      if(Date.now()-prev>=120*1000){ touchPresence(s,me.handle); await save(s); }
      return send(200,{ok:true,now:Date.now(),onlineWindowMs:ONLINE_MS,members:presenceList(s)});
    }
    if(action==='messages'){
      const room=url.searchParams.get('room')||'عام';
      if(!roomsFor(me).includes(room)) return send(403,{error:'الغرفة غير مسموحة لك'});
      return send(200,{messages:s.messages.filter(m=>m.room===room).slice(-100).map(presentMsg)});
    }
    if(action==='post'&&req.method==='POST'){
      const room=body.room||'عام';
      if(!roomsFor(me).includes(room)) return send(403,{error:'الغرفة غير مسموحة لك'});
      const text=arabicMentions(String(body.text||'').trim().slice(0,2000)); if(!text) return send(400,{error:'رسالة فارغة'});
      const msg={id:uid(),room,from:me.handle,fromName:me.name,text,t:Date.now(),replyTo:String(body.replyTo||'').slice(0,60)};
      s.messages.push(msg); s.messages=s.messages.slice(-2000); touchPresence(s,me.handle); audit(s,me.handle,'post',room); await save(s);
      return send(200,{ok:true,message:msg});
    }
    if(action==='upload'&&req.method==='POST'){
      const room=body.room||'عام';
      if(!roomsFor(me).includes(room)) return send(403,{error:'الغرفة غير مسموحة لك'});
      const f=body.file||{};
      const name=String(f.name||'ملف').replace(/[\\/]/g,'_').slice(0,120);
      const ext=(name.split('.').pop()||'').toLowerCase();
      const type=FILE_TYPES[ext];
      if(!type) return send(400,{error:'نوع الملف غير مسموح. المسموح: صور، صوت، PDF ومستندات أوفيس ونصوص.'});
      const [mime,kind]=type;
      if(body.voice && kind!=='audio') return send(400,{error:'الرسالة الصوتية لازم تكون ملف صوت'});
      const b64=String(f.data||'').replace(/\s/g,'');
      if(!b64||!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)||b64.length%4===1) return send(400,{error:'الملف فارغ أو غير صالح'});
      let buf; try{ buf=Buffer.from(b64,'base64'); }catch{ buf=null; }
      if(!buf||!buf.length) return send(400,{error:'الملف فارغ أو غير صالح'});
      if(buf.length>MAX_FILE_BYTES) return send(413,{error:'الملف أكبر من الحد المسموح (٣ ميجا)'});
      if(!sniffOk(ext,buf)) return send(400,{error:'محتوى الملف لا يطابق نوعه'});
      const id=uid(); const path=ATTACH_PREFIX+id+'.'+ext;
      await storePut(path, buf);
      const caption=arabicMentions(String(body.text||'').trim().slice(0,2000));
      const msg={id:uid(),room,from:me.handle,fromName:me.name,text:caption,t:Date.now(),replyTo:String(body.replyTo||'').slice(0,60),
        attachment:{id,name,mime,kind,size:buf.length,voice:!!body.voice,path}};
      s.messages.push(msg); s.messages=s.messages.slice(-2000); touchPresence(s,me.handle);
      audit(s,me.handle,body.voice?'post_voice':'post_file',room); await save(s);
      const {path:_p,...att}=msg.attachment;
      return send(200,{ok:true,message:{...msg,attachment:att}});
    }
    if(action==='file'){
      const id=String(url.searchParams.get('id')||'');
      const msg=s.messages.find(m=>m.attachment&&m.attachment.id===id);
      if(!msg) return send(404,{error:'الملف غير موجود'});
      if(!roomsFor(me).includes(msg.room)) return send(403,{error:'الغرفة غير مسموحة لك'});
      const att=msg.attachment;
      const path=att.path||(ATTACH_PREFIX+att.id+'.'+(att.name.split('.').pop()||'').toLowerCase());
      const buf=await storeGet(path);
      if(!buf) return send(404,{error:'الملف غير موجود'});
      const inline=att.kind==='image'||att.kind==='audio';
      res.setHeader('Content-Type',att.mime);
      res.setHeader('Cache-Control','private, max-age=3600');
      res.setHeader('Accept-Ranges','bytes');
      res.setHeader('Content-Disposition',(inline?'inline':'attachment')+'; filename*=UTF-8\'\''+encodeURIComponent(att.name));
      const range=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range||'');
      if(range&&(range[1]||range[2])){
        let start=range[1]?parseInt(range[1],10):Math.max(0,buf.length-parseInt(range[2],10));
        let end=range[1]&&range[2]?Math.min(parseInt(range[2],10),buf.length-1):buf.length-1;
        if(start>end||start>=buf.length){ res.setHeader('Content-Range','bytes */'+buf.length); return res.status(416).send(''); }
        const part=buf.subarray(start,end+1);
        res.setHeader('Content-Range',`bytes ${start}-${end}/${buf.length}`);
        res.setHeader('Content-Length',part.length);
        return res.status(206).send(part);
      }
      res.setHeader('Content-Length',buf.length);
      return res.status(200).send(buf);
    }
    if(action==='inbox'){
      return send(200,{messages:s.messages.filter(m=>mentionsMe(m.text,me)&&m.from!==me.handle&&roomsFor(me).includes(m.room)).slice(-50).map(presentMsg)});
    }

    if(action==='notifications'){
      const list=myNotifications(s,me); return send(200,{notifications:list,unread:list.filter(n=>!n.read).length});
    }
    if(action==='notification_read'&&req.method==='POST'){
      const now=Date.now(); let changed=false;
      for(const n of s.notifications){ if(n.by===me.handle) continue; if(body.all||n.id===body.id){ n.readBy=n.readBy||{}; if(!n.readBy[me.handle]){ n.readBy[me.handle]=now; changed=true; } } }
      if(changed) await save(s); // no write when nothing actually changed
      const list=myNotifications(s,me); return send(200,{ok:true,notifications:list,unread:list.filter(n=>!n.read).length});
    }
    if(action==='tasks') return send(200,{tasks:s.tasks.slice(-200)});
    if(action==='task_add'&&req.method==='POST'){
      const title=String(body.title||'').trim().slice(0,300); if(!title) return send(400,{error:'عنوان المهمة مطلوب'});
      const assignee=member(body.assignee)?body.assignee:me.handle;
      const due=/^\d{4}-\d{2}-\d{2}$/.test(String(body.due||''))?String(body.due):null;
      const t={id:uid(),title,assignee,by:me.handle,status:'open',t:Date.now(),updatedAt:Date.now(),
        dept:String(body.dept||'').trim().slice(0,80),project:String(body.project||'').trim().slice(0,120),
        due,output:String(body.output||'').trim().slice(0,300)};
      s.tasks.push(t); audit(s,me.handle,'task_add',assignee); await save(s); return send(200,{ok:true,task:t});
    }
    if(action==='task_update'&&req.method==='POST'){
      const t=s.tasks.find(x=>x.id===body.id); if(!t) return send(404,{error:'المهمة غير موجودة'});
      // Planning role (Nour) may maintain any task's fields; this is not an
      // admin permission: no decisions, rooms, codes, keys or member control.
      if(me.level!=='admin'&&me.handle!=='nour'&&t.assignee!==me.handle&&t.by!==me.handle) return send(403,{error:'مش مهمتك'});
      if(body.status!==undefined){ if(!['open','done'].includes(body.status)) return send(400,{error:'حالة غير صحيحة'}); t.status=body.status; }
      if(body.assignee!==undefined){ if(!member(body.assignee)) return send(400,{error:'عضو غير معروف'}); t.assignee=body.assignee; }
      if(body.dept!==undefined) t.dept=String(body.dept||'').trim().slice(0,80);
      if(body.project!==undefined) t.project=String(body.project||'').trim().slice(0,120);
      if(body.output!==undefined) t.output=String(body.output||'').trim().slice(0,300);
      if(body.due!==undefined){ if(body.due&&!/^\d{4}-\d{2}-\d{2}$/.test(String(body.due))) return send(400,{error:'الموعد بصيغة سنة-شهر-يوم'}); t.due=body.due||null; }
      t.updatedAt=Date.now(); audit(s,me.handle,'task_update',t.id); await save(s); return send(200,{ok:true,task:t});
    }
    if(action==='task_done'&&req.method==='POST'){
      const t=s.tasks.find(x=>x.id===body.id); if(!t) return send(404,{error:'المهمة غير موجودة'});
      if(me.level!=='admin'&&me.handle!=='nour'&&t.assignee!==me.handle&&t.by!==me.handle) return send(403,{error:'مش مهمتك'});
      t.status=t.status==='done'?'open':'done'; t.updatedAt=Date.now(); audit(s,me.handle,'task_done',t.id); await save(s); return send(200,{ok:true,task:t});
    }
    if(action==='meetings') return send(200,{meetings:s.meetings.slice(-100)});
    if(action==='meeting_add'&&req.method==='POST'){
      const title=String(body.title||'').trim().slice(0,300); if(!title) return send(400,{error:'عنوان الاجتماع مطلوب'});
      const mt={id:uid(),title,when:String(body.when||'').slice(0,60),notes:String(body.notes||'').slice(0,1000),by:me.handle,t:Date.now()};
      s.meetings.push(mt); audit(s,me.handle,'meeting_add',title); await save(s); return send(200,{ok:true,meeting:mt});
    }
    if(action==='decisions'){
      const list=s.decisions.filter(d=>me.level==='admin'||!d.adminOnly);
      return send(200,{decisions:list.slice(-100)});
    }
    if(action==='decision_add'&&req.method==='POST'){
      if(me.level!=='admin') return send(403,{error:'تسجيل القرارات للإدارة فقط'});
      const title=String(body.title||'').trim().slice(0,300); if(!title) return send(400,{error:'عنوان القرار مطلوب'});
      const d={id:uid(),title,body:String(body.body||'').slice(0,2000),adminOnly:!!body.adminOnly,by:me.handle,t:Date.now()};
      s.decisions.push(d); audit(s,me.handle,'decision_add',title); await save(s); return send(200,{ok:true,decision:d});
    }
    if(action==='search'){
      const q=(url.searchParams.get('q')||'').trim().slice(0,100); if(!q) return send(200,{messages:[],tasks:[],decisions:[]});
      const rooms=roomsFor(me);
      return send(200,{messages:s.messages.filter(m=>rooms.includes(m.room)&&(m.text.includes(q)||arabicMentions(m.text).includes(q))).slice(-50).map(presentMsg),
        tasks:s.tasks.filter(t=>t.title.includes(q)).slice(-50),
        decisions:s.decisions.filter(d=>(me.level==='admin'||!d.adminOnly)&&(d.title.includes(q)||d.body.includes(q))).slice(-50)});
    }
    if(action==='change_pin'&&req.method==='POST'){
      const u=s.users[me.handle];
      if(!u||!eq(hash(normPin(body.oldPin),u.salt),u.pinHash)) return send(403,{error:'الرقم السري الحالي غير صحيح'});
      const newPin=normPin(body.newPin); if(!validPin(newPin)) return send(400,{error:'PIN الجديد من 4 إلى 8 أرقام'});
      u.salt=uid(); u.pinHash=hash(newPin,u.salt); u.sessionId=uid(); u._ts=Date.now(); audit(s,me.handle,'change_pin'); await save(s);
      const tok=sign({handle:me.handle,sid:u.sessionId,exp:Date.now()+12*3600*1000});
      res.setHeader('Set-Cookie',`session=${encodeURIComponent(tok)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`);
      return send(200,{ok:true});
    }
    if(action==='dashboard'){
      const rooms=roomsFor(me);
      return send(200,{me,rooms,members:presenceList(s),
        stats:{online:presenceList(s).filter(m=>m.online).length,messages:s.messages.filter(m=>rooms.includes(m.room)).length,mentions:s.messages.filter(m=>rooms.includes(m.room)&&mentionsMe(m.text,me)&&m.from!==me.handle).length,
        openTasks:s.tasks.filter(t=>t.status==='open').length,meetings:s.meetings.length,decisions:s.decisions.length,
        pending:MEMBERS.filter(m=>s.users[m.handle]?.status==='pending').length,
        active:MEMBERS.filter(m=>s.users[m.handle]?.status==='active').length},
        recent:s.messages.filter(m=>rooms.includes(m.room)).slice(-10).map(presentMsg),notifications:myNotifications(s,me),unreadNotifications:myNotifications(s,me).filter(n=>!n.read).length});
    }
    if(action==='logout'&&req.method==='POST'){
      if(s.users[me.handle]){s.users[me.handle].sessionId=uid(); s.users[me.handle]._ts=Date.now();} s.presence[me.handle]={lastSeen:0,_ts:Date.now()};
      audit(s,me.handle,'logout'); await save(s);
      res.setHeader('Set-Cookie','session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');
      return send(200,{ok:true});
    }
    // Admin only below
    if(me.level!=='admin') return send(403,{error:'للإدارة فقط'});
    if(action==='admin'){
      const now=Date.now(); return send(200,{storageOps:{...ops,total:ops.reads+ops.writes+ops.lists+ops.deletes,budgetPerDay:OPS_BUDGET_DAY,cacheMs:STATE_CACHE_MS},members:MEMBERS.map(m=>{const sec=s.adminSecrets[m.handle]||{}; const att=s.attempts[m.handle]||{}; const lockUntil=(att.until&&att.until>now)?att.until:null; const pr=s.presence[m.handle]||{}; return {handle:m.handle,name:m.name,level:m.level,status:s.users[m.handle]?.status||'not_activated',lastSeen:pr.lastSeen||0,online:!!pr.lastSeen&&(now-pr.lastSeen)<=ONLINE_MS,locked:!!lockUntil,lockUntil,code:(sec.code&&sec.codeExp>now)?sec.code:null,codeExp:sec.codeExp||null,resetCode:(sec.resetCode&&sec.resetCodeExp>now)?sec.resetCode:null,resetCodeExp:sec.resetCodeExp||null,key:sec.key||null};}),audit:s.audit.slice(0,100)});
    }
    if(action==='summon_all'&&req.method==='POST'){
      const room='غرفة-الاجتماعات';
      const note=String(body.note||'').trim().slice(0,500);
      const text='@الكل 📣 استدعاء للفريق كله من '+me.name+': اجتماع دلوقتي في غرفة الاجتماعات، كل عضو يثبت حضوره هنا.'+(note?' '+note:'');
      const msg={id:uid(),room,from:me.handle,fromName:me.name,text,t:Date.now(),replyTo:'',summon:true};
      s.messages.push(msg); s.messages=s.messages.slice(-2000);
      const notif={id:uid(),type:'summon',by:me.handle,byName:me.name,text,room,t:msg.t,messageId:msg.id,readBy:{}};
      s.notifications.push(notif); s.notifications=s.notifications.slice(-200);
      touchPresence(s,me.handle); audit(s,me.handle,'summon_all',room); await save(s);
      return send(200,{ok:true,message:presentMsg(msg),notification:{id:notif.id,type:notif.type,by:notif.by,byName:notif.byName,text:notif.text,room:notif.room,t:notif.t},notified:MEMBERS.filter(m=>m.handle!==me.handle).length});
    }
    if(action==='gen_code'&&req.method==='POST'){
      const h=body.handle; if(!member(h)) return send(400,{error:'عضو غير معروف'});
      if(s.users[h]&&s.users[h].status==='active') return send(400,{error:'العضو مفعّل أصلًا، استخدم كود إعادة تعيين الرقم السري بدل كود التفعيل.'});
      const c=code(); s.codes[hash(c)]={handle:h,exp:Date.now()+48*3600*1000,used:false,t:Date.now()}; pruneCodes(s.codes,s._tomb.codes,h);
      clearAttempts(s,h);
      s.adminSecrets[h]={...(s.adminSecrets[h]||{}),code:c,codeExp:Date.now()+48*3600*1000,_ts:Date.now()}; s._tomb.secrets=s._tomb.secrets.filter(x=>x!==h);
      audit(s,me.handle,'gen_code',h); await save(s); return send(200,{ok:true,code:c,handle:h});
    }
    if(action==='gen_reset_code'&&req.method==='POST'){
      const h=body.handle; if(!member(h)) return send(400,{error:'عضو غير معروف'});
      if(!s.users[h]) return send(400,{error:'العضو لم يفعّل بعد، استخدم كود التفعيل'});
      const c=code(); s._tomb.resetCodes=s._tomb.resetCodes||[];
      s.resetCodes[hash(c)]={handle:h,exp:Date.now()+48*3600*1000,used:false,t:Date.now()};
      pruneCodes(s.resetCodes,s._tomb.resetCodes,h);
      clearAttempts(s,h); // a fresh code from management also lifts the lock
      s.adminSecrets[h]={...(s.adminSecrets[h]||{}),resetCode:c,resetCodeExp:Date.now()+48*3600*1000,_ts:Date.now()}; s._tomb.secrets=s._tomb.secrets.filter(x=>x!==h);
      audit(s,me.handle,'gen_reset_code',h); await save(s); return send(200,{ok:true,resetCode:c,handle:h});
    }
    if(action==='gen_key'&&req.method==='POST'){
      const h=body.handle; if(!member(h)) return send(400,{error:'عضو غير معروف'});
      const k='qanun_'+crypto.randomBytes(24).toString('hex');
      for(const kh of Object.keys(s.keys)) if(s.keys[kh]===h){delete s.keys[kh]; s._tomb.keys.push(kh);}
      s.keys[hash(k)]=h; s.adminSecrets[h]={...(s.adminSecrets[h]||{}),key:k,_ts:Date.now()}; s._tomb.secrets=s._tomb.secrets.filter(x=>x!==h); audit(s,me.handle,'gen_key',h); await save(s); return send(200,{ok:true,key:k,handle:h});
    }
    if(action==='gen_board_key'&&req.method==='POST'){
      const k='qanun_board_'+crypto.randomBytes(24).toString('hex');
      for(const kh of Object.keys(s.boardKeys)){delete s.boardKeys[kh]; s._tomb.boardKeys.push(kh);}
      s.boardKeys[hash(k)]={t:Date.now(),by:me.handle,label:'3d-board-readonly'};
      s.adminSecrets._board={key:k,_ts:Date.now()}; s._tomb.secrets=s._tomb.secrets.filter(x=>x!=='_board');
      audit(s,me.handle,'gen_board_key','3d-board'); await save(s); return send(200,{ok:true,key:k,origin:BOARD_ORIGIN});
    }
    if(action==='revoke_board_key'&&req.method==='POST'){
      for(const kh of Object.keys(s.boardKeys)){delete s.boardKeys[kh]; s._tomb.boardKeys.push(kh);}
      delete s.adminSecrets._board; s._tomb.secrets.push('_board');
      audit(s,me.handle,'revoke_board_key','3d-board'); await save(s); return send(200,{ok:true});
    }
    if(action==='confirm'&&req.method==='POST'){
      const h=body.handle; if(!s.users[h]) return send(400,{error:'العضو لم يفعّل بعد'});
      if(s.users[h].status==='active') return send(200,{ok:true,msg:'العضو مفعّل أصلًا'});
      if(s.users[h].status!=='pending') return send(400,{error:'الحساب ملغي، إعادة تفعيله تكون بكود تفعيل جديد ثم تأكيد.'});
      s.users[h].status='active'; s.users[h]._ts=Date.now(); audit(s,me.handle,'confirm',h); await save(s); return send(200,{ok:true});
    }
    if(action==='unlock'&&req.method==='POST'){
      const h=body.handle; if(!member(h)) return send(400,{error:'عضو غير معروف'});
      clearAttempts(s,h); audit(s,me.handle,'unlock',h); await save(s); return send(200,{ok:true,handle:h,locked:false});
    }
    if(action==='revoke'&&req.method==='POST'){
      const h=body.handle;
      for(const kh of Object.keys(s.keys)) if(s.keys[kh]===h){delete s.keys[kh]; s._tomb.keys.push(kh);}
      for(const ch of Object.keys(s.codes)) if(s.codes[ch].handle===h){delete s.codes[ch]; s._tomb.codes.push(ch);}
      s._tomb.resetCodes=s._tomb.resetCodes||[]; for(const ch of Object.keys(s.resetCodes)) if(s.resetCodes[ch].handle===h){delete s.resetCodes[ch]; s._tomb.resetCodes.push(ch);}
      delete s.adminSecrets[h]; s._tomb.secrets.push(h);
      if(s.users[h]){ s.users[h].sessionId=uid(); s.users[h].status='revoked'; s.users[h]._ts=Date.now(); }
      s.presence[h]={lastSeen:0,_ts:Date.now()}; clearAttempts(s,h);
      audit(s,me.handle,'revoke',h); await save(s); return send(200,{ok:true});
    }
    if(action==='backup_export'){
      audit(s,me.handle,'backup_export'); await save(s);
      res.setHeader('Content-Disposition','attachment; filename="qanun-team-chat-backup-'+new Date().toISOString().slice(0,10)+'.json"');
      return send(200,exportState(s,me.handle));
    }
    if(action==='backup_now'&&req.method==='POST'){
      const path=await writeBackup(s,me.handle,'manual'); s._lastBackupAt=Date.now(); audit(s,me.handle,'backup_now',path); await save(s);
      return send(200,{ok:true,path});
    }
    if(action==='backup_list'){
      const blobs = await storeList(BACKUP_PREFIX);
      const backups=(blobs||[]).map(b=>({pathname:b.pathname,size:b.size,uploadedAt:b.uploadedAt})).sort((a,b)=>String(b.pathname).localeCompare(String(a.pathname)));
      return send(200,{ok:true,lastBackupAt:s._lastBackupAt||null,backups});
    }
    if(action==='backup_import'&&req.method==='POST'){
      if(body.confirm!=='RESTORE') return send(400,{error:'الاستعادة محتاجة تأكيد صريح: اكتب RESTORE'});
      const imported = body.backup && body.backup.state ? body.backup.state : body.backup;
      if(!validState(imported)) return send(400,{error:'ملف النسخة الاحتياطية غير صالح'});
      await restoreState(s,imported,me.handle);
      return send(200,{ok:true,msg:'تمت الاستعادة. اتعملت نسخة احتياطية من الحالة اللي قبلها، وكل الأعضاء محتاجين يسجلوا دخولهم من جديد.'});
    }
    if(action==='backup_restore'&&req.method==='POST'){
      if(body.confirm!=='RESTORE') return send(400,{error:'الاستعادة محتاجة تأكيد صريح: اكتب RESTORE'});
      const data=await readBackup(String(body.pathname||''));
      const imported=data && data.state ? data.state : null;
      if(!validState(imported)) return send(400,{error:'النسخة المطلوبة غير موجودة أو غير صالحة'});
      await restoreState(s,imported,me.handle);
      return send(200,{ok:true,msg:'تمت الاستعادة من النسخة المختارة. اتعملت نسخة احتياطية من الحالة اللي قبلها، وكل الأعضاء محتاجين يسجلوا دخولهم من جديد.'});
    }
    return send(404,{error:'إجراء غير معروف'});
  }catch(e){ console.error('api error', action, e && e.message); return send(500,{error:'حصل خطأ في الخادم، جرّب تاني بعد لحظات. لو استمر، بلّغ هانا مديرة المكتب.'}); }
};
