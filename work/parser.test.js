'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const lzma = require('lzma-purejs');
const { parseReplay, parseBeatmap, analyze } = require('./parser');

function osuString(value) {
  if (!value) return Buffer.from([0]);
  const data = Buffer.from(value, 'utf8');
  let length = data.length;
  const uleb = [];
  do {
    let byte = length & 0x7f;
    length >>>= 7;
    if (length) byte |= 0x80;
    uleb.push(byte);
  } while (length);
  return Buffer.concat([Buffer.from([0x0b, ...uleb]), data]);
}

function makeReplay(frames, options = {}) {
  const compressed = Buffer.from(lzma.compressFile(Buffer.from(frames, 'utf8')));
  const prefix = Buffer.alloc(1 + 4);
  prefix.writeUInt8(0, 0); // osu!standard
  prefix.writeInt32LE(options.clientVersion ?? 20200101, 1);
  const counts = Buffer.alloc(6 * 2 + 4 + 2 + 1 + 4);
  counts.writeUInt16LE(1, 0);
  counts.writeInt32LE(1234, 12);
  counts.writeUInt16LE(1, 16);
  counts.writeUInt8(1, 18);
  const timestamp = Buffer.alloc(8);
  timestamp.writeBigInt64LE(621355968000000000n, 0);
  const replayId = Buffer.alloc(8);
  replayId.writeBigInt64LE(42n, 0);
  return Buffer.concat([
    prefix,
    osuString(options.beatmapHash || 'abc123'),
    osuString('tester'),
    osuString('replay-hash'),
    counts,
    osuString(''), // life bar graph
    timestamp,
    Buffer.from([compressed.length & 0xff, (compressed.length >>> 8) & 0xff, (compressed.length >>> 16) & 0xff, (compressed.length >>> 24) & 0xff]),
    compressed,
    replayId,
  ]);
}

test('parses .osr LZMA frame stream and detects press edges', () => {
  const replay = parseReplay(makeReplay('0|100|100|0,10|101|101|1,20|102|102|1,10|103|103|0,5|104|104|4,-12345|0|0|5'));
  assert.equal(replay.beatmapHash, 'abc123');
  assert.equal(replay.frames.length, 5);
  assert.deepEqual(replay.clicks.map(click => click.timeMs), [10, 45]);
  assert.equal(replay.clicks[1].keys, 4);
});

test('matches circles and returns signed timing plus normalized aim error', () => {
  const beatmap = parseBeatmap([
    'osu file format v14',
    '[General]', 'Mode:0',
    '[Metadata]', 'Title:Sample', 'Artist:Artist', 'Version:Test',
    '[Difficulty]', 'CircleSize:5', 'OverallDifficulty:5',
    '[HitObjects]',
    '100,100,1000,1,0,0:0:0:0:',
    '200,100,2000,1,0,0:0:0:0:',
  ].join('\n'));
  const replay = {
    mode: 0,
    beatmapHash: '',
    modNames: [],
    frames: [
      { timeMs: 1080, x: 100, y: 100, keys: 0 },
      { timeMs: 1090, x: 104, y: 100, keys: 1 },
      { timeMs: 2080, x: 200, y: 100, keys: 0 },
      { timeMs: 2090, x: 210, y: 100, keys: 1 },
    ],
    clicks: [
      { timeMs: 1090, x: 104, y: 100, keys: 1, frameIndex: 1 },
      { timeMs: 2090, x: 210, y: 100, keys: 1, frameIndex: 3 },
    ],
  };
  const result = analyze(replay, beatmap);
  assert.equal(result.summary.matchedCircles, 2);
  assert.equal(result.events[0].offsetMs, 90);
  assert.equal(result.events[0].timing, 'late');
  assert.equal(result.events[0].aim.distancePx, 4);
  assert.equal(result.events[1].aim.distanceRadii, 10 / beatmap.circleRadius);
});

test('reserves slider-head taps before matching nearby circles', () => {
  const beatmap = parseBeatmap([
    'osu file format v14',
    '[General]', 'Mode:0',
    '[Metadata]', 'Title:Sample', 'Artist:Artist', 'Version:Test',
    '[Difficulty]', 'CircleSize:5', 'OverallDifficulty:5',
    '[HitObjects]',
    '100,100,1000,2,0,B|200:100,1,100',
    '200,100,1100,1,0,0:0:0:0:',
  ].join('\n'));
  const replay = {
    mode: 0,
    beatmapHash: '',
    modNames: [],
    frames: [
      { timeMs: 990, x: 100, y: 100, keys: 0 },
      { timeMs: 1005, x: 101, y: 100, keys: 1 },
      { timeMs: 1085, x: 180, y: 100, keys: 0 },
      { timeMs: 1100, x: 200, y: 100, keys: 1 },
    ],
    clicks: [
      { timeMs: 1005, x: 101, y: 100, keys: 1, frameIndex: 1 },
      { timeMs: 1100, x: 200, y: 100, keys: 1, frameIndex: 3 },
    ],
  };
  const result = analyze(replay, beatmap);
  assert.equal(result.summary.matchedNonCircleObjects, 1);
  assert.equal(result.summary.nonCircleMatchedTypes.slider, 1);
  assert.equal(result.summary.unmatchedClicks, 0);
  assert.equal(result.summary.matchedCircles, 1);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].objectIndex, 1);
  assert.equal(result.events[0].offsetMs, 0);
});
