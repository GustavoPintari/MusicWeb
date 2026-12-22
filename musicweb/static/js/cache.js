// Pre-loading for "Este dispositivo": the tracks of the queue are downloaded whole, one at a time, and played from
// this device, so a slow or unstable connection (Wi-Fi, a Tailscale relay) causes a wait before a track instead of
// stalls in the middle of it. A dropped download continues where it stopped (HTTP Range).
//   normal:          the next tracks are downloaded while one plays; a track not ready yet is streamed as before
//   "Rede instável": the whole queue is downloaded, and a track only starts once it is all on this device
// Files are kept in the browser's Cache Storage (on disk) when the page is https or localhost, else in memory
// (then only the current and next tracks). Radio is never pre-loaded.
// Plain script (no modules): the files share one global scope and load in order (see index.html).

const PC={
  slow:false,                 // "Rede instável"
  mem:new Map(),              // tid -> Blob (memory fallback)
  sizes:{},                   // tid -> bytes stored in Cache Storage (newest last), to keep it under MAX
  want:[],                    // tids to download, in order
  job:null,                   // {tid, got, total}
  waiting:null,               // tid the player waits for ("Rede instável")
  url:null,                   // object URL playing now (revoked on the next track)
};
const PC_CACHE="musicweb-audio-v1",PC_MAX=1.5e9,PC_AHEAD=2,PC_MEM_KEEP=3;
const pcDisk=typeof caches!=="undefined"&&isSecureContext;
try{PC.slow=localStorage.getItem("slownet")==="1";PC.sizes=JSON.parse(localStorage.getItem("pcsizes")||"{}")}catch(e){}
const pcKey=tid=>"/api/stream/"+tid;
const pcSave=()=>{try{localStorage.setItem("pcsizes",JSON.stringify(PC.sizes))}catch(e){}};

async function pcGet(tid){                  // the whole file as a Blob, or null
  if(PC.mem.has(tid))return PC.mem.get(tid);
  if(!pcDisk||!(tid in PC.sizes))return null;
  try{const r=await (await caches.open(PC_CACHE)).match(pcKey(tid));return r?await r.blob():null}catch(e){return null}
}
async function pcPut(tid,blob){
  if(!pcDisk){
    PC.mem.set(tid,blob);
    const keep=new Set([L.queue[L.pos],...pcNextIds(PC_MEM_KEEP)]);   // memory: only what is about to play
    for(const k of PC.mem.keys())if(!keep.has(k))PC.mem.delete(k);
    return;
  }
  try{
    const c=await caches.open(PC_CACHE);
    await c.put(pcKey(tid),new Response(blob,{headers:{"Content-Type":blob.type||"application/octet-stream"}}));
    delete PC.sizes[tid];PC.sizes[tid]=blob.size;
    // over the limit: forget the oldest tracks that are not in the queue
    let total=Object.values(PC.sizes).reduce((s,n)=>s+n,0);const inQ=new Set(L.queue);
    for(const k of Object.keys(PC.sizes)){if(total<=PC_MAX)break;if(inQ.has(k))continue;total-=PC.sizes[k];delete PC.sizes[k];c.delete(pcKey(k))}
    pcSave();
  }catch(e){PC.mem.set(tid,blob)}           // disk full / not allowed: memory for now
}
function pcDrop(tid){                       // a stored copy that didn't play (e.g. downloaded before a server fix)
  PC.mem.delete(tid);
  if(pcDisk&&tid in PC.sizes){delete PC.sizes[tid];pcSave();caches.open(PC_CACHE).then(c=>c.delete(pcKey(tid))).catch(()=>{})}
}
const pcHas=tid=>PC.mem.has(tid)||pcDisk&&tid in PC.sizes;

function pcNextIds(n){                      // the tracks after the current one, in the order they will play
  const out=[];let p=L.pos;
  for(let i=0;i<L.queue.length&&out.length<n;i++){
    p=p+1>=L.queue.length?(L.repeat==="all"?0:-1):p+1;if(p<0)break;
    const tid=L.queue[p];if(tid!==L.queue[L.pos]&&!out.includes(tid))out.push(tid);
  }
  return out;
}

// what to download now: the current track (unless it is already streaming), then the next ones
function pcPlan(){
  if(mode!=="local"||L.pos<0)return;
  const cur=L.queue[L.pos],isTrack=tid=>tid&&!trackById[tid]?.t.radio;
  const list=[...(PC.waiting===cur?[cur]:[]),...pcNextIds(PC.slow?(pcDisk?L.queue.length:PC_MEM_KEEP):PC_AHEAD)].filter(t=>isTrack(t)&&!pcHas(t)&&t!==PC.job?.tid);
  PC.want=list;
  // the track to play now comes first: drop a download of another one (it is asked for again later)
  if(PC.job&&PC.waiting&&PC.job.tid!==PC.waiting)PC.job.ac.abort();
  if(list.length)pcRun();
  pcNote();
}

async function pcRun(){
  if(PC.running)return;PC.running=true;
  try{while(PC.want.length){
    const tid=PC.want.shift();if(pcHas(tid))continue;
    const job=PC.job={tid,got:0,total:0,ac:new AbortController()};pcNote();
    const blob=await pcDownload(job);
    PC.job=null;
    if(job.ac.signal.aborted){pcPlan();continue}
    if(blob){await pcPut(tid,blob);if(PC.waiting===tid){PC.waiting=null;const p=L.queue.indexOf(tid);if(p===L.pos)localPlay(L.queue,L.pos,PC.waitT||0,true)}}
    else if(PC.waiting===tid){PC.waiting=null;localPlay(L.queue,L.pos,PC.waitT||0,true,true)}   // gave up: stream it
    pcNote();
  }}finally{PC.running=false}
}

// downloads the whole file; on a dropped connection waits a little and asks for the rest (Range)
async function pcDownload(job){
  const parts=[];let type="",tries=0;
  while(tries<8){
    try{
      const r=await fetch(pcKey(job.tid),{headers:job.got?{Range:`bytes=${job.got}-`}:{},cache:"no-store",signal:job.ac.signal});
      if(job.got&&r.status!==206){parts.length=0;job.got=0}     // the server ignored the Range: start over
      if(!r.ok)throw new Error("HTTP "+r.status);
      type=r.headers.get("Content-Type")||type;
      const len=+r.headers.get("Content-Length")||0;if(!job.total||!job.got)job.total=job.got+len;
      const rd=r.body.getReader();
      for(;;){const {done,value}=await rd.read();if(done)break;parts.push(value);job.got+=value.length;pcNote()}
      if(!job.total||job.got>=job.total)return new Blob(parts,{type});
    }catch(e){if(job.ac.signal.aborted)return null}
    tries++;await new Promise(ok=>setTimeout(ok,Math.min(15000,1000*2**tries)));
  }
  return null;
}

// localPlay asks here first: an object URL of the downloaded file, "wait" ("Rede instável", not there yet),
// or null to stream it
async function pcSource(tid,t){
  if(PC.url){URL.revokeObjectURL(PC.url);PC.url=null}
  if(trackById[tid]?.t.radio)return null;
  const b=await pcGet(tid);
  if(b){PC.url=URL.createObjectURL(b);return PC.url}
  if(PC.slow){PC.waiting=tid;PC.waitT=t;return "wait"}
  return null;
}

// the line next to the output name: what is being downloaded
function pcNote(){
  if(mode!=="local")return;
  let s="";
  if(PC.job){const pct=PC.job.total?Math.floor(PC.job.got/PC.job.total*100):0,left=PC.want.length;
    s=(PC.waiting===PC.job.tid?T("Carregando a música… {p}%",{p:pct}):T("Baixando a próxima… {p}%",{p:pct}))+(left?" · "+T("mais {n}",{n:left}):"");}
  else if(PC.slow&&L.pos>=0&&L.queue.length>1&&L.queue.every(pcHas))s="✓ "+T("Fila toda neste dispositivo");
  if($("#note").textContent!==s)$("#note").textContent=s;
}

function slowShow(){const b=$("#slow");b.classList.toggle("on",PC.slow);b.setAttribute("aria-pressed",PC.slow)}
$("#slow").onclick=()=>{
  PC.slow=!PC.slow;try{localStorage.setItem("slownet",PC.slow?"1":"0")}catch(e){}
  slowShow();toast(PC.slow?T("Rede instável: o álbum é baixado antes de tocar"):T("Rede instável desligado"),2500);pcPlan();
};
slowShow();
