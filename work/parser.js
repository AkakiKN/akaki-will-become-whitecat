'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');

const PLAYFIELD_WIDTH = 512;
const PLAYFIELD_HEIGHT = 384;
const FRAME_START_SENTINEL_X = 256;
const FRAME_START_SENTINEL_Y = -500;
const TRAILER_DELTA = -12345;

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

function decodeFrames(compressed) {
  if (!compressed || compressed.length === 0) return [];
  if (compressed.length < 13) throw new Error('Replay compressed data is too short to contain LZMA headers.');
  let bytes;
  try {
    const decoded = requireLzma().decompressFile(compressed);
    bytes = Buffer.from(decoded);
  } catch (error) {
    throw new Error(`Could not decompress replay frames: ${error.message}`);
  }

  const text = bytes.toString('utf8');
  const rawFrames = [];
  let timeMs = 0;
  for (const raw of text.split(',')) {
    if (!raw) continue;
    const parts = raw.split('|');
    if (parts.length < 4) continue;
    const delta = Number(parts[0]);
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    const keys = Number.parseInt(parts[3], 10);
    if (![delta, x, y, keys].every(Number.isFinite)) continue;
    if (delta === TRAILER_DELTA) continue; // final RNG seed marker

    // Lazer emitted fractional deltas for a period. osu!lazer's legacy
    // decoder rounds those deltas; keep the same behavior and avoid parsing
    // large integer deltas through 32-bit floats.
    const roundedDelta = Number.isInteger(delta) ? delta : Math.round(delta);
    timeMs += roundedDelta;
    rawFrames.push({ timeMs, x, y, keys: keys >>> 0 });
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

  const frames = rawFrames.filter(frame => !(frame.x === FRAME_START_SENTINEL_X && frame.y === FRAME_START_SENTINEL_Y));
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
    modNames: modNames(mods),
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

function framePositionAt(frames, timeMs) {
  if (!frames.length) return null;
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].timeMs < timeMs) lo = mid + 1;
    else hi = mid;
  }
  const after = frames[lo];
  const before = frames[lo - 1];
  if (!before) return after;
  if (!after) return before;
  const span = after.timeMs - before.timeMs;
  if (span <= 0) return after;
  const t = Math.max(0, Math.min(1, (timeMs - before.timeMs) / span));
  return { timeMs, x: before.x + (after.x - before.x) * t, y: before.y + (after.y - before.y) * t, keys: after.keys };
}

function pointSegmentDistance(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lengthSquared = vx * vx + vy * vy;
  if (lengthSquared === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lengthSquared));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function classifyAim(frames, click, object, radius) {
  const dx = click.x - object.x;
  const dy = click.y - object.y;
  const distancePx = Math.hypot(dx, dy);
  const normalizedDistance = radius > 0 ? distancePx / radius : null;
  const recent = frames.filter(frame => frame.timeMs >= click.timeMs - 120 && frame.timeMs <= click.timeMs);
  const crossed = recent.slice(1).some((frame, i) =>
    pointSegmentDistance(object.x, object.y, recent[i].x, recent[i].y, frame.x, frame.y) <= Math.max(2, radius * 0.25));
  const previous = recent.length >= 2 ? recent[recent.length - 2] : null;
  let radialVelocity = null;
  if (previous) {
    const previousDistance = Math.hypot(previous.x - object.x, previous.y - object.y);
    radialVelocity = distancePx - previousDistance;
  }
  let aimClass = 'centered';
  if (normalizedDistance !== null && normalizedDistance > 0.25) {
    if (crossed && distancePx > radius * 0.25 && radialVelocity !== null && radialVelocity > 0) aimClass = 'overshoot';
    else if (!crossed && radialVelocity !== null && radialVelocity < 0) aimClass = 'undershoot';
    else if (Math.abs(dx) >= Math.abs(dy)) aimClass = dx < 0 ? 'left' : 'right';
    else aimClass = dy < 0 ? 'up' : 'down';
  }
  return { dx, dy, distancePx, distanceRadii: normalizedDistance, crossedTargetBeforeClick: crossed, aimClass };
}

function analyze(replay, beatmap) {
  const warnings = [];
  if (replay.mode !== 0) warnings.push('This first analyzer is for osu!standard replays only.');
  if (beatmap.mode !== 0) warnings.push('This first analyzer is for osu!standard beatmaps only.');
  if (replay.beatmapHash && beatmap.md5 && replay.beatmapHash !== beatmap.md5.toLowerCase()) {
    warnings.push('The selected beatmap hash does not match the replay; confirm this is the exact map version played.');
  }
  if (replay.modNames?.length) warnings.push(`Mods present (${replay.modNames.join(', ')}); this first-pass analysis does not reproduce every modded gameplay timing rule.`);
  if (beatmap.counts?.sliders || beatmap.counts?.spinners || beatmap.counts?.holds) {
    warnings.push('Slider, spinner, and hold objects are not included in circle-by-circle analysis yet.');
  }
  const objects = [...beatmap.hitObjects].sort((a, b) => a.timeMs - b.timeMs || a.index - b.index);
  const circles = objects.filter(object => object.objectType === 'circle');
  const clicks = replay.clicks || [];
  const frames = replay.frames || [];
  const hitWindowMs = Math.max(100, 199.5 - 10 * beatmap.overallDifficulty);
  const usedObjects = new Set();
  const matchedObjects = [];
  const events = [];
  for (const click of clicks) {
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < objects.length; i++) {
      if (usedObjects.has(i)) continue;
      const difference = Math.abs(click.timeMs - objects[i].timeMs);
      if (difference < bestDistance) { bestDistance = difference; bestIndex = i; }
      // Hit objects are chronologically ordered; once we've moved well past this
      // click, later objects cannot be the nearest candidate.
      if (objects[i].timeMs > click.timeMs + hitWindowMs) break;
    }
    if (bestIndex < 0 || bestDistance > hitWindowMs) continue;
    usedObjects.add(bestIndex);
    const object = objects[bestIndex];
    matchedObjects.push(object);
    // Slider heads, spinners, and holds can be closer in time to a press than
    // a nearby circle. Reserve their object start so that press cannot be
    // misattributed to that circle, but deliberately emit no aim/timing detail.
    if (object.objectType !== 'circle') continue;
    const offsetMs = click.timeMs - object.timeMs;
    events.push({
      objectIndex: object.index,
      targetTimeMs: object.timeMs,
      clickTimeMs: click.timeMs,
      offsetMs,
      timing: offsetMs < -10 ? 'early' : offsetMs > 10 ? 'late' : 'near-zero',
      cursor: { x: click.x, y: click.y },
      aim: classifyAim(frames, click, object, beatmap.circleRadius),
      confidence: replay.modNames?.length ? 'reduced-mods' : 'basic',
    });
  }
  const offsets = events.map(event => event.offsetMs);
  const distances = events.map(event => event.aim.distancePx);
  const absOffsets = offsets.map(Math.abs).sort((a, b) => a - b);
  const sortedOffsets = [...offsets].sort((a, b) => a - b);
  const median = values => values.length ? (values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2) : null;
  const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const aimCounts = {};
  for (const event of events) aimCounts[event.aim.aimClass] = (aimCounts[event.aim.aimClass] || 0) + 1;
  const supportedOtherObjects = (beatmap.counts?.sliders || 0) + (beatmap.counts?.spinners || 0) + (beatmap.counts?.holds || 0);
  return {
    summary: {
      circles: circles.length,
      clicks: clicks.length,
      matchedCircles: events.length,
      unmatchedCircles: Math.max(0, circles.length - events.length),
      matchedNonCircleObjects: matchedObjects.filter(object => object.objectType !== 'circle').length,
      nonCircleMatchedTypes: matchedObjects.reduce((counts, object) => {
        if (object.objectType !== 'circle') counts[object.objectType] = (counts[object.objectType] || 0) + 1;
        return counts;
      }, {}),
      unmatchedClicks: Math.max(0, clicks.length - matchedObjects.length),
      early: events.filter(event => event.timing === 'early').length,
      nearZero: events.filter(event => event.timing === 'near-zero').length,
      late: events.filter(event => event.timing === 'late').length,
      medianOffsetMs: median(sortedOffsets),
      meanAbsoluteOffsetMs: mean(absOffsets),
      meanAimErrorPx: mean(distances),
      meanAimErrorRadii: mean(events.map(event => event.aim.distanceRadii).filter(Number.isFinite)),
      overshoots: aimCounts.overshoot || 0,
      undershoots: aimCounts.undershoot || 0,
      aimDirectionCounts: aimCounts,
      excludedNonCircleObjects: supportedOtherObjects,
      hitWindowMs,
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
