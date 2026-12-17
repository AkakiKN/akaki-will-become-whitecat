'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const readline = require('node:readline');
const {BinaryReader} = require('./parser');

async function pool(items, fn, workers = 8) {
  let next = 0;
  await Promise.all(Array.from({length: workers}, async () => {
    let completed = 0;
    while (next < items.length) {
      await fn(items[next++]);
      if (++completed % 16 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  }));
}

// Read modern stable database entries. Use filenames only within the Songs root.
async function catalog(root) {
  const maps = new Map();
  if (!root) return maps;
  try {
    const r = new BinaryReader(await fs.readFile(path.join(root,'osu!.db')));
    const version = r.readInt32();
    if (version < 20191106) return maps;
    r.offset += 13;
    r.readString();
    const count = r.readInt32();
    for (let i=0; i<count; i++) {
      const [artist, artistNative, title, titleNative, , difficulty, , hash, filename] =
        Array.from({length:9}, () => r.readString());
      r.offset += 39;
      for (let mode=0;mode<4;mode++) {
        const n = r.readInt32();
        if (n<0 || n>100000) throw Error('Invalid rating count');
        r.offset += n * (version >= 20250107 ? 10 : 14);
      }
      r.offset += 12;
      const timings = r.readInt32();
      if (timings<0 || timings>1000000) throw Error('Invalid timing count');
      r.offset += timings*17 + 23;
      r.readString(); r.readString();
      r.offset += 2;
      r.readString();
      r.offset += 10;
      const folder = r.readString();
      r.offset += 18;
      if (!/^[a-f0-9]{32}$/i.test(hash) || !/\.osu$/i.test(filename)) continue;
      if ([folder,filename].some(v=> /[\\/:]/.test(v) || v==='..')) continue;
      maps.set(hash.toLowerCase(), {title:title||titleNative, artist:artist||artistNative, difficulty, folder, filename});
    }
  } catch { /* Older or busy databases fall back to file discovery. */ }
  return maps;
}

async function scan(dir, hashed, skipFolders, index = new Map(), replays = null, workers = 8, replaysOnly = false, replaySince = 0) {
  async function visit(folder, depth) {
    let entries;
    try { entries = await fs.readdir(folder,{withFileTypes:true}); } catch { return; }
    await pool(entries.filter(e=>e.isFile() && (hashed ? /^[a-f0-9]{64}$/i.test(e.name) : /\.osu$/i.test(e.name))), async e=>{
      const file = path.join(folder,e.name);
      try {
        if (hashed) {
          const replayStat = replaysOnly ? await fs.stat(file) : null;
          if (replayStat && replayStat.mtimeMs < replaySince) return;
          const handle = await fs.open(file,'r');
          try {
            const head = Buffer.alloc(96);
            const {bytesRead} = await handle.read(head,0,head.length,0);
            const content = head.subarray(0,bytesRead);
            if (!/^osu file format v/i.test(content.toString().trimStart())) {
              const hash = replays && /^[a-f0-9]{64}$/i.test(e.name) && storedReplayHash(content);
              if (hash) {
                const stat = replayStat || await handle.stat();
                replays.set(file, {hash, time:stat.mtimeMs, size:stat.size});
              }
              return;
            }
            // Listing saved lazer replays only needs their headers. Avoid
            // reading, hashing, and retaining every beatmap blob here.
            if (replaysOnly) return;
          } finally { await handle.close(); }
        }
        if ((await fs.stat(file)).size > 16*1024*1024) return;
        const data = await fs.readFile(file);
        const md5 = crypto.createHash('md5').update(data).digest('hex');
        const meta = data.toString('utf8',0,16384);
        const field = key=>meta.match(new RegExp('^'+key+':(.*)$','mi'))?.[1].trim();
        index.set(md5,{file,title:field('Title'),artist:field('Artist'),difficulty:field('Version')});
      } catch { /* File moved or locked. */ }
    }, workers);
    if (depth) for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || (folder===dir && skipFolders?.has(e.name))) continue;
      await visit(path.join(folder,e.name),depth-1);
    }
  }
  await visit(dir,hashed?3:8);
  return index;
}
function storedReplayHash(head) {
  if (head.length < 39 || head[0] > 3 || head[5] !== 0x0b) return null;
  const version = head.readInt32LE(1);
  if (!(version >= 20070101 && version <= 20991231) && !(version >= 30000000 && version <= 30000999)) return null;
  if (head[6] !== 32) return null;
  const hash = head.toString('ascii', 7, 39).toLowerCase();
  return /^[a-f0-9]{32}$/.test(hash) ? hash : null;
}

async function scanReplayStoreWindows(dir, replays, since) {
  const root64=Buffer.from(path.resolve(dir),'utf16le').toString('base64');
  const cutoffTicks=since <= 0 ? 0n : BigInt(Math.floor(since))*10000n+116444736000000000n;
  const script=`$OutputEncoding=[System.Text.UTF8Encoding]::new();[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new();$root=[System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${root64}'));$cutoff=[DateTime]::FromFileTimeUtc(${cutoffTicks});Get-ChildItem -LiteralPath $root -File -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^[a-f0-9]{64}$' -and $_.LastWriteTimeUtc -ge $cutoff } | ForEach-Object { [Console]::Out.WriteLine($_.FullName + [char]9 + $_.LastWriteTimeUtc.ToFileTimeUtc().ToString() + [char]9 + $_.Length.ToString()) }`;
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['ignore','pipe','ignore']});
  let spawnError=null;
  child.on('error',error=>{spawnError=error;});
  const closed=new Promise(resolve=>child.once('close',resolve));
  const lines=readline.createInterface({input:child.stdout,crlfDelay:Infinity});
  try {
    for await (const line of lines) {
      const parts=line.split('\t');
      if(parts.length!==3) continue;
      const file=path.resolve(parts[0]);
      const relative=path.relative(path.resolve(dir),file);
      if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)) continue;
      const ticks=BigInt(parts[1]);
      const time=Number((ticks-116444736000000000n)/10000n);
      if(!Number.isFinite(time)||time<since) continue;
      const handle=await fs.open(file,'r');
      try {
        const head=Buffer.alloc(96);
        const {bytesRead}=await handle.read(head,0,head.length,0);
        const hash=storedReplayHash(head.subarray(0,bytesRead));
        if(hash) replays.set(file,{hash,time,size:Number(parts[2])||0});
      } finally { await handle.close(); }
    }
  } catch { /* The fallback scanner handles PowerShell or filesystem errors. */ }
  const code=await closed;
  return code===0&&!spawnError;
}

async function scanReplayStore(dir,replays,since) {
  if(process.platform==='win32') {
    if(await scanReplayStoreWindows(dir,replays,since)) return;
  }
  await scan(dir,true,null,null,replays,1,true,since);
}

const stores = new Map();
const replayStores = new Map();
const songIndexes = new Map();
function openSongs(dir) {
  if (songIndexes.has(dir)) return songIndexes.get(dir);
  const songs = {maps: new Map(), scanning: true};
  songIndexes.set(dir, songs);
  songs.ready = scan(dir, false, null, songs.maps, null, 2).finally(() => {
    songs.scanning = false;
  });
  return songs;
}

function openStore(dir) {
  if (stores.has(dir)) return stores.get(dir);
  const store = {maps:new Map(), scanning:true};
  stores.set(dir,store);
  // The full content-addressed beatmap index is opened only on demand by map
  // lookup, not while listing replays.
  store.ready = scan(dir,true,null,store.maps,null,2).finally(()=>{
    store.scanning = false;
  });
  return store;
}
function beginReplayScan(dir, store, delay = 0) {
  store.scanning = true;
  store.ready = (delay ? new Promise(resolve => {
    const timer=setTimeout(resolve,delay);
    timer.unref?.();
  }) : Promise.resolve()).then(async()=>{
    await scanReplayStore(dir,store.replays,store.scanSince);
  }).finally(()=>{
    store.scanning = false;
    if (store.pendingWindowMs !== null && store.pendingWindowMs > store.scanWindowMs) {
      store.scanWindowMs = store.pendingWindowMs;
      store.scanSince = Number.isFinite(store.scanWindowMs) ? Math.max(0, Date.now() - store.scanWindowMs) : 0;
      store.pendingWindowMs = null;
      beginReplayScan(dir,store);
    }
  });
}
function openReplayStore(dir, since = 0, until = Date.now()) {
  const windowMs = since <= 0 ? Infinity : Math.round(Math.max(0, until - since) / 3600000) * 3600000;
  let store = replayStores.get(dir);
  if (!store) {
    store = {replays:new Map(), scanning:true, scanWindowMs:windowMs, scanSince:since, pendingWindowMs:null};
    replayStores.set(dir,store);
    // Let the first stable and exported-play lists render before probing lazer's
    // large content store. File modification dates let us skip reading old blobs.
    beginReplayScan(dir,store,4000);
  } else if (windowMs > store.scanWindowMs) {
    if (store.scanning) store.pendingWindowMs = store.pendingWindowMs === null ? windowMs : Math.max(store.pendingWindowMs,windowMs);
    else {
      store.scanWindowMs = windowMs;
      store.scanSince = Number.isFinite(windowMs) ? Math.max(0, until - windowMs) : 0;
      beginReplayScan(dir,store);
    }
  }
  return store;
}
function storedReplays(dirs, since = 0, until = Date.now()) {
  const entries = dirs.map(dir=>openReplayStore(dir,since,until));
  const rows=[];
  for (const entry of entries) for (const [file,row] of entry.replays) {
    if (row.time >= since && row.time <= until) rows.push({file,...row});
  }
  return {scanning:entries.some(entry=>entry.scanning),rows};
}
function isStoredReplay(file, dirs) {
  return dirs.some(dir=>replayStores.get(dir)?.replays.has(file));
}
const cache = new Map();
function shared(key, build) {
  const prev = cache.get(key);
  if (prev) return prev;
  const job = build();
  cache.set(key,job);
  job.finally(()=>{setTimeout(()=>{if(cache.get(key)===job) cache.delete(key)},600000).unref()});
  return job;
}
function localStableScores(root) {
  return shared('scores' + root, async () => {
    const files = new Set();
    try {
      const reader = new BinaryReader(await fs.readFile(path.join(root, 'scores.db')));
      reader.readInt32('database version');
      const maps = reader.readInt32('beatmap count');
      if (maps < 0 || maps > reader.buffer.length / 5) return null;
      for (let map = 0; map < maps; map++) {
        reader.readString('beatmap group');
        const scores = reader.readInt32('score count');
        if (scores < 0 || scores > reader.buffer.length / 43) return null;
        for (let score = 0; score < scores; score++) {
          const mode = reader.readByte('mode');
          const version = reader.readInt32('score version');
          const hash = reader.readString('beatmap hash').toLowerCase();
          reader.readString('player');
          reader.readString('replay hash');
          reader.offset += 19;
          const mods = reader.readUInt32('mods');
          reader.readString('life bar');
          const timestamp = reader.readInt64('play time');
          if (reader.readInt32('replay data marker') !== -1) return null;
          if (version >= 20140721) reader.readInt64('online score ID');
          else if (version >= 20121008) reader.readInt32('online score ID');
          if (mods & (1 << 23)) reader.offset += 8;
          if (mode === 0 && /^[a-f0-9]{32}$/.test(hash)) {
            // stable names its files with Windows FILETIME, whose epoch differs from .NET ticks.
            files.add(`${hash}-${timestamp - 504911232000000000n}.osr`);
          }
        }
      }
      return files;
    } catch { return null; }
  });
}
async function library(status) {
  const {stable,lazer} = status.clients;
  const db = await shared('db'+stable.root,()=>catalog(stable.root));
  const sources = [...stable.beatmapDirs.map(dir=>({dir,client:'stable'})),
    ...lazer.beatmapDirs.map(dir=>({dir,client:'lazer'})),
    ...lazer.storageDirs.map(dir=>({dir,client:'lazer',hashed:true}))];
  const openIndex = source => source.hashed ? openStore(source.dir) : openSongs(source.dir);
  async function lookup(hash, defer = false, preferredClient = 'stable') {
    const entry = db.get(hash);
    async function read(file,client) {
      try {
        const bytes = await fs.readFile(file);
        if(crypto.createHash('md5').update(bytes).digest('hex')===hash) return {file,client,bytes};
      } catch {}
    }
    if(entry) for(const dir of stable.beatmapDirs) {
      const match = await read(path.join(dir,entry.folder,entry.filename),'stable');
      if(match) return match;
    }
    // Search an already-built index first, then scan one likely source at a
    // time. Starting stable Songs, lazer Songs, and lazer storage scans
    // together can flood disk I/O and make unrelated requests feel frozen.
    const orderedSources = [...sources].sort((a,b) =>
      Number(b.client === preferredClient) - Number(a.client === preferredClient));
    for (const source of orderedSources) {
      const indexes = source.hashed ? stores : songIndexes;
      let index = indexes.get(source.dir);
      if (index?.maps.has(hash)) {
        const match = await read(index.maps.get(hash).file, source.client);
        if (match) return match;
      }
    }
    for (const source of orderedSources) {
      const indexes = source.hashed ? stores : songIndexes;
      let index = indexes.get(source.dir);
      if (!index) index = openIndex(source);
      if (index.maps.has(hash)) {
        const match = await read(index.maps.get(hash).file, source.client);
        if (match) return match;
      }
      if (!index.scanning) continue;
      if (defer) return {pending:true};
      await index.ready;
      const hit = index.maps.get(hash);
      if (hit) {
        const match = await read(hit.file, source.client);
        if (match) return match;
      }
    }
    return null;
  }
  async function names(rows,client,history) {
    const known = new Map(history.map(h=>[h.mapHash,h]));
    const pending = [];
    function label(row,map) {
      row.title=map.title; row.artist=map.artist; row.difficulty=map.difficulty;
    }
    await pool(rows,async row=>{
      let hash = row.beatmapHash || (client==='stable' && row.name.match(/^([a-f0-9]{32})(?:-\d+)?\.osr$/i)?.[1]?.toLowerCase());
      if(!hash) {
        try {
          const f=await fs.open(row.path,'r');
          try {
            const buf=Buffer.alloc(64);
            await f.read(buf,0,64,0);
            const r=new BinaryReader(buf); r.offset=5;
            hash=r.readString().toLowerCase();
          } finally { await f.close(); }
        } catch {}
      }
      if(!/^[a-f0-9]{32}$/.test(hash)) return;
      row.beatmapHash=hash;
      const map=db.get(hash)||known.get(hash);
      if(map) label(row,map);
      else if(row.opaqueName) pending.push(row);
    });
    let scanning = false;
    for (const source of sources) {
      if (!pending.length) break;
      // Only consult indexes that are already available. Starting a full Songs
      // scan while painting the replay list can saturate disk/libuv work and
      // make the whole local page appear hung. Selected plays may start lookup.
      const indexes = source.hashed ? stores : songIndexes;
      const index = indexes.get(source.dir);
      if (!index) continue;
      scanning ||= index.scanning;
      for(let i=pending.length-1;i>=0;i--) {
        const match=index.maps.get(pending[i].beatmapHash);
        if(match?.title) {label(pending[i],match); pending.splice(i,1);}
      }
    }
    for (const row of pending) label(row, {
      title: scanning ? 'Finding map name…' : 'Unindexed replay',
      artist: scanning ? 'Searching your installed maps' : 'Map lookup starts when selected',
      difficulty: new Date(row.modifiedAt).toLocaleTimeString(),
    });
    return {rows, scanning: scanning && pending.length > 0};
  }
  return {lookup,names};
}
function reset() {
  cache.clear();
  for (const [dir,store] of stores) if (!store.scanning) stores.delete(dir);
  for (const [dir,store] of replayStores) if (!store.scanning) replayStores.delete(dir);
  for (const [dir,songs] of songIndexes) if (!songs.scanning) songIndexes.delete(dir);
}
module.exports={library,pool,reset,storedReplays,isStoredReplay,localStableScores};
