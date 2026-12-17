'use strict';

// Local-only API for the osu! aim coach. LZMA decoding uses the pure-JS
// lzma-purejs package. Bind to loopback; replay and beatmap files stay local.

const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const APP_ROOT = __dirname;
const PUBLIC_ROOT = path.join(APP_ROOT, 'public');
const BASE_PORT = Number(process.env.OSU_AIM_COACH_PORT || 4317);
const DESKTOP_TOKEN = process.env.ORBIT_DESKTOP_TOKEN;
let activePort = BASE_PORT;
const CONFIG_DIR = path.join(process.env.APPDATA || path.join(process.env.USERPROFILE || APP_ROOT, 'AppData', 'Roaming'), 'OsuAimCoach');
const CONFIG_FILE = path.join(CONFIG_DIR, 'settings.json');
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REPLAY_BYTES = 64 * 1024 * 1024;
const MAX_REPLAYS = 1500;
const MAX_COMPARISON_PLAYS = 5000;
const MAX_HISTORY = 5000;
const ANALYZER_REVISION = 7;
const MAX_WALK_FILES = 150000;
const maps = require('./library');
let settingsPromise;
const listing = new Map();
const replayPlayerCache = new Map();
async function replayPlayerName(file, stat) {
  const cacheKey = `${file}|${stat.size}|${stat.mtimeMs}`;
  if (replayPlayerCache.has(cacheKey)) return replayPlayerCache.get(cacheKey);
  let name = '';
  try {
    const handle = await fsp.open(file, 'r');
    try {
      const header = Buffer.alloc(4096);
      const {bytesRead} = await handle.read(header, 0, header.length, 0);
      const Reader = require(path.join(APP_ROOT, 'parser.js')).BinaryReader;
      const reader = new Reader(header.subarray(0, bytesRead));
      reader.readByte('mode');
      reader.readInt32('client version');
      reader.readString('beatmap hash');
      name = reader.readString('player name').trim().slice(0, 64);
    } finally { await handle.close(); }
  } catch { name = ''; }
  if (replayPlayerCache.size >= 10000) replayPlayerCache.clear();
  replayPlayerCache.set(cacheKey, name || 'Unknown player');
  return name || 'Unknown player';
}
function resetLibrary() { listing.clear(); maps.reset(); }

function safeInside(parent, candidate) {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

async function isDirectory(dir) {
  if (!dir) return false;
  try { return (await fsp.stat(dir)).isDirectory(); } catch { return false; }
}

async function loadSettings() {
  if (!settingsPromise) {
    settingsPromise = (async () => {
      try {
        const parsed = JSON.parse(await fsp.readFile(CONFIG_FILE, 'utf8'));
        return {
          roots: {
            stableRoot: typeof parsed?.roots?.stableRoot === 'string' ? parsed.roots.stableRoot : '',
            lazerRoot: typeof parsed?.roots?.lazerRoot === 'string' ? parsed.roots.lazerRoot : '',
          },
          areas: Array.isArray(parsed?.areas) ? parsed.areas.filter(validSavedArea) : [],
          history: Array.isArray(parsed?.history) ? parsed.history.filter(validHistoryRow).slice(-MAX_HISTORY) : [],
        };
      } catch {
        return { roots: { stableRoot: '', lazerRoot: '' }, areas: [], history: [] };
      }
    })();
  }
  return settingsPromise;
}

function validSavedArea(area) {
  return area && typeof area.id === 'string' && typeof area.name === 'string' &&
    Number.isFinite(Number(area.width)) && Number(area.width) > 0 &&
    Number.isFinite(Number(area.height)) && Number(area.height) > 0;
}

function validHistoryRow(row) {
  return row && typeof row.id === 'string' && typeof row.comparisonKey === 'string' &&
    Number.isFinite(Number(row.matchedCircles)) && (!row.area ||
    (Number.isFinite(Number(row.area.width)) && Number.isFinite(Number(row.area.height))));
}

async function saveSettings(next) {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  const tempFile = CONFIG_FILE + '.tmp';
  await fsp.writeFile(tempFile, JSON.stringify(next, null, 2), 'utf8');
  await fsp.rename(tempFile, CONFIG_FILE);
  settingsPromise = Promise.resolve(next);
}

let settingsWrites = Promise.resolve();
function updateSettings(mutate) {
  const operation = settingsWrites.then(async () => {
    const next = structuredClone(await loadSettings());
    const changed = mutate(next);
    if (changed !== false) await saveSettings(next);
  });
  settingsWrites = operation.catch(() => {});
  return operation;
}

function expandEnv(value) {
  return value.replace(/%([^%]+)%/g, (_, key) => process.env[key] || `%${key}%`);
}

async function readLazerRedirect() {
  const defaultData = path.join(process.env.APPDATA || '', 'osu');
  try {
    const text = await fsp.readFile(path.join(defaultData, 'storage.ini'), 'utf8');
    // osu!lazer has used FullPath as well as Path/Folder for its custom data
    // directory. The file itself stays under %APPDATA%\\osu even when the
    // content store is moved, so accept all known key spellings here.
    const match = text.match(/^\s*(?:full\s*path|fullpath|path|folder)\s*=\s*(.+?)\s*$/im);
    if (match) {
      const target = expandEnv(match[1].replace(/^"|"$/g, ''));
      if (path.isAbsolute(target) && await isDirectory(target)) return target;
    }
  } catch { /* no redirect file; use the standard data directory */ }
  return '';
}

async function getClientRoots() {
  const cfg = await loadSettings();
  const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');

  let stableRoot = cfg.roots.stableRoot;
  if (!stableRoot) {
    const candidates = [
      path.join(local, 'osu!'),
      path.join(local, 'osu'),
      'C:\\osu!',
      'C:\\Program Files\\osu!',
      'C:\\Program Files (x86)\\osu!',
    ];
    for (const candidate of candidates) {
      if (await isDirectory(candidate)) { stableRoot = candidate; break; }
    }
  }

  let lazerRoot = cfg.roots.lazerRoot;
  if (!lazerRoot) {
    lazerRoot = await readLazerRedirect() || path.join(roaming, 'osu');
    if (!(await isDirectory(lazerRoot))) {
      const candidates = [path.join(local, 'osu'), path.join(local, 'osulazer')];
      for (const candidate of candidates) {
        if (await isDirectory(candidate) && (await isDirectory(path.join(candidate, 'files')) || await isDirectory(path.join(candidate, 'Data')))) {
          lazerRoot = candidate;
          break;
        }
      }
    }
  }

  return { stableRoot, lazerRoot };
}

function candidateDirs(client, root) {
  if (!root) return { replayDirs: [], beatmapDirs: [], storageDirs: [] };
  if (client === 'stable') {
    return {
      replayDirs: [path.join(root, 'Replays'), path.join(root, 'Data', 'r')],
      beatmapDirs: [path.join(root, 'Songs')],
      storageDirs: [],
    };
  }
  return {
    replayDirs: [path.join(root, 'Data', 'r'), path.join(root, 'Replays'), path.join(root, 'exports')],
    beatmapDirs: [path.join(root, 'Songs')],
    storageDirs: [path.join(root, 'files')],
  };
}

async function existingDirs(dirs) {
  const result = [];
  for (const dir of dirs) if (await isDirectory(dir)) result.push(path.resolve(dir));
  return result;
}

async function statusData() {
  const roots = await getClientRoots();
  const clients = {};
  for (const client of ['stable', 'lazer']) {
    const root = roots[client === 'stable' ? 'stableRoot' : 'lazerRoot'];
    const dirs = candidateDirs(client, root);
    const replayDirs = await existingDirs(dirs.replayDirs);
    const beatmapDirs = await existingDirs(dirs.beatmapDirs);
    const storageDirs = await existingDirs(dirs.storageDirs);
    clients[client] = {
      present: Boolean(root && await isDirectory(root)),
      root: root || '',
      replayDirs,
      beatmapDirs,
      storageDirs,
      canFindReplays: replayDirs.length > 0 || storageDirs.length > 0,
      canFindBeatmaps: beatmapDirs.length > 0 || storageDirs.length > 0,
    };
  }
  return { clients };
}

async function walkFiles(root, accept, options = {}) {
  const { maxDepth = 12, maxFiles = MAX_WALK_FILES } = options;
  const out = [];
  const stack = [{ dir: root, depth: 0 }];
  let seen = 0;
  while (stack.length && seen < maxFiles) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (++seen > maxFiles) break;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth < maxDepth && !['cache', 'logs', 'screenshots'].includes(entry.name.toLowerCase())) {
          stack.push({ dir: full, depth: depth + 1 });
        }
      } else if (entry.isFile() && accept(entry.name, full)) {
        out.push(full);
      }
    }
  }
  return out;
}

function fileDate(filePath) {
  const name = path.basename(filePath);
  const match = name.match(/\((\d{4}-\d{2}-\d{2})\)/);
  return match ? match[1] : '';
}

function fileTitle(filePath) {
  const name = path.basename(filePath, '.osr');
  // Stable exports commonly use: player - artist - title [difficulty] (date) mode.
  const parts = name.split(' - ');
  let title = name;
  if (parts.length >= 3) title = parts.slice(2).join(' - ');
  const diff = title.match(/\[([^\]]+)\]/);
  title = title.replace(/\s*\[[^\]]+\]/, '').replace(/\s*\(\d{4}-\d{2}-\d{2}\).*/, '').replace(/\s+(?:Osu|Standard)(?:\.osr)?$/i, '').trim();
  return { title: title || name, artist: parts.length >= 3 ? parts[1] : '', difficulty: diff ? diff[1] : '' };
}

function listReplays(client, since = 0) {
  if (client === 'both') {
    return Promise.all([listReplays('stable', since), listReplays('lazer', since)]).then(lists => ({
      replays: lists.flatMap(list => Array.isArray(list) ? list : list.replays),
      scanning: lists.some(list => list.scanning),
    }));
  }
  // The UI retries a partial scan while map/storage indexes warm. Its rolling
  // hour/day/week boundary changes on every retry, so bucket only the in-flight
  // key to keep those retries from launching duplicate filesystem work.
  const key = `${client}:${Math.floor(since / 60000)}`;
  if (listing.has(key)) return listing.get(key);
  const job = buildList(client, since).finally(()=>{
    if (listing.get(key)===job) listing.delete(key);
  });
  listing.set(key,job);
  return job;
}
async function buildList(client, since) {
  if (!['stable', 'lazer'].includes(client)) throw Object.assign(new Error('client must be stable or lazer'), { status: 400 });
  const until = Date.now();
  const status = await statusData();
  const info = status.clients[client];
  if (!info.root) return [];
  const indexedScores = client === 'stable' ? await maps.localStableScores(info.root) : null;
  const stored = client === 'lazer' ? maps.storedReplays(info.storageDirs, since, until) : null;
  const replaySources = new Map();
  const scoreDir = path.resolve(info.root, 'Data', 'r');
  for (const dir of info.replayDirs) {
    const source = dir === scoreDir ? 'score' : 'saved';
    if (source === 'score' && indexedScores) {
      // scores.db gives stable's local-score replay filenames directly. Use
      // their embedded play times to apply the selected range before touching
      // the directory; recursively enumerating Data/r makes recent-only loads
      // scale with every score ever saved.
      // One directory listing is far cheaper than a serial stat() for every
      // score in scores.db (often thousands of local scores). Names encode the
      // play time, so filter the requested range before building candidates.
      let availableScoreReplays;
      try { availableScoreReplays = new Set(await fsp.readdir(dir)); }
      catch { availableScoreReplays = new Set(); }
      for (const replayName of indexedScores) {
        const ticks = /^[a-f0-9]{32}-(\d{17,19})\.osr$/i.exec(replayName);
        if (!ticks) continue;
        const milliseconds = Number((BigInt(ticks[1]) - 116444736000000000n) / 10000n);
        if (milliseconds < since || milliseconds > until) continue;
        if (!availableScoreReplays.has(replayName)) continue;
        const replayPath = path.resolve(dir, replayName);
        replaySources.set(replayPath, source);
      }
      continue;
    }
    const walked = await walkFiles(dir, name => name.toLowerCase().endsWith('.osr'), { maxDepth: 6, maxFiles: MAX_WALK_FILES });
    for (const replay of walked) {
      replaySources.set(path.resolve(replay), source);
    }
  }
  const candidates = (stored?.rows || []).filter(row=>row.time >= since && !replaySources.has(row.file)).map(({file,hash,time,size})=>{
    const modifiedAt = new Date(time).toISOString();
    return {
      path:file, name:path.basename(file), title:'Unindexed replay', artist:'', difficulty:'',
      beatmapHash:hash, opaqueName:true, date:modifiedAt.slice(0,10), modifiedAt, size, client, source:'score',
    };
  });
  const dated=[], other=[];
  for(const [file, source] of replaySources) {
    const ticks=/^[a-f0-9]{32}-(\d{17,19})\.osr$/i.exec(path.basename(file));
    if (ticks && source === 'score') {
      const milliseconds = Number((BigInt(ticks[1]) - 116444736000000000n) / 10000n);
      if (milliseconds < since || milliseconds > until) continue;
      if (indexedScores) {
        // The filename already contains the needed metadata for indexed stable scores.
        // Avoid thousands of extra disk reads each time the UI refreshes.
        const played = new Date(milliseconds);
        if (!Number.isFinite(played.getTime())) continue;
        const modifiedAt = played.toISOString();
        candidates.push({
          path:file, name:path.basename(file), title:'Unindexed replay', artist:'', difficulty:'',
          opaqueName:true, date:modifiedAt.slice(0,10), modifiedAt, client, source,
        });
      } else {
        dated.push({file,time:Number(ticks[1])});
      }
    }
    else other.push(file);
  }
  dated.sort((a,b)=>b.time-a.time);
  const files = other.concat(dated.slice(0, MAX_REPLAYS).map(row => row.file));
  await maps.pool(files,async file=>{
    try {
      const stat=await fsp.stat(file);
      const name=path.basename(file);
      const dateInName = /\((\d{4}-\d{2}-\d{2})(?:_(\d{2})-(\d{2})(?:-(\d{2}))?)?\)/.exec(name);
      const replayTime = dateInName?.[2]
        ? Date.parse(`${dateInName[1]}T${dateInName[2]}:${dateInName[3]}:${dateInName[4] || '00'}`)
        : dateInName && stat.mtime.toLocaleDateString('sv-SE') !== dateInName[1]
          ? Date.parse(`${dateInName[1]}T00:00:00`) : stat.mtimeMs;
      if (replayTime < since || replayTime > until) return;
      const opaqueName=/^(?:[a-f0-9]{32,64}(?:-\d+)?|solo-replay-osu[_-]\d+[_-]\d+)\.osr$/i.test(name);
      const meta=opaqueName ? {title:'Unindexed replay',artist:'',difficulty:''} : fileTitle(file);
      const source = replaySources.get(file);
      candidates.push({path:file,name,...meta,opaqueName,date:fileDate(file)||stat.mtime.toISOString().slice(0,10),modifiedAt:stat.mtime.toISOString(),size:stat.size,client,source});
    } catch {}
  });
  // Keep a separate allowance for each source so score files cannot crowd out exports.
  const count = {score:0, saved:0};
  const recent = candidates.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
    .filter(row => {
      const source = row.source === 'saved' ? 'saved' : 'score';
      if (count[source] >= MAX_REPLAYS) return false;
      count[source]++;
      return true;
    });
  if(!recent.length) return stored?.scanning ? {replays:[],scanning:true} : [];
  await maps.pool(recent, async row => {
    try { row.playerName = await replayPlayerName(row.path, await fsp.stat(row.path)); }
    catch { row.playerName = 'Unknown player'; }
  }, 2);
  const library=await maps.library(status);
  const {rows, scanning} = await library.names(recent,client,(await loadSettings()).history);
  return stored?.scanning || scanning ? {replays:rows,scanning:true} : rows;
}

async function findBeatmap(hash, defer, preferredClient) {
  return (await maps.library(await statusData())).lookup(hash, defer, preferredClient);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body is too large'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Request body must be valid JSON'), { status: 400 }); }
}

async function readReplayBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REPLAY_BYTES) {
    throw Object.assign(new Error('Replay exceeds the 64 MiB import limit.'), { status: 413 });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REPLAY_BYTES) throw Object.assign(new Error('Replay exceeds the 64 MiB import limit.'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) throw Object.assign(new Error('The selected replay file is empty.'), { status: 400 });
  return Buffer.concat(chunks, size);
}

async function analyzeReplayBytes(replayBytes, body, replayPath, replayClient, status, origin = 'local') {
  let parser;
  try { parser = require(path.join(APP_ROOT, 'parser.js')); }
  catch { throw Object.assign(new Error('Replay analysis module is not installed yet.'), { status: 503 }); }
  const header = new parser.BinaryReader(replayBytes);
  header.readByte('mode');
  header.readInt32('client version');
  const hash = header.readString('beatmap hash').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(hash)) throw Object.assign(new Error('This replay has an invalid beatmap hash.'), { status: 422 });
  const preferredClient = ['stable', 'lazer'].includes(replayClient) ? replayClient : pathWithinClient(replayPath, status);
  const found = await findBeatmap(hash, body.deferMap === true, preferredClient);
  if (found?.pending) throw Object.assign(new Error('Waiting for the beatmap scan.'), { status: 409, code: 'MAP_SCAN_PENDING' });
  if (!found) throw Object.assign(new Error('Could not find this exact beatmap version. Install it or check the game folder, then select Rescan.'), { status: 422 });
  const replay = parser.parseReplay(replayBytes);
  const replayFileHash = crypto.createHash('sha256').update(replayBytes).digest('hex');
  const beatmap = await parser.parseBeatmap(found.bytes.toString('utf8'));
  const result = await parser.analyze(replay, beatmap);
  const client = ['imported', 'stable', 'lazer'].includes(replayClient) ? replayClient : pathWithinClient(replayPath, status);
  const historyRow = makeHistoryRow(replay, beatmap, result, body.area || null, replayPath, found.client, client, replayFileHash, origin);
  let historyRecorded = false;
  let historyDuplicate = false;
  let historyAreaUpdated = false;
  let historyId = null;
  let recordedArea = historyRow?.area ?? null;
  const matchesHistory = row => row.replayFileHash === replayFileHash &&
    (row.origin === 'import' ? 'import' : 'local') === origin;
  if (body.viewOnly === true && origin === 'import') {
    const existing = (await loadSettings()).history.find(matchesHistory);
    historyId = existing?.id ?? null;
    recordedArea = existing?.area ?? null;
    historyDuplicate = Boolean(existing);
  } else if (historyRow) await updateSettings(cfg => {
    const existingIndex = cfg.history.findIndex(matchesHistory);
    if (existingIndex < 0) {
      cfg.history.push(historyRow);
      cfg.history = cfg.history.slice(-MAX_HISTORY);
      historyRecorded = true;
      historyId = historyRow.id;
      return;
    }
    historyDuplicate = true;
    const existing = cfg.history[existingIndex];
    historyId = existing.id;
    recordedArea = historyRow.area || existing.area || null;
    historyAreaUpdated = Boolean(historyRow.area && (
      !existing.area || Number(existing.area.width) !== Number(historyRow.area.width) ||
      Number(existing.area.height) !== Number(historyRow.area.height) ||
      String(existing.area.name || '') !== String(historyRow.area.name || '')
    ));
    cfg.history[existingIndex] = {
      ...historyRow,
      id: existing.id,
      createdAt: existing.createdAt,
      ...(!historyRow.area && existing.area ? {
        areaId: existing.areaId,
        areaName: existing.areaName,
        areaKey: existing.areaKey,
        area: existing.area,
      } : {}),
    };
  });
  return {
    ...(body.summaryOnly === true ? { summary: result.summary } : result),
    replay: { name: path.basename(replayPath), playerName: replay.playerName || 'Unknown player', client, beatmapHash: replay.beatmapHash, modKey: replayModKey(replay), mods: replay.modNames },
    beatmap: { path: found.file, client: found.client, title: beatmap.title, artist: beatmap.artist, difficulty: beatmap.difficultyName, mode: beatmap.modeName },
    history: { id: historyId, area: recordedArea, recorded: historyRecorded, duplicate: historyDuplicate, areaUpdated: historyAreaUpdated },
  };
}

function isAllowedReplay(file, status) {
  if (!path.isAbsolute(file)) return false;
  if (maps.isStoredReplay?.(file, status.clients.lazer.storageDirs)) return true;
  if (path.extname(file).toLowerCase() !== '.osr') return false;
  return ['stable', 'lazer'].some(client => status.clients[client].replayDirs.some(dir => safeInside(dir, file)));
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  if (req.method === 'GET' && pathname === '/api/status') return sendJson(res, 200, await statusData());
  if (req.method === 'GET' && pathname === '/api/replays') {
    const since = Number(url.searchParams.get('since'));
    if (!Number.isSafeInteger(since) || since < 0) return sendJson(res, 400, {error:'Invalid replay date range.'});
    return sendJson(res, 200, await listReplays(url.searchParams.get('client'), since));
  }
  if (req.method === 'GET' && pathname === '/api/areas') {
    const cfg = await loadSettings();
    return sendJson(res, 200, cfg.areas);
  }
  if (req.method === 'GET' && pathname === '/api/import/recommendations') {
    const cfg = await loadSettings();
    const groups = new Map();
    for (const row of cfg.history) {
      if (row.origin !== 'import') continue;
      const playerName = String(row.playerName || '').trim();
      if (!playerName || playerName.toLowerCase() === 'unknown player') continue;
      const key = playerName.toLowerCase();
      if (!groups.has(key)) groups.set(key, {playerName, rows:[]});
      groups.get(key).rows.push(row);
    }
    const players = [...groups.values()].map(({playerName, rows}) => ({
      playerName,
      replayCount:rows.length,
      recommendation:makeRecommendation(rows),
      historyIds:rows.map(row => row.id),
    }));
    return sendJson(res, 200, {players});
  }
  if (req.method === 'POST' && pathname === '/api/import/profile/delete') {
    const body = await readBody(req);
    const playerName = typeof body?.playerName === 'string' ? body.playerName.trim() : '';
    if (!playerName || playerName.length > 64 || playerName.toLowerCase() === 'unknown player') {
      return sendJson(res, 400, {error:'Choose a named imported player profile to delete.'});
    }
    let deleted = 0;
    await updateSettings(cfg => {
      const key = playerName.toLocaleLowerCase();
      const previousCount = cfg.history.length;
      cfg.history = cfg.history.filter(row => row.origin !== 'import' ||
        String(row.playerName || '').trim().toLocaleLowerCase() !== key);
      deleted = previousCount - cfg.history.length;
    });
    return sendJson(res, 200, {playerName, deleted});
  }
  if (req.method === 'GET' && pathname === '/api/history') {
    const cfg = await loadSettings();
    const localHistory = cfg.history.filter(row => row.origin !== 'import');
    const records = localHistory.slice(-100).reverse();
    return sendJson(res, 200, { records, recommendation: makeRecommendation(localHistory) });
  }
  if (req.method === 'POST' && pathname === '/api/compare') {
    const body = await readBody(req);
    if (!Array.isArray(body?.ids) || body.ids.length > MAX_COMPARISON_PLAYS || body.ids.some(id => typeof id !== 'string')) {
      return sendJson(res, 400, {error:`Choose up to ${MAX_COMPARISON_PLAYS} analyzed replays.`});
    }
    const ids = new Set(body.ids);
    const {history} = await loadSettings();
    const selected = history.filter(row => row.origin !== 'import' && ids.has(row.id));
    return sendJson(res, 200, {
      recommendation: makeRecommendation(selected),
      plays: selected.length,
      withArea: selected.filter(row => row.area).length,
    });
  }
  if (req.method === 'POST' && pathname === '/api/rescan') {
    resetLibrary();
    return sendJson(res, 200, await statusData());
  }
  if (req.method === 'POST' && pathname === '/api/areas') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const width = Number(body.width);
    const height = Number(body.height);
    if (!name || name.length > 80 || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > 1000 || height > 1000) {
      return sendJson(res, 400, { error: 'Enter a name and width and height between 0 and 1000 mm.' });
    }
    const area = { id: crypto.randomUUID(), name, width, height, unit: 'mm', createdAt: new Date().toISOString() };
    await updateSettings(cfg => { cfg.areas.unshift(area); });
    return sendJson(res, 201, area);
  }
  if (req.method === 'POST' && pathname === '/api/areas/delete') {
    const body = await readBody(req);
    const id = typeof body?.id === 'string' ? body.id.trim() : '';
    if (!id) return sendJson(res, 400, {error:'Choose a saved area preset.'});
    let deleted = false;
    await updateSettings(cfg => {
      const index = cfg.areas.findIndex(area => area.id === id);
      if (index < 0) return false;
      cfg.areas.splice(index, 1);
      deleted = true;
    });
    if (!deleted) return sendJson(res, 404, {error:'That saved area preset no longer exists.'});
    return sendJson(res, 200, {id});
  }
  if (req.method === 'POST' && pathname === '/api/roots') {
    const body = await readBody(req);
    const roots = {};
    for (const client of ['stable', 'lazer']) {
      const field = client + 'Root';
      if (body[field] === undefined) continue;
      const raw = typeof body[field] === 'string' ? body[field].trim() : '';
      const candidate = raw ? path.resolve(raw) : '';
      if (candidate && !(await isDirectory(candidate))) return sendJson(res, 400, { error: `${field} is not an existing folder.` });
      roots[field] = candidate;
    }
    await updateSettings(cfg => Object.assign(cfg.roots, roots));
    resetLibrary();
    return sendJson(res, 200, await statusData());
  }
  if (req.method === 'POST' && pathname === '/api/analyze') {
    const body = await readBody(req);
    const dimensions = [body?.area?.width, body?.area?.height];
    if (!dimensions.every(value => Number.isFinite(value) && value > 0 && value <= 1000)) {
      return sendJson(res, 400, {code:'AREA_REQUIRED', error:'Choose a tablet area with a valid width and height before inspecting.'});
    }
    const replayPath = typeof body.replayPath === 'string' ? path.resolve(body.replayPath) : '';
    const status = await statusData();
    if (!isAllowedReplay(replayPath, status)) return sendJson(res, 403, { error: 'That replay is outside the detected or configured osu! replay folders.' });
    let replayBytes;
    try {
      const target = await fsp.realpath(replayPath);
      if (!isAllowedReplay(target, status)) return sendJson(res, 403, {error:'Replay points outside the game folders.'});
      const stat = await fsp.stat(target);
      if (!stat.isFile() || stat.size > MAX_REPLAY_BYTES) return sendJson(res, 422, {error:'Replay exceeds the supported file size.'});
      replayBytes = await fsp.readFile(target);
    }
    catch { return sendJson(res, 404, { error: 'Replay file could not be read.' }); }
    try {
      return sendJson(res, 200, await analyzeReplayBytes(replayBytes, body, replayPath, 'unknown', status));
    } catch (error) {
      return sendJson(res, error.status || 422, { ...(error.code ? {code:error.code} : {}), error: error.status ? error.message : `Could not analyze replay: ${error.message}` });
    }
  }
  if (req.method === 'POST' && pathname === '/api/import/analyze') {
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/octet-stream')) {
      return sendJson(res, 415, {error:'Replay imports must use application/octet-stream.'});
    }
    const rawName = url.searchParams.get('name') || '';
    const replayName = path.posix.basename(rawName.replace(/\\/g, '/')).trim();
    if (!replayName || replayName.length > 255 || !replayName.toLowerCase().endsWith('.osr')) {
      return sendJson(res, 400, {error:'Choose an .osr replay file with a valid filename.'});
    }
    const client = url.searchParams.get('client') || 'imported';
    if (!['imported', 'stable', 'lazer'].includes(client)) return sendJson(res, 400, {error:'Replay client must be imported, stable, or lazer.'});
    const width = Number(url.searchParams.get('width'));
    const height = Number(url.searchParams.get('height'));
    if (![width, height].every(value => Number.isFinite(value) && value > 0 && value <= 1000)) {
      return sendJson(res, 400, {code:'AREA_REQUIRED', error:'Choose a tablet area with a valid width and height before inspecting.'});
    }
    const areaName = (url.searchParams.get('areaName') || 'Imported replay area').trim().slice(0, 80);
    const areaId = url.searchParams.get('areaId') || '';
    const body = {
      area:{id:areaId,name:areaName || 'Imported replay area',width,height},
      deferMap:['1', 'true'].includes((url.searchParams.get('deferMap') || '').toLowerCase()),
      summaryOnly:['1', 'true'].includes((url.searchParams.get('summaryOnly') || '').toLowerCase()),
      viewOnly:['1', 'true'].includes((url.searchParams.get('viewOnly') || '').toLowerCase()),
    };
    const replayBytes = await readReplayBody(req);
    const status = await statusData();
    try {
      return sendJson(res, 200, await analyzeReplayBytes(replayBytes, body, replayName, client, status, 'import'));
    } catch (error) {
      return sendJson(res, error.status || 422, { ...(error.code ? {code:error.code} : {}), error: error.status ? error.message : `Could not analyze replay: ${error.message}` });
    }
  }
  return sendJson(res, 404, { error: 'API route not found.' });
}

function round(value, places = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** places;
  return Math.round(Number(value) * factor) / factor;
}

function canonicalModSettings(value) {
  if (Array.isArray(value)) return value.map(canonicalModSettings);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalModSettings(value[key])]));
}

function replayModKey(replay) {
  if (!Array.isArray(replay.modDetails)) return `legacy:${replay.mods >>> 0}`;
  const mods = replay.modDetails.map(mod =>
    JSON.stringify([mod.acronym ?? '?', canonicalModSettings(mod.settings ?? {})]));
  return JSON.stringify(mods.sort());
}

function makeHistoryRow(replay, beatmap, result, area, replayPath, mapClient, replayClient, replayFileHash, origin = 'local') {
  const summary = result?.summary;
  const width = Number(area?.width);
  const height = Number(area?.height);
  if (!summary) return null;
  const rawTrajectorySamples = Number(summary.trajectorySamples);
  const trajectorySamples = Number.isFinite(rawTrajectorySamples) && rawTrajectorySamples >= 0
    ? Math.floor(rawTrajectorySamples) : 0;
  const rawTrajectoryCandidates = Number(summary.trajectoryCandidates);
  const trajectoryCandidates = Number.isFinite(rawTrajectoryCandidates) && rawTrajectoryCandidates >= 0
    ? Math.floor(rawTrajectoryCandidates) : null;
  // Derive stop coverage from the parser's independent cursor-event set. Never
  // substitute click-matched circles or the legacy circleCoverage field here.
  const trajectoryCoverage = Number.isFinite(trajectoryCandidates) && trajectoryCandidates > 0 &&
    trajectorySamples <= trajectoryCandidates
    ? round(trajectorySamples / trajectoryCandidates) : null;
  const matchedCircles = Math.max(0, Math.floor(Number(summary.matchedCircles) || 0));
  const clickCoverage = Number(summary.circles) > 0 && Number.isFinite(Number(summary.matchedCircles))
    ? round(Math.min(1, Math.max(0, Number(summary.matchedCircles) / Number(summary.circles)))) : null;
  const hasValidArea = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && width <= 1000 && height <= 1000;
  const mods = [...(replay.modNames || [])].sort();
  const modKey = replayModKey(replay);
  // Keep the source client in the comparison key because input and replay timing
  // can differ between clients.
  const mapHash = String(replay.beatmapHash || '').toLowerCase();
  const playerName = String(replay.playerName || '').trim().slice(0, 64) || 'Unknown player';
  // Never combine anonymous imports: without a recorded player identity, each replay
  // is its own comparison group. Named players retain case-insensitive grouping.
  const playerKey = playerName.toLowerCase() === 'unknown player' ? `unknown:${replayFileHash}` : playerName.toLowerCase();
  const comparisonKey = JSON.stringify([playerKey, replayClient, mapHash, modKey, beatmap.mode, beatmap.circleSize, beatmap.overallDifficulty]);
  const areaId = hasValidArea ? String(area.id || area.areaId || '') : null;
  const areaName = hasValidArea ? String(area.name || 'Custom area').slice(0, 80) : null;
  const areaKey = hasValidArea ? `${round(width, 2)}x${round(height, 2)}` : null;
  return {
    id: crypto.randomUUID(),
    replayFileHash,
    origin:origin === 'import' ? 'import' : 'local',
    createdAt: new Date().toISOString(),
    client: replayClient,
    mapClient,
    replayName: path.basename(replayPath),
    playerName,
    mapHash,
    beatmapId: beatmap.beatmapId,
    title: beatmap.title,
    artist: beatmap.artist,
    difficulty: beatmap.difficultyName,
    mode: beatmap.mode,
    modMask: replay.mods >>> 0,
    modKey,
    mods,
    circleSize: beatmap.circleSize,
    overallDifficulty: beatmap.overallDifficulty,
    areaId,
    areaName,
    areaKey,
    area: hasValidArea ? { name: areaName, width, height, unit: 'mm' } : null,
    analyzerRevision: ANALYZER_REVISION,
    // Click association is useful context, but it does not determine aim coverage.
    clickCoverage,
    matchedCircles,
    trajectoryCandidates,
    trajectorySamples,
    trajectoryCoverage,
    overshoots: Number(summary.overshoots) || 0,
    undershoots: Number(summary.undershoots) || 0,
    lateralMisses: Number(summary.lateralMisses) || 0,
    enteredTargets: Number(summary.enteredTargets) || 0,
    meanSignedCrossTrackScreenYDownRadii: round(summary.meanSignedCrossTrackScreenYDownRadii),
    areaAimErrorRadii: round(summary.areaAimErrorRadii),
    aimDirectionCounts: summary.aimDirectionCounts && typeof summary.aimDirectionCounts === 'object'
      ? Object.fromEntries(Object.entries(summary.aimDirectionCounts)
        .filter(([, count]) => Number.isFinite(Number(count)) && Number(count) >= 0))
      : {},
    medianSignedLandingErrorRadii: round(summary.medianSignedLandingErrorRadii),
    meanAimErrorRadii: round(summary.meanAimErrorRadii),
    meanAimErrorPx: round(summary.meanAimErrorPx, 2),
    warnings: (result.warnings || []).slice(0, 4),
    comparisonKey,
  };
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function suggestAreaTrial(rows) {
  const groups = new Map();
  for (const row of rows) {
    const playerKey = String(row.playerName || '').trim().toLowerCase();
    if (!playerKey || playerKey === 'unknown player') continue;
    const key = JSON.stringify([playerKey, row.client, row.modKey, row.areaKey]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  let best;
  for (const rows of groups.values()) {
    const directional = rows.filter(row => Number.isFinite(row.overshoots) && Number.isFinite(row.undershoots) &&
      Number.isFinite(row.medianSignedLandingErrorRadii) && row.trajectorySamples >= 5 &&
      row.trajectoryCoverage >= 0.4 && row.overshoots + row.undershoots >= 5);
    if (directional.length < 3) continue;
    const overshoots = directional.reduce((total, row) => total + row.overshoots, 0);
    const undershoots = directional.reduce((total, row) => total + row.undershoots, 0);
    const count = overshoots + undershoots;
    // Weight each play equally so a long map cannot decide the direction by itself.
    const overShare = median(directional.map(row => row.overshoots / (row.overshoots + row.undershoots)));
    const over = overShare > 0.5;
    const agreement = directional.filter(row => over ? row.overshoots > row.undershoots : row.undershoots > row.overshoots).length;
    if (count < 30 || Math.max(overShare, 1 - overShare) < 0.65 || agreement / directional.length < 0.75) continue;
    if (!best || count > best.count) best = {rows:directional, over, count, overshoots, undershoots};
  }
  if (!best) return null;
  const baseline = best.rows[0].area;
  const factor = best.over ? 1.05 : 0.95;
  const width = round(baseline.width * factor, 2);
  const height = round(baseline.height * factor, 2);
  if (!width || !height || width > 1000 || height > 1000) return null;
  return {
    status:'trial',
    suggestedArea:{width, height},
    baseline,
    message:`Try ${width} × ${height} mm as an experiment.`,
    reason:`${best.over ? 'Overshoot' : 'Undershoot'} was consistent across ${best.rows.length} plays using ${baseline.width} × ${baseline.height} mm on the same client. This trial applies a fixed 5% change to both dimensions and preserves the aspect ratio. New plays can change whether this trial is useful.`,
    stats:[],
  };
}

function makeRotationHint(history) {
  const groups = new Map();
  for (const row of history) {
    const player = String(row?.playerName || '').trim();
    const bias = row?.meanSignedCrossTrackScreenYDownRadii;
    if (row?.analyzerRevision !== ANALYZER_REVISION || !row.area || !row.areaKey || row.mode !== 0 ||
        !player || player.toLowerCase() === 'unknown player' || !Number.isFinite(bias) ||
        row.trajectorySamples < 5 || row.trajectoryCoverage < 0.4) continue;
    const key = JSON.stringify([player.toLowerCase(), row.client, row.modKey, row.areaKey]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  let best = null;
  for (const rows of groups.values()) {
    const samples = rows.reduce((sum,row)=>sum+Number(row.trajectorySamples||0),0);
    const biases = rows.map(row=>Number(row.meanSignedCrossTrackScreenYDownRadii)).filter(value=>Number.isFinite(value)&&Math.abs(value)>=0.1);
    if(rows.length<3||samples<30||biases.length<3) continue;
    const medianBias=median(biases);
    const sameSide=biases.filter(value=>Math.sign(value)===Math.sign(medianBias)).length;
    if(Math.abs(medianBias)<0.2||sameSide/biases.length<0.75) continue;
    if(!best||samples>best.samples) best={rows,samples,medianBias};
  }
  if(!best) return null;
  return {
    status:'side-bias',
    message:`Your cursor stopped on the same side of its approach path across ${best.rows.length} comparable plays (about ${Math.abs(best.medianBias).toFixed(2)} circle radii on average).`,
    reason:'This is a screen-space bias, not proof that tablet rotation caused it. To test rotation, change the angle slightly by hand while keeping area dimensions fixed, then compare at least 3 new plays with the same client and mod set. Replay files cannot identify the correct physical rotation angle.',
  };
}

function makeRecommendation(history) {
  const rotationHint=makeRotationHint(history);
  const withRotationHint=result=>rotationHint?{...result,rotationHint}:result;
  const relevant = history.filter(row => row?.analyzerRevision === ANALYZER_REVISION && row.comparisonKey && row.area && row.areaKey &&
    row.mode === 0 &&
    row.trajectorySamples >= 5 && Number.isFinite(row.trajectoryCandidates) &&
    row.trajectoryCandidates >= row.trajectorySamples && row.trajectoryCoverage >= 0.4 &&
    Number.isFinite(row.medianSignedLandingErrorRadii) && Number.isFinite(row.areaAimErrorRadii));
  const evidence = {
    inspected:history.length,
    needsReinspection:history.filter(row => row?.analyzerRevision !== ANALYZER_REVISION).length,
    tagged:history.filter(row => row.area).length,
    eligible:relevant.length,
    withAimPattern:relevant.filter(row => Number.isFinite(row.overshoots) && Number.isFinite(row.undershoots) &&
      row.overshoots + row.undershoots >= 5).length,
  };
  if (!relevant.length) {
    const message = evidence.inspected === 0 ? 'Inspect some replays first.' :
      evidence.tagged === 0 ? 'Record the area you used for your inspected replays.' :
      'No inspected plays qualify for a suggestion yet.';
    const refreshNote = evidence.needsReinspection ? 'Reinspect the plays you want to use to update their aim measurements. ' : '';
    return withRotationHint({ status:'insufficient-evidence', message, evidence, reason:refreshNote + 'Use osu!standard plays with a recorded area and at least 40% measured cursor-stop coverage. Modded plays count, but are compared only with the same mod set.', stats:[] });
  }
  const groups = new Map();
  for (const row of relevant) {
    if (!groups.has(row.comparisonKey)) groups.set(row.comparisonKey, []);
    groups.get(row.comparisonKey).push(row);
  }
  // Only compare areas on the same client, map, mod set, mode, CS, and OD.
  // This keeps map difficulty and game timing differences out of the comparison.
  const candidates = [];
  for (const [comparisonKey, rows] of groups) {
    const byArea = new Map();
    for (const row of rows) {
      if (!byArea.has(row.areaKey)) byArea.set(row.areaKey, []);
      byArea.get(row.areaKey).push(row);
    }
    const stats = [...byArea.entries()].map(([areaKey, areaRows]) => {
      const samples = areaRows.reduce((sum, row) => sum + Number(row.trajectorySamples || 0), 0);
      return {
        areaKey,
        areaId: areaRows.at(-1)?.areaId || null,
        areaName: areaRows.at(-1)?.areaName || areaRows.at(-1)?.area?.name || 'Custom area',
        width: areaRows.at(-1)?.area?.width,
        height: areaRows.at(-1)?.area?.height,
        plays: areaRows.length,
        samples,
        medianTrajectoryCoverage: median(areaRows.map(row => row.trajectoryCoverage)),
        medianAimErrorRadii: median(areaRows.map(row => Number(row.areaAimErrorRadii)).filter(Number.isFinite)),
      };
    }).filter(row => row.medianAimErrorRadii !== null);
    const eligible = stats.filter(row => row.plays >= 3 && row.samples >= 30);
    if (eligible.length >= 2) {
      eligible.sort((a, b) => a.medianAimErrorRadii - b.medianAimErrorRadii);
      candidates.push({ comparisonKey, best: eligible[0], runnerUp: eligible[1], stats: eligible });
    }
  }
  if (!candidates.length) {
    const trial = suggestAreaTrial(relevant);
    if (trial) return withRotationHint({...trial, evidence});
    const trialGroups = new Map();
    for (const row of relevant) {
      const playerKey = String(row.playerName || '').trim().toLowerCase();
      if (!playerKey || playerKey === 'unknown player') continue;
      const key = JSON.stringify([playerKey, row.client, row.modKey, row.areaKey]);
      if (!trialGroups.has(key)) trialGroups.set(key, []);
      trialGroups.get(key).push(row);
    }
    let bestGroup = {plays:0, directional:0, directionalStops:0, agreement:0, overShare:0};
    for (const rows of trialGroups.values()) {
      const directional = rows.filter(row => Number.isFinite(row.overshoots) && Number.isFinite(row.undershoots) &&
        Number.isFinite(row.medianSignedLandingErrorRadii) && row.trajectorySamples >= 5 &&
        row.trajectoryCoverage >= 0.4 && row.overshoots + row.undershoots >= 5);
      const directionalStops = directional.reduce((sum,row) => sum + row.overshoots + row.undershoots, 0);
      const overShare = median(directional.map(row => row.overshoots / (row.overshoots + row.undershoots)));
      const over = Number.isFinite(overShare) && overShare > 0.5;
      const agreement = directional.length
        ? directional.filter(row => over ? row.overshoots > row.undershoots : row.undershoots > row.overshoots).length / directional.length
        : 0;
      const candidate = {plays:rows.length, directional:directional.length, directionalStops, agreement, overShare:Number.isFinite(overShare) ? overShare : 0};
      if (candidate.directionalStops > bestGroup.directionalStops ||
          (candidate.directionalStops === bestGroup.directionalStops && candidate.directional > bestGroup.directional)) bestGroup = candidate;
    }
    const consistentShare = Math.max(bestGroup.overShare, 1 - bestGroup.overShare);
    const trialReason = bestGroup.directional < 3
      ? `Only ${bestGroup.directional} plays in the largest matching player, client, mod set, and area group have enough classified over/under stops; 3 are needed. Different maps can count together.`
      : bestGroup.directionalStops < 30
        ? `The largest comparable group has ${bestGroup.directional} usable plays but only ${bestGroup.directionalStops} classified over/under stops; at least 30 are needed to suggest a resize.`
        : consistentShare < 0.65 || bestGroup.agreement < 0.75
          ? 'The eligible plays contain enough stops, but the over/under direction varies too much between plays to justify resizing. A larger area is suggested for consistent undershoots; a smaller area for consistent overshoots.'
          : 'The qualifying stops do not show enough repeatable longitudinal aim bias to justify a size change yet.';
    return withRotationHint({
      status: 'insufficient-evidence',
      message: bestGroup.directional >= 3 && bestGroup.directionalStops >= 30 &&
        (consistentShare < 0.65 || bestGroup.agreement < 0.75)
        ? 'No consistent overaim or underaim pattern yet.' : 'More comparable aim evidence is needed.',
      areaId: null,
      areaName: null,
      reason: trialReason,
      evidence,
      stats: [],
    });
  }
  candidates.sort((a, b) => {
    const aGain = a.runnerUp.medianAimErrorRadii - a.best.medianAimErrorRadii;
    const bGain = b.runnerUp.medianAimErrorRadii - b.best.medianAimErrorRadii;
    return bGain - aGain;
  });
  const chosen = candidates[0];
  const relativeGain = chosen.runnerUp.medianAimErrorRadii > 0
    ? (chosen.runnerUp.medianAimErrorRadii - chosen.best.medianAimErrorRadii) / chosen.runnerUp.medianAimErrorRadii
    : 0;
  const meaningful = relativeGain >= 0.05 && chosen.runnerUp.medianAimErrorRadii - chosen.best.medianAimErrorRadii >= 0.03 &&
    chosen.best.medianTrajectoryCoverage >= chosen.runnerUp.medianTrajectoryCoverage - 0.05;
  return withRotationHint({
    status: meaningful ? 'candidate' : 'mixed',
    evidence,
    message: meaningful
      ? `Try ${chosen.best.areaName} again (${chosen.best.width} × ${chosen.best.height} mm). It had lower aim error on these plays.`
      : 'The areas are too close to call from these plays. Keep testing before changing your setup.',
    areaId: meaningful ? chosen.best.areaId : null,
    areaName: meaningful ? chosen.best.areaName : null,
    suggestedArea: meaningful ? {width:chosen.best.width,height:chosen.best.height} : null,
    reason: 'Comparison uses median along-approach stop error in circle radii and checks measured trajectory coverage. Each area has at least 3 plays and 30 measured stops on the same map, client, player, and mod set.',
    stats: chosen.stats,
  });
}

function pathWithinClient(file, status) {
  if (maps.isStoredReplay?.(file, status.clients.lazer.storageDirs)) return 'lazer';
  for (const client of ['stable', 'lazer']) {
    if (status.clients[client].replayDirs.some(dir => safeInside(dir, file))) return client;
  }
  return 'unknown';
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

async function serveStatic(res, url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return sendJson(res, 400, { error: 'Invalid URL path.' }); }
  if (pathname === '/') pathname = '/index.html';
  const file = path.resolve(PUBLIC_ROOT, '.' + pathname);
  if (!safeInside(PUBLIC_ROOT, file)) return sendJson(res, 403, { error: 'Path is outside the app folder.' });
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return sendJson(res, 404, { error: 'File not found.' });
    res.writeHead(200, { 'content-type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': stat.size, 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch { sendJson(res, 404, { error: 'File not found.' }); }
}

function allowedHost(req) {
  const host = String(req.headers.host || '').toLowerCase();
  return host === `127.0.0.1:${activePort}` || host === `localhost:${activePort}` || host === '127.0.0.1' || host === 'localhost';
}

const server = http.createServer(async (req, res) => {
  if (!allowedHost(req)) return sendJson(res, 403, { error: 'Local requests only.' });
  if (DESKTOP_TOKEN && req.headers['x-orbit-desktop'] !== DESKTOP_TOKEN) {
    return sendJson(res, 403, { error:'Open this page in the Windows app.' });
  }
  const origin = req.headers.origin;
  if (origin) {
    let originUrl;
    try { originUrl = new URL(origin); } catch { return sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' }); }
    if (originUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(originUrl.hostname) || (originUrl.port && Number(originUrl.port) !== activePort)) {
      return sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
    }
  }
  const url = new URL(req.url, `http://127.0.0.1:${activePort}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed.' });
    return await serveStatic(res, url);
  } catch (error) {
    return sendJson(res, error.status || 500, { error: error.message || 'Unexpected server error.' });
  }
});

function openApp() {
  if (process.env.OSU_AIM_COACH_NO_BROWSER === '1' || process.platform !== 'win32') return;
  const url = `http://127.0.0.1:${activePort}`;
  const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

function listenOnAvailablePort(port, attemptsLeft = 20) {
  activePort = port;
  server.once('error', error => {
    if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
      console.warn(`Port ${port} is already in use; trying ${port + 1}.`);
      listenOnAvailablePort(port + 1, attemptsLeft - 1);
      return;
    }
    const message = `Could not start the local replay service: ${error.message}`;
    process.parentPort?.postMessage({error:message});
    console.error(message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    activePort = server.address().port;
    process.parentPort?.postMessage({url:`http://127.0.0.1:${activePort}`});
    console.log(`osu! Aim Coach is running at http://127.0.0.1:${activePort}`);
    console.log('Replay and beatmap files are read locally and are not uploaded.');
    openApp();
  });
}

listenOnAvailablePort(BASE_PORT, DESKTOP_TOKEN ? 0 : 20);

