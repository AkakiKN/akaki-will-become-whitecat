'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');

const PLAYFIELD_WIDTH = 512;
const PLAYFIELD_HEIGHT = 384;
const FRAME_START_SENTINEL_X = 256;
const FRAME_START_SENTINEL_Y = -500;
const TRAILER_DELTA = -12345;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_REPLAY_FRAMES = 500_000;
const MAX_DICTIONARY_BYTES = 64 * 1024 * 1024;

function requireLzma() {
  try {
    // lzma-purejs@0.9.3 is a pure-JavaScript implementation. Its
    // decompressFile() accepts an LZMA-alone stream: 5 property bytes,
    // 8-byte uncompressed size, then the raw LZMA payload, matching .osr.
    return require('lzma-purejs');
  } catch (error) {
    const wrapped = new Error('The replay decoder dependency "lzma-purejs" is missing. Run npm install.');
    wrapped.cause = error;
    throw wrapped;
  }
}

class BinaryReader {
  constructor(buffer) {
    this.buffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    this.offset = 0;
  }

  ensure(length, field) {
    if (length < 0 || this.offset + length > this.buffer.length) {
      throw new Error(`Replay file ended while reading ${field || 'data'}.`);
    }
  }

  readByte(field) {
    this.ensure(1, field);
    return this.buffer[this.offset++];
  }

  readUInt16(field) {
    this.ensure(2, field);
    const value = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  readInt32(field) {
    this.ensure(4, field);
    const value = this.buffer.readInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  readUInt32(field) {
    this.ensure(4, field);
    const value = this.buffer.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  readInt64(field) {
    this.ensure(8, field);
    const value = this.buffer.readBigInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  readUInt64(field) {
    this.ensure(8, field);
    const value = this.buffer.readBigUInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  readUleb128(field) {
    let value = 0;
    let factor = 1;
    for (let i = 0; i < 5; i++) {
      const byte = this.readByte(field);
      value += (byte & 0x7f) * factor;
      if ((byte & 0x80) === 0) return value;
      factor *= 128;
    }
    throw new Error(`Invalid ULEB128 length for ${field || 'string'}.`);
  }

  readString(field) {
    const marker = this.readByte(field);
    if (marker === 0) return '';
    if (marker !== 0x0b) throw new Error(`Invalid string marker in replay field ${field || 'unknown'}.`);
    const length = this.readUleb128(field);
    this.ensure(length, field);
    const value = this.buffer.toString('utf8', this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  readByteArray(field, maxLength = 256 * 1024 * 1024) {
    const length = this.readInt32(`${field} length`);
    if (length < 0 || length > maxLength) throw new Error(`Invalid ${field} length (${length}).`);
    this.ensure(length, field);
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
}

function ticksToIso(ticks) {
  // .NET ticks are 100 ns units since 0001-01-01. Keep raw ticks too because
  // dates outside JavaScript's range cannot be represented precisely.
  const unixEpochTicks = 621355968000000000n;
  const unixMs = (ticks - unixEpochTicks) / 10000n;
  const value = Number(unixMs);
  if (!Number.isFinite(value) || Math.abs(value) > 8640000000000000) return null;
  try { return new Date(value).toISOString(); } catch { return null; }
}

function decompressText(compressed, limit) {
  if (compressed.length < 13) throw new Error('Incomplete LZMA header.');
  const declaredSize = compressed.readBigUInt64LE(5);
  if (compressed.readUInt32LE(1) > MAX_DICTIONARY_BYTES ||
      (declaredSize !== 0xffffffffffffffffn && declaredSize > BigInt(limit))) {
    throw new Error('Replay exceeds the supported decompression size.');
  }
  const bytes = Buffer.allocUnsafe(declaredSize === 0xffffffffffffffffn ? limit : Number(declaredSize));
  let length = 0;
  requireLzma().decompressFile(compressed, {
    writeByte(byte) {
      if (length >= bytes.length) throw new Error('Replay exceeds its decompression size.');
      bytes[length++] = byte;
    },
  });
  if (declaredSize !== 0xffffffffffffffffn && length !== Number(declaredSize)) {
    throw new Error('Replay data is truncated.');
  }
  return bytes.toString('utf8', 0, length);
}

function decodeFrames(compressed) {
  if (!compressed?.length) throw new Error('This score has no recorded replay frames.');
  let text;
  try {
    text = decompressText(compressed, MAX_FRAME_BYTES);
  } catch (error) {
    throw new Error(`Could not decompress replay frames: ${error.message ?? String(error)}`);
  }

  const rawFrames = [];
  let timeMs = 0;
  // Count separators before split() so a tiny, highly-compressible replay
  // cannot allocate millions of strings and frame objects in the main process.
  let separators = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 44 && ++separators > MAX_REPLAY_FRAMES) {
      const error = new Error('This replay has more than 500,000 cursor frames and cannot be analyzed safely.');
      error.code = 'REPLAY_FRAME_LIMIT';
      error.status = 422;
      throw error;
    }
  }
  // Walk the decompressed text directly instead of split(',') allocating an
  // additional array with one string per frame. That peak allocation was
  // wasteful for long replays, especially when inspecting a large batch.
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf(',', start);
    if (end < 0) end = text.length;
    if (end > start) {
      const first = text.indexOf('|', start);
      const second = first >= 0 && first < end ? text.indexOf('|', first + 1) : -1;
      const third = second >= 0 && second < end ? text.indexOf('|', second + 1) : -1;
      if (third >= 0 && third < end) {
        const delta = Number(text.slice(start, first));
        const x = Number(text.slice(first + 1, second));
        const y = Number(text.slice(second + 1, third));
        const keys = Number.parseInt(text.slice(third + 1, end), 10);
        if ([delta, x, y, keys].every(Number.isFinite) && delta !== TRAILER_DELTA) {
          // Lazer emitted fractional deltas for a period. osu!lazer's legacy
          // decoder rounds those deltas; keep the same behavior.
          timeMs += Number.isInteger(delta) ? delta : Math.round(delta);
          if (rawFrames.length >= MAX_REPLAY_FRAMES) {
            const error = new Error('This replay has more than 500,000 cursor frames and cannot be analyzed safely.');
            error.code = 'REPLAY_FRAME_LIMIT';
            error.status = 422;
            throw error;
          }
          rawFrames.push({ timeMs, x, y, keys: keys >>> 0 });
        }
      }
    }
    start = end + 1;
  }

  // Stable writes unusual initial replay times around the skip boundary.
  // Mirror the safe timestamp normalization used by lazer's legacy decoder.
  if (rawFrames.length >= 2 && rawFrames[1].timeMs < rawFrames[0].timeMs) {
    const first = rawFrames[0].timeMs;
    rawFrames[1].timeMs = first;
    rawFrames[0].timeMs = 0;
  }
  if (rawFrames.length >= 3 && rawFrames[0].timeMs > rawFrames[2].timeMs) {
    rawFrames[0].timeMs = rawFrames[1].timeMs = rawFrames[2].timeMs;
  }

  const frames = [];
  for (const [index, frame] of rawFrames.entries()) {
    if (index < 2 && frame.x === FRAME_START_SENTINEL_X && frame.y === FRAME_START_SENTINEL_Y) continue;
    if (frames.length && frame.timeMs < frames.at(-1).timeMs) continue;
    frames.push(frame);
  }
  if (!frames.length) throw new Error('This score has no readable replay frames.');
  let previousKeys = 0;
  const clicks = [];
  const mainButtonsMask = 0x0f; // mouse 1/2 and keyboard 1/2; excludes smoke.
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    const pressed = frame.keys & mainButtonsMask;
    const previouslyPressed = previousKeys & mainButtonsMask;
    // Count a key-down edge even if another hit key is still held. Players can
    // alternate keys with a brief overlap, and treating the combined key state
    // as one button would silently lose those taps.
    const newlyPressed = pressed & ~previouslyPressed;
    if (newlyPressed !== 0) {
      clicks.push({ timeMs: frame.timeMs, x: frame.x, y: frame.y, keys: frame.keys, frameIndex: index });
    }
    previousKeys = frame.keys;
  }
  return { frames, clicks, rawFrameCount: rawFrames.length };
}

const MODS = [
  [1 << 0, 'NF'], [1 << 1, 'EZ'], [1 << 2, 'TD'], [1 << 3, 'HD'], [1 << 4, 'HR'],
  [1 << 5, 'SD'], [1 << 6, 'DT'], [1 << 7, 'RX'], [1 << 8, 'HT'], [1 << 9, 'NC'],
  [1 << 10, 'FL'], [1 << 11, 'AT'], [1 << 12, 'SO'], [1 << 13, 'AP'], [1 << 14, 'PF'],
  [1 << 15, '4K'], [1 << 16, '5K'], [1 << 17, '6K'], [1 << 18, '7K'], [1 << 19, '8K'],
  [1 << 20, 'FI'], [1 << 21, 'RD'], [1 << 22, 'CN'], [1 << 23, 'TP'], [1 << 24, '9K'],
  [1 << 25, 'CO'], [1 << 26, '1K'], [1 << 27, '3K'], [1 << 28, '2K'], [1 << 29, 'V2'],
  [1 << 30, 'MR'],
];

function modNames(mask) {
  return MODS.filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name);
}

function parseReplay(buffer) {
  const reader = new BinaryReader(buffer);
  const mode = reader.readByte('mode');
  const clientVersion = reader.readInt32('client version');
  const beatmapHash = reader.readString('beatmap hash').toLowerCase();
  const playerName = reader.readString('player name');
  const replayHash = reader.readString('replay hash');
  const counts = {
    hit300: reader.readUInt16('300 count'),
    hit100: reader.readUInt16('100 count'),
    hit50: reader.readUInt16('50 count'),
    geki: reader.readUInt16('geki count'),
    katu: reader.readUInt16('katu count'),
    miss: reader.readUInt16('miss count'),
  };
  const score = reader.readInt32('score');
  const maxCombo = reader.readUInt16('max combo');
  const perfect = reader.readByte('perfect flag') !== 0;
  const mods = reader.readUInt32('mods');
  const lifeBarGraph = reader.readString('life bar graph');
  const timestampTicks = reader.readInt64('timestamp');
  const compressed = reader.readByteArray('compressed replay');
  let replayId = null;
  if (clientVersion >= 20140721) replayId = reader.readInt64('replay id');
  else if (clientVersion >= 20121008) replayId = BigInt(reader.readInt32('replay id'));

  const decoded = decodeFrames(compressed);
  let modDetails = null;
  if (clientVersion >= 30000001 && reader.offset < reader.buffer.length) {
    try {
      const metadata = reader.readByteArray('lazer score metadata', 1024 * 1024);
      if (metadata.length) {
        const info = JSON.parse(decompressText(metadata, 1024 * 1024));
        if (Array.isArray(info.mods)) modDetails = info.mods;
      }
    } catch { /* Older lazer builds may not supply the extra score information. */ }
  }
  return {
    mode,
    clientVersion,
    client: clientVersion >= 30000000 ? 'lazer' : 'stable-or-legacy',
    beatmapHash,
    playerName,
    replayHash,
    counts,
    score,
    maxCombo,
    perfect,
    mods,
    modNames: modDetails ? modDetails.map(mod => mod.acronym ?? '?') : modNames(mods),
    modDetails,
    lifeBarGraph,
    timestampTicks: timestampTicks.toString(),
    timestamp: ticksToIso(timestampTicks),
    replayId: replayId === null ? null : replayId.toString(),
    frames: decoded.frames,
    clicks: decoded.clicks,
    rawFrameCount: decoded.rawFrameCount,
    trailingBytes: reader.buffer.length - reader.offset,
  };
}

function parseBeatmap(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const sections = new Map();
  let section = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const match = /^\[([^\]]+)\]$/.exec(line);
    if (match) {
      section = match[1];
      if (!sections.has(section)) sections.set(section, []);
      continue;
    }
    if (!section) continue;
    sections.get(section).push(rawLine);
  }
  const general = keyValueSection(sections.get('General') || []);
  const metadata = keyValueSection(sections.get('Metadata') || []);
  const difficulty = keyValueSection(sections.get('Difficulty') || []);
  const mode = numberOr(general.Mode, 0);
  const circleSize = numberOr(difficulty.CircleSize, 5);
  const overallDifficulty = numberOr(difficulty.OverallDifficulty, 5);
  const hitObjects = [];
  let sliders = 0;
  let spinners = 0;
  let holds = 0;
  for (const row of sections.get('HitObjects') || []) {
    const fields = row.split(',');
    if (fields.length < 5) continue;
    const x = Number(fields[0]);
    const y = Number(fields[1]);
    const timeMs = Number(fields[2]);
    const type = Number(fields[3]);
    if (![x, y, timeMs, type].every(Number.isFinite)) continue;
    let objectType = 'unknown';
    if (type & 1) objectType = 'circle';
    else if (type & 2) objectType = 'slider';
    else if (type & 8) objectType = 'spinner';
    else if (type & 128) objectType = 'hold';
    if (objectType === 'slider') sliders++;
    if (objectType === 'spinner') spinners++;
    if (objectType === 'hold') holds++;
    hitObjects.push({ index: hitObjects.length, x, y, timeMs, type, objectType });
  }
  const circleRadius = 54.4 - 4.48 * circleSize;
  return {
    version: /^osu file format v(\d+)/m.exec(text)?.[1] ? Number(/^osu file format v(\d+)/m.exec(text)[1]) : null,
    mode,
    modeName: mode === 0 ? 'osu!standard' : `ruleset ${mode}`,
    audioFilename: general.AudioFilename || '',
    title: metadata.TitleUnicode || metadata.Title || 'Unknown title',
    artist: metadata.ArtistUnicode || metadata.Artist || 'Unknown artist',
    creator: metadata.Creator || '',
    difficultyName: metadata.Version || '',
    beatmapId: numberOr(metadata.BeatmapID, 0),
    beatmapSetId: numberOr(metadata.BeatmapSetID, 0),
    circleSize,
    overallDifficulty,
    approachRate: numberOr(difficulty.ApproachRate, overallDifficulty),
    circleRadius,
    hitObjects,
    counts: {
      circles: hitObjects.filter(object => object.objectType === 'circle').length,
      sliders,
      spinners,
      holds,
    },
  };
}

function keyValueSection(lines) {
  const result = {};
  for (const line of lines) {
    const index = line.indexOf(':');
    if (index < 0) continue;
    result[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return result;
}

function numberOr(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readZipEntries(buffer) {
  // Minimal ZIP central-directory reader for .osz (ZIP) containers. Stored and
  // Deflate entries are supported; encrypted and ZIP64 archives are rejected.
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let eocd = -1;
  const searchStart = Math.max(0, data.length - 65557);
  for (let i = data.length - 22; i >= searchStart; i--) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Beatmap archive is not a valid .osz/.zip file.');
  const entryCount = data.readUInt16LE(eocd + 10);
  const centralSize = data.readUInt32LE(eocd + 12);
  let cursor = data.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || centralSize === 0xffffffff || cursor === 0xffffffff) {
    throw new Error('ZIP64 beatmap archives are not supported yet.');
  }
  if (cursor + centralSize > data.length) throw new Error('Beatmap archive central directory is invalid.');
  const entries = [];
  for (let n = 0; n < entryCount; n++) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Invalid ZIP directory entry.');
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const uncompressedSize = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const localOffset = data.readUInt32LE(cursor + 42);
    const name = data.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (!name.toLowerCase().endsWith('.osu')) continue;
    if (flags & 1) throw new Error('Encrypted beatmap archive entries are not supported.');
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('Invalid local ZIP file entry.');
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const contentStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = data.subarray(contentStart, contentStart + compressedSize);
    if (compressed.length !== compressedSize) throw new Error(`Truncated beatmap entry: ${name}`);
    let contents;
    if (method === 0) contents = Buffer.from(compressed);
    else if (method === 8) contents = zlib.inflateRawSync(compressed, { maxOutputLength: 64 * 1024 * 1024 });
    else throw new Error(`Unsupported ZIP compression method ${method} in ${name}.`);
    if (uncompressedSize !== 0 && contents.length !== uncompressedSize) throw new Error(`Beatmap archive size mismatch for ${name}.`);
    entries.push({ name, buffer: contents });
  }
  return entries;
}

function beatmapFromContainer(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
    return readZipEntries(data).map(entry => ({
      name: entry.name,
      md5: crypto.createHash('md5').update(entry.buffer).digest('hex'),
      text: entry.buffer.toString('utf8'),
      beatmap: parseBeatmap(entry.buffer.toString('utf8')),
    }));
  }
  const text = data.toString('utf8');
  return [{
    name: '',
    md5: crypto.createHash('md5').update(data).digest('hex'),
    text,
    beatmap: parseBeatmap(text),
  }];
}

function lowerBoundTime(items, timeMs) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].timeMs < timeMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function normalizedVector(x, y) {
  const length = Math.hypot(x, y);
  return length > 0 ? {x:x / length, y:y / length, length} : null;
}

function continuousFrames(frames, firstIndex, lastIndex) {
  if (firstIndex < 0 || lastIndex >= frames.length || lastIndex < firstIndex) return false;
  for (let i = firstIndex + 1; i <= lastIndex; i++) {
    const gap = frames[i].timeMs - frames[i - 1].timeMs;
    if (gap < 0 || gap > 40) return false;
  }
  return true;
}

function departureTowardNext(frames, startIndex, target, nextTarget, radius) {
  for (let endIndex = startIndex + 2; endIndex <= Math.min(frames.length - 1, startIndex + 4); endIndex++) {
    if (!continuousFrames(frames, startIndex, endIndex)) break;
    const start = frames[startIndex], end = frames[endIndex];
    const moveX = end.x - start.x, moveY = end.y - start.y;
    const move = normalizedVector(moveX, moveY);
    if (!move || move.length < Math.max(5, radius * 0.15)) continue;
    const nextX = nextTarget.x - start.x, nextY = nextTarget.y - start.y;
    const towardNext = normalizedVector(nextX, nextY);
    if (!towardNext) continue;
    const alignment = move.x * towardNext.x + move.y * towardNext.y;
    const nextDistanceBefore = Math.hypot(nextX, nextY);
    const nextDistanceAfter = Math.hypot(nextTarget.x - end.x, nextTarget.y - end.y);
    const targetDistanceBefore = Math.hypot(start.x - target.x, start.y - target.y);
    const targetDistanceAfter = Math.hypot(end.x - target.x, end.y - target.y);
    if (alignment >= 0.65 && nextDistanceAfter <= nextDistanceBefore - Math.max(2, move.length * 0.18) &&
        targetDistanceAfter >= targetDistanceBefore + Math.max(2, move.length * 0.15)) return endIndex;
  }
  return -1;
}

function findLanding(frames, targetTimeMs, target, nextTarget, radius) {
  if (!nextTarget || Math.hypot(nextTarget.x - target.x, nextTarget.y - target.y) < radius * 1.25) {
    return {status:'ambiguous', reason:'next-target-stacked-or-unavailable'};
  }

  const startTime = targetTimeMs - 180;
  const endTime = targetTimeMs + 500;
  const firstIndex = lowerBoundTime(frames, startTime);
  if (firstIndex >= frames.length) return {status:'ambiguous', reason:'target-outside-recorded-frame-range'};
  let pathStartIndex = firstIndex;
  let path = [frames[firstIndex]];
  let gapBeforeEnd = false;
  for (let i = firstIndex + 1; i < frames.length && frames[i].timeMs <= endTime; i++) {
    const previous = frames[i - 1];
    const gap = frames[i].timeMs - previous.timeMs;
    if (gap < 0 || gap > 40) {
      gapBeforeEnd = true;
      if (frames[i].timeMs < targetTimeMs) {
        pathStartIndex = i;
        path = [frames[i]];
        continue;
      }
      break;
    }
    path.push(frames[i]);
  }
  if (path.length < 4 || path.at(-1).timeMs - path[0].timeMs < 30) {
    return {status:'ambiguous', reason:'insufficient-target-trajectory'};
  }

  const jitter = Math.max(1.5, radius * 0.055);
  // A landing is a short low-motion cluster followed by a clear departure
  // toward the next object. The window is anchored to map time, never to
  // the press time, so early/late tapping cannot change this label.
  for (let i = 0; i + 2 < path.length; i++) {
    if (path[i].timeMs < targetTimeMs - 80) continue;
    for (let j = i + 2; j < Math.min(path.length, i + 5); j++) {
      if (path[j].timeMs - path[i].timeMs < 24) continue;
      let settled = true;
      for (let k = i; k <= j; k++) {
        for (let m = i; m < k; m++) {
          if (Math.hypot(path[k].x - path[m].x, path[k].y - path[m].y) > jitter) settled = false;
        }
      }
      if (!settled) continue;
      const departureEnd = departureTowardNext(path, j, target, nextTarget, radius);
      if (departureEnd < 0) continue;
      const cluster = path.slice(i, j + 1);
      const landing = {
        x:cluster.reduce((sum, frame) => sum + frame.x, 0) / cluster.length,
        y:cluster.reduce((sum, frame) => sum + frame.y, 0) / cluster.length,
        timeMs:(cluster[0].timeMs + cluster.at(-1).timeMs) / 2,
        pathIndex:(i + j) / 2,
        method:'settle',
      };
      if (Math.hypot(landing.x - target.x, landing.y - target.y) > radius * 3) continue;
      return {status:'measured', landing, exit:{x:path[departureEnd].x,y:path[departureEnd].y}, path, firstIndex:pathStartIndex, departureEnd, gapBeforeEnd};
    }
  }

  // Some replays have no stationary frames. A pronounced course change can
  // still expose the landing point, provided the outgoing leg clearly heads
  // toward the next target and leaves the current one.
  for (let i = 2; i + 2 < path.length; i++) {
    if (path[i].timeMs < targetTimeMs - 100) continue;
    const incomingStart = path[i - 2], pivot = path[i], outgoingEnd = path[i + 2];
    const incoming = normalizedVector(pivot.x - incomingStart.x, pivot.y - incomingStart.y);
    const outgoing = normalizedVector(outgoingEnd.x - pivot.x, outgoingEnd.y - pivot.y);
    if (!incoming || !outgoing || incoming.length < Math.max(3, radius * 0.1) || outgoing.length < Math.max(4, radius * 0.12)) continue;
    const turnCos = incoming.x * outgoing.x + incoming.y * outgoing.y;
    if (turnCos >= 0.85) continue;
    const next = normalizedVector(nextTarget.x - pivot.x, nextTarget.y - pivot.y);
    if (!next || outgoing.x * next.x + outgoing.y * next.y < 0.65) continue;
    const beforeDistance = Math.hypot(incomingStart.x - target.x, incomingStart.y - target.y);
    const atDistance = Math.hypot(pivot.x - target.x, pivot.y - target.y);
    const afterDistance = Math.hypot(outgoingEnd.x - target.x, outgoingEnd.y - target.y);
    if (atDistance > radius * 3 || beforeDistance <= atDistance || afterDistance < atDistance + Math.max(2, radius * 0.08)) continue;
    return {
      status:'measured',
      landing:{x:pivot.x, y:pivot.y, timeMs:pivot.timeMs, pathIndex:i, method:'turn'},
      exit:{x:outgoingEnd.x,y:outgoingEnd.y},
      path, firstIndex:pathStartIndex, departureEnd:i + 2, gapBeforeEnd,
    };
  }
  return {status:'ambiguous', reason:gapBeforeEnd ? 'frame-gap-before-clear-landing' : 'no-clear-stop-or-turn', path, firstIndex:pathStartIndex};
}

function findApproachAxis(frames, startIndex, landingIndex, target) {
  let runStart = -1;
  let runEnd = -1;
  let best = null;
  const finish = () => {
    const hasRun = runStart >= 0 && runEnd > runStart;
    const first = frames[runStart], last = frames[runEnd];
    runStart = runEnd = -1;
    if (!hasRun) return;
    const startDistance = Math.hypot(first.x - target.x, first.y - target.y);
    const endDistance = Math.hypot(last.x - target.x, last.y - target.y);
    const drop = startDistance - endDistance;
    if (drop >= Math.max(4, (target.radius || 0) * 0.15) && startDistance >= (target.radius || 0) * 0.7 &&
        (!best || drop > best.drop)) best = {first, last, drop};
  };
  for (let i = startIndex; i < landingIndex; i++) {
    if (!continuousFrames(frames, i, i + 1)) { finish(); continue; }
    const distanceA = Math.hypot(frames[i].x - target.x, frames[i].y - target.y);
    const distanceB = Math.hypot(frames[i + 1].x - target.x, frames[i + 1].y - target.y);
    if (runStart < 0) runStart = i;
    if (distanceB < distanceA - 0.35) runEnd = i + 1;
    else if (distanceB > distanceA + Math.max(1.5, (target.radius || 0) * 0.04)) finish();
  }
  finish();
  if (!best) return null;
  // Project against the observed approach so a sideways offset does not
  // become a longitudinal error merely because the cursor missed the center.
  return normalizedVector(best.last.x - best.first.x, best.last.y - best.first.y);
}

function classifyAim(frames, object, nextObject, radius) {
  const target = {x:object.x, y:object.y, radius};
  const nextTarget = nextObject ? {x:nextObject.x, y:nextObject.y} : null;
  const landingResult = findLanding(frames, object.timeMs, target, nextTarget, radius);
  if (landingResult.status !== 'measured') {
    return {
      dx:null, dy:null, distancePx:null, distanceRadii:null, stop:null, target:{x:target.x,y:target.y},
      aimClass:'uncertain', signedLandingErrorRadii:null,
      trajectory:{status:'ambiguous', aimClass:'uncertain', reason:landingResult.reason || 'trajectory-unavailable'},
    };
  }
  const landing = landingResult.landing;
  const landingIndex = landingResult.firstIndex + Math.round(landing.pathIndex);
  const approachStart = Math.max(landingResult.firstIndex, lowerBoundTime(frames, object.timeMs - 260));
  const axis = findApproachAxis(frames, approachStart, landingIndex, target);
  if (!axis) {
    return {
      dx:null, dy:null, distancePx:null, distanceRadii:null, stop:{x:landing.x,y:landing.y}, exit:landingResult.exit, target:{x:target.x,y:target.y},
      aimClass:'uncertain', signedLandingErrorRadii:null,
      trajectory:{status:'ambiguous', aimClass:'uncertain', reason:'approach-direction-unavailable', landingMethod:landing.method},
    };
  }
  const dx = landing.x - target.x;
  const dy = landing.y - target.y;
  const distancePx = Math.hypot(dx, dy);
  const signedLandingErrorPx = dx * axis.x + dy * axis.y;
  const crossTrackPx = Math.abs(dx * axis.y - dy * axis.x);
  // Test the continuous cursor path, not only sampled frame points, so a fast
  // movement that crosses the circle between two frames still counts as an
  // entry. Path entry and the stop's along-approach error are independent:
  // a side miss can still be an overshoot or undershoot.
  const approachPath = landingResult.path || [];
  const pathEnd = Math.min(approachPath.length - 1, Math.ceil(landing.pathIndex));
  let closestPathPx = Infinity;
  for (let i = 0; i <= pathEnd; i++) {
    const point = approachPath[i];
    closestPathPx = Math.min(closestPathPx, Math.hypot(point.x - target.x, point.y - target.y));
    if (i >= pathEnd) continue;
    const next = approachPath[i + 1];
    const vx = next.x - point.x, vy = next.y - point.y;
    const lengthSq = vx * vx + vy * vy;
    const t = lengthSq ? Math.max(0, Math.min(1, ((target.x - point.x) * vx + (target.y - point.y) * vy) / lengthSq)) : 0;
    closestPathPx = Math.min(closestPathPx, Math.hypot(point.x + t * vx - target.x, point.y + t * vy - target.y));
  }
  const enteredCircle = closestPathPx <= radius + 1e-6;
  const lateralMiss = !enteredCircle && crossTrackPx > radius * 0.25 && distancePx >= radius * 0.8;
  const signedLandingErrorRadii = signedLandingErrorPx / radius;
  const directionSeverity = signedLandingErrorRadii >= 1 ? 'far-overshoot'
    : signedLandingErrorRadii <= -1 ? 'far-undershoot' : 'normal';
  const deadband = radius * 0.2;
  const aimClass = signedLandingErrorPx > deadband ? 'overshoot' : signedLandingErrorPx < -deadband ? 'undershoot' : 'centered';
  const missCategory = enteredCircle ? 'entered'
    : lateralMiss ? 'lateral'
      : closestPathPx <= radius * 1.5 ? 'near' : 'wide';
  // Screen coordinates increase downward. Positive signed cross-track means
  // the landing is clockwise/right of the approach axis in screen space.
  const signedCrossTrackScreenYDownRadii = (axis.x * dy - axis.y * dx) / radius;
  // Keep the observed cursor frames from approach through the first departure
  // movement so the UI can draw the real path, not a straight-line guess.
  const traceStart = Math.max(0, Math.min(landingResult.path.length - 1, approachStart - landingResult.firstIndex));
  const traceEnd = Math.max(traceStart, Math.min(landingResult.path.length - 1, landingResult.departureEnd));
  const traceFrames = landingResult.path.slice(traceStart, traceEnd + 1);
  const maxTracePoints = 36;
  const cursorPath = traceFrames.length > maxTracePoints
    ? Array.from({length:maxTracePoints}, (_, index) => {
      const frame = traceFrames[Math.round(index * (traceFrames.length - 1) / (maxTracePoints - 1))];
      return {x:frame.x,y:frame.y,timeMs:frame.timeMs};
    })
    : traceFrames.map(frame => ({x:frame.x,y:frame.y,timeMs:frame.timeMs}));
  return {
    dx, dy, distancePx, distanceRadii:distancePx / radius, stop:{x:landing.x,y:landing.y}, exit:landingResult.exit, target:{x:target.x,y:target.y,radius},
    cursorPath,
    aimClass, signedLandingErrorRadii,
    trajectory:{
      status:'measured', aimClass, signedLandingErrorRadii, signedLandingErrorPx, directionSeverity,
      approachAxis:{x:axis.x,y:axis.y}, crossTrackRadii:crossTrackPx / radius,
      signedCrossTrackScreenYDownRadii, enteredCircle, lateralMiss, missCategory,
      closestApproachRadii:closestPathPx / radius,
      landingMethod:landing.method, landingTimeMs:landing.timeMs,
    },
  };
}

const supportedMods = new Set([
  'NF', 'EZ', 'HD', 'HR', 'SD', 'DT', 'HT', 'NC', 'FL', 'SO', 'PF', 'V2', 'CL', 'DC', 'BL', 'FI',
]);

function analyze(replay, beatmap) {
  if (replay.mode !== 0 || beatmap.mode !== 0) {
    throw new Error('Replay analysis supports osu!standard. Choose a replay from that mode.');
  }
  if (replay.beatmapHash && beatmap.md5 && replay.beatmapHash !== beatmap.md5.toLowerCase()) {
    throw new Error('The beatmap does not match the replay. Use the exact version played.');
  }
  const mods = replay.modNames ?? [];
  const unsupported = mods.filter(mod => !supportedMods.has(mod));
  if (unsupported.length) throw new Error('Analysis does not yet support these mods: ' + unsupported.join(', ') + '.');

  const hardRock = mods.includes('HR');
  const easy = mods.includes('EZ');
  const circleSize = beatmap.circleSize * (hardRock ? 1.3 : easy ? 0.5 : 1);
  const overallDifficulty = beatmap.overallDifficulty * (hardRock ? 1.4 : easy ? 0.5 : 1);
  const radius = 54.4 - 4.48 * Math.min(10, Math.max(0, circleSize));
  const hitWindowMs = 199.5 - 10 * Math.min(10, Math.max(0, overallDifficulty));
  const warnings = ['Circle matches are estimates. Stacked circles and notelock can differ from in-game judgments.'];
  if (beatmap.counts?.sliders || beatmap.counts?.spinners || beatmap.counts?.holds) {
    warnings.push('Slider, spinner, and hold objects do not receive circle trajectory analysis.');
  }
  const objects = [...beatmap.hitObjects].sort((a, b) => a.timeMs - b.timeMs || a.index - b.index);
  const circles = objects.filter(object => object.objectType === 'circle');
  const nextCircleByObject = new Map(circles.map((object, index) => [object.index, circles[index + 1] || null]));
  const clicks = replay.clicks ?? [];
  const frames = replay.frames ?? [];
  const usedObjects = new Set();
  const matchedObjects = [];
  const events = [];
  const clickByObject = new Map();
  for (const click of clicks) {
    let bestIndex = -1;
    let bestScore = Infinity;
    const start = lowerBoundTime(objects, click.timeMs - hitWindowMs);
    for (let i = start; i < objects.length; i++) {
      const candidate = objects[i];
      const difference = Math.abs(click.timeMs - candidate.timeMs);
      if (candidate.timeMs > click.timeMs + hitWindowMs) break;
      if (usedObjects.has(i)) continue;
      const targetY = hardRock ? PLAYFIELD_HEIGHT - candidate.y : candidate.y;
      const distance = Math.hypot(click.x - candidate.x, click.y - targetY) / radius;
      // Time identifies the object. Cursor position only breaks close timing
      // ties so large aim misses remain available to trajectory analysis.
      const score = difference / hitWindowMs + Math.min(distance, 5) * 0.12 + (distance > 1 ? 0.2 : 0);
      if (score < bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) continue;
    usedObjects.add(bestIndex);
    const object = objects[bestIndex];
    matchedObjects.push(object);
    if (object.objectType === 'circle') clickByObject.set(object.index, click);
  }
  const firstFrameTime = frames[0]?.timeMs ?? Infinity;
  const lastFrameTime = frames.at(-1)?.timeMs ?? -Infinity;
  // Keep the set of measured targets independent of which keys were pressed.
  const trajectoryCircles = circles.filter(object =>
    object.timeMs >= firstFrameTime - 180 && object.timeMs <= lastFrameTime);
  for (const object of trajectoryCircles) {
    const nextObject = nextCircleByObject.get(object.index) || null;
    const aim = classifyAim(
      frames,
      {...object, y:hardRock ? PLAYFIELD_HEIGHT - object.y : object.y},
      nextObject ? {...nextObject, y:hardRock ? PLAYFIELD_HEIGHT - nextObject.y : nextObject.y} : null,
      radius,
    );
    events.push({
      objectIndex:object.index,
      targetTimeMs:object.timeMs,
      clickAssociated:clickByObject.has(object.index),
      aim,
      confidence:'estimated',
    });
  }
  const measuredEvents = events.filter(event => event.aim.trajectory.status === 'measured');
  const ambiguousTrajectories = events.length - measuredEvents.length;
  const distances = measuredEvents.map(event => event.aim.distancePx);
  // Area resizing should use error along the approach direction. Keep the
  // longitudinal component of side misses while excluding their lateral
  // component from this resize signal.
  const directionalDistances = measuredEvents.map(event => Math.abs(event.aim.signedLandingErrorRadii)).filter(Number.isFinite);
  const signedLandingErrors = measuredEvents.map(event => event.aim.signedLandingErrorRadii).filter(Number.isFinite).sort((a,b) => a - b);
  const signedCrossTrackErrors = measuredEvents
    .map(event => event.aim.trajectory.signedCrossTrackScreenYDownRadii)
    .filter(Number.isFinite);
  function middle(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  }
  function typicalSpread(values) {
    const center = middle(values);
    return middle(values.map(value => Math.abs(value - center)));
  }
  const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const aimCounts = {};
  for (const event of measuredEvents) aimCounts[event.aim.aimClass] = (aimCounts[event.aim.aimClass] || 0) + 1;
  const enteredTargets = measuredEvents.filter(event => event.aim.trajectory.enteredCircle === true).length;
  const lateralMisses = measuredEvents.filter(event => event.aim.trajectory.lateralMiss === true).length;
  const supportedOtherObjects = (beatmap.counts?.sliders || 0) + (beatmap.counts?.spinners || 0) + (beatmap.counts?.holds || 0);
  return {
    summary: {
      circles: circles.length,
      clicks: clicks.length,
      matchedCircles: clickByObject.size,
      unmatchedCircles: Math.max(0, circles.length - clickByObject.size),
      matchedNonCircleObjects: matchedObjects.filter(object => object.objectType !== 'circle').length,
      nonCircleMatchedTypes: matchedObjects.reduce((counts, object) => {
        if (object.objectType !== 'circle') counts[object.objectType] = (counts[object.objectType] || 0) + 1;
        return counts;
      }, {}),
      unmatchedClicks: Math.max(0, clicks.length - matchedObjects.length),
      meanAimErrorPx: mean(distances),
      meanAimErrorRadii: mean(measuredEvents.map(event => event.aim.distanceRadii).filter(Number.isFinite)),
      areaAimErrorRadii: mean(directionalDistances),
      meanAlongApproachAimErrorRadii: mean(directionalDistances),
      meanSignedCrossTrackScreenYDownRadii: mean(signedCrossTrackErrors),
      aimSpreadAlong: typicalSpread(signedLandingErrors),
      aimSpreadSide: typicalSpread(signedCrossTrackErrors),
      enteredTargets,
      trajectorySamples:measuredEvents.length,
      trajectoryCandidates:events.length,
      trajectoryCoverage:events.length ? measuredEvents.length / events.length : 0,
      ambiguousTrajectories,
      medianSignedLandingErrorRadii:signedLandingErrors.length
        ? (signedLandingErrors.length % 2
          ? signedLandingErrors[(signedLandingErrors.length - 1) / 2]
          : (signedLandingErrors[signedLandingErrors.length / 2 - 1] + signedLandingErrors[signedLandingErrors.length / 2]) / 2)
        : null,
      overshoots: aimCounts.overshoot || 0,
      undershoots: aimCounts.undershoot || 0,
      centered: aimCounts.centered || 0,
      lateralMisses,
      nearMisses: measuredEvents.filter(event => event.aim.trajectory.missCategory === 'near').length,
      wideMisses: measuredEvents.filter(event => event.aim.trajectory.missCategory === 'wide').length,
      aimDirectionCounts: aimCounts,
      excludedNonCircleObjects: supportedOtherObjects,
    },
    events,
    warnings,
  };
}

module.exports = {
  PLAYFIELD_WIDTH,
  PLAYFIELD_HEIGHT,
  BinaryReader,
  parseReplay,
  decodeFrames,
  parseBeatmap,
  beatmapFromContainer,
  readZipEntries,
  analyze,
};
