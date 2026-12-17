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

test('associates taps while excluding target paths without a visible landing', () => {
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
  assert.equal(result.events[0].clickAssociated, true);
  assert.equal(result.events[0].aim.trajectory.status, 'ambiguous');
  assert.equal(result.events[0].aim.distancePx, null);
  assert.equal(result.events[1].aim.trajectory.status, 'ambiguous');
  assert.equal(result.summary.trajectorySamples, 0);
  assert.equal(result.summary.trajectoryCandidates, 2);
  assert.equal(result.summary.ambiguousTrajectories, 2);
  assert.equal(result.summary.meanAimErrorRadii, null);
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
  assert.equal(result.events[0].clickAssociated, true);
});

test('rejects unreasonable LZMA headers before allocating', () => {
  const { decodeFrames } = require('./parser');
  const bytes = Buffer.alloc(13);
  bytes.writeUInt32LE(0x7fffffff, 1);
  assert.throws(() => decodeFrames(bytes), /decompression size/);
  assert.throws(() => decodeFrames(Buffer.alloc(0)), /no recorded replay frames/);
});

function singleCircle(x = 100, y = 100) {
  return parseBeatmap(['osu file format v14', '[General]', 'Mode:0',
    '[Difficulty]', 'CircleSize:5', 'OverallDifficulty:5', '[HitObjects]',
    `${x},${y},1000,1,0,0:0:0:0:`].join('\n'));
}

test('time association, Hard Rock, and speed mods do not turn an unclear path into an aim sample', () => {
  const replay = parseReplay(makeReplay('0|450|450|0,980|450|450|1,10|80|284|0,25|100|284|4'));
  replay.modNames = ['HR', 'DT'];
  replay.modDetails = [{ acronym: 'DT', settings: { speed_change: 1.25 } }];
  const result = analyze(replay, singleCircle());
  assert.equal(result.summary.matchedCircles, 1);
  assert.equal(result.summary.unmatchedClicks, 1);
  assert.equal(result.events[0].clickAssociated, true);
  assert.equal(result.events[0].aim.trajectory.status, 'ambiguous');
  assert.equal(result.events[0].aim.distanceRadii, null);
});

function twoCircleBeatmap(firstX = 100, nextX = 200) {
  return parseBeatmap(['osu file format v14', '[General]', 'Mode:0',
    '[Difficulty]', 'CircleSize:5', 'OverallDifficulty:5', '[HitObjects]',
    `${firstX},100,1000,1,0,0:0:0:0:`,
    `${nextX},100,1200,1,0,0:0:0:0:`].join('\n'));
}

function replayFromPoints(points) {
  let previousTime = 0;
  const encoded = points.map(point => {
    const delta = point.time - previousTime;
    previousTime = point.time;
    return `${delta}|${point.x}|${point.y}|${point.keys ?? 0}`;
  }).join(',');
  return parseReplay(makeReplay(encoded));
}

function passAndStopReplay(firstPressTime = 980) {
  const points = [
    {time:900,x:40,y:100}, {time:930,x:60,y:100}, {time:960,x:85,y:100},
    {time:980,x:97,y:100,keys:firstPressTime <= 980 ? 1 : 0},
    {time:990,x:105,y:100,keys:firstPressTime <= 990 ? 1 : 0},
    {time:1000,x:110,y:100,keys:firstPressTime <= 1000 ? 1 : 0},
    {time:1015,x:120,y:100,keys:firstPressTime <= 1015 ? 1 : 0},
    {time:1030,x:120,y:100,keys:firstPressTime <= 1030 ? 1 : 0},
    {time:1045,x:120,y:100,keys:firstPressTime <= 1045 ? 1 : 0},
    {time:1060,x:120,y:100,keys:firstPressTime <= 1060 ? 1 : 0},
    {time:1075,x:145,y:100,keys:firstPressTime <= 1075 ? 1 : 0},
    {time:1090,x:180,y:100,keys:firstPressTime <= 1090 ? 1 : 0},
    {time:1200,x:200,y:100,keys:0}, {time:1201,x:200,y:100,keys:1},
  ];
  if (firstPressTime > 980) {
    const press = points.find(point => point.time === firstPressTime);
    if (press) press.keys = 1;
  }
  return replayFromPoints(points);
}

test('uses the post-press landing when the cursor crosses the target after a press', () => {
  const beatmap = twoCircleBeatmap();
  const early = analyze(passAndStopReplay(980), beatmap);
  assert.equal(early.events[0].aim.trajectory.status, 'measured');
  assert.equal(early.events[0].aim.aimClass, 'overshoot');
  assert.equal(early.events[0].aim.stop.x, 120);
  assert.ok(early.events[0].aim.exit.x > early.events[0].aim.stop.x);
  assert.equal(early.events[0].aim.trajectory.enteredCircle, true);
  assert.equal(early.events[0].aim.distancePx, 20);
  assert.equal(early.summary.trajectorySamples, 1);
  assert.equal(early.summary.trajectoryCandidates, 2);
  assert.equal(early.summary.ambiguousTrajectories, 1);
  assert.equal(early.summary.overshoots, 1);
  assert.equal(early.summary.trajectoryCoverage, 0.5);

  const late = analyze(passAndStopReplay(1015), beatmap);
  assert.equal(late.events[0].clickAssociated, true);
  assert.equal(late.events[0].aim.aimClass, early.events[0].aim.aimClass);
  assert.equal(late.events[0].aim.signedLandingErrorRadii, early.events[0].aim.signedLandingErrorRadii);
});

test('a late tap match does not add a target beyond the recorded cursor path', () => {
  const replay = replayFromPoints([
    {time:1000,x:45,y:100}, {time:1020,x:65,y:100}, {time:1040,x:108,y:100,keys:1},
    {time:1055,x:108,y:100}, {time:1070,x:108,y:100},
    {time:1080,x:145,y:100}, {time:1090,x:180,y:100},
  ]);
  const beatmap = parseBeatmap(['osu file format v14', '[General]', 'Mode:0',
    '[Difficulty]', 'CircleSize:5', 'OverallDifficulty:5', '[HitObjects]',
    '100,100,1100,1,0,0:0:0:0:', '200,100,1250,1,0,0:0:0:0:'].join('\n'));
  const tapped = analyze(replay, beatmap);
  const untapped = analyze({...replay, clicks:[]}, beatmap);
  assert.equal(tapped.summary.matchedCircles, 1);
  assert.equal(untapped.summary.matchedCircles, 0);
  assert.deepEqual(tapped.events, untapped.events);
  assert.equal(tapped.summary.trajectoryCandidates, 0);
});

test('separates a horizontal pass beside the circle from how far the cursor traveled', () => {
  for (const [stopX, aimClass, signedError] of [[85, 'undershoot', -15], [100, 'centered', 0], [115, 'overshoot', 15]]) {
    const replay = replayFromPoints([
      {time:900,x:40,y:140}, {time:930,x:55,y:140}, {time:960,x:70,y:140},
      ...[980, 994, 1008, 1022].map(time => ({time,x:stopX,y:140})),
      {time:1040,x:135,y:140}, {time:1055,x:160,y:140}, {time:1070,x:185,y:140},
      {time:1090,x:195,y:125}, {time:1200,x:230,y:100},
    ]);
    const {events, summary} = analyze(replay, twoCircleBeatmap(100, 230));
    const {aim} = events[0];
    assert.equal(aim.trajectory.status, 'measured');
    assert.equal(aim.aimClass, aimClass);
    assert.equal(aim.trajectory.signedLandingErrorPx, signedError);
    assert.equal(aim.trajectory.enteredCircle, false);
    assert.equal(aim.trajectory.lateralMiss, true);
    assert.ok(aim.trajectory.closestApproachRadii > 1);
    assert.equal(summary.lateralMisses, 1);
  }
});

test('recognizes a grazing entry between frames without requiring a frame inside the circle', () => {
  const y = 131.7;
  const replay = replayFromPoints([
    {time:900,x:40,y}, {time:930,x:50,y}, {time:960,x:150,y},
    {time:980,x:150,y}, {time:995,x:150,y}, {time:1010,x:150,y},
    {time:1025,x:150,y}, {time:1040,x:174,y}, {time:1055,x:195,y},
    {time:1070,x:220,y:113}, {time:1200,x:250,y:100},
  ]);
  const beatmap = twoCircleBeatmap(100, 250);
  assert.ok(replay.frames.every(frame => Math.hypot(frame.x - 100, frame.y - 100) > beatmap.circleRadius));
  const {events, summary} = analyze(replay, beatmap);
  assert.equal(events[0].aim.aimClass, 'overshoot');
  assert.equal(events[0].aim.trajectory.enteredCircle, true);
  assert.equal(events[0].aim.trajectory.lateralMiss, false);
  assert.ok(events[0].aim.trajectory.closestApproachRadii > 0.98);
  assert.equal(summary.enteredTargets, 1);
});

test('does not assign a distant stop to a circle when no nearby approach exists', () => {
  const replay = replayFromPoints([
    {time:900,x:350,y:165}, {time:930,x:335,y:163}, {time:960,x:320,y:161},
    {time:990,x:305,y:160}, {time:1020,x:290,y:160}, {time:1050,x:275,y:160},
    ...[1080, 1094, 1108, 1122].map(time => ({time,x:260,y:160})),
    {time:1140,x:280,y:158}, {time:1155,x:310,y:145}, {time:1170,x:340,y:130},
    {time:1200,x:400,y:100},
  ]);
  const result = analyze(replay, twoCircleBeatmap(100, 400));
  assert.equal(result.events[0].aim.trajectory.status, 'ambiguous');
  assert.equal(result.summary.trajectorySamples, 0);
});

test('measures a missed circle when its cursor path has a clear stop and departure', () => {
  const replay = replayFromPoints([
    {time:900,x:40,y:100}, {time:930,x:60,y:100}, {time:960,x:80,y:100},
    {time:980,x:88,y:100}, {time:995,x:88,y:100}, {time:1010,x:88,y:100},
    {time:1025,x:88,y:100}, {time:1040,x:95,y:100}, {time:1055,x:130,y:100},
    {time:1070,x:180,y:100}, {time:1200,x:200,y:100},
  ]);
  const result = analyze(replay, twoCircleBeatmap());
  assert.equal(result.events[0].clickAssociated, false);
  assert.equal(result.events[0].aim.trajectory.status, 'measured');
  assert.equal(result.events[0].aim.aimClass, 'undershoot');
  assert.equal(result.summary.matchedCircles, 0);
  assert.equal(result.summary.trajectorySamples, 1);
});

test('classifies a short stop followed by travel toward the next circle as undershoot', () => {
  const replay = replayFromPoints([
    {time:900,x:40,y:100}, {time:930,x:60,y:100}, {time:960,x:80,y:100},
    {time:980,x:88,y:100,keys:1}, {time:995,x:88,y:100,keys:1},
    {time:1010,x:88,y:100,keys:1}, {time:1025,x:88,y:100,keys:1},
    {time:1040,x:95,y:100,keys:1}, {time:1055,x:130,y:100,keys:1},
    {time:1070,x:180,y:100,keys:1}, {time:1200,x:200,y:100,keys:0},
    {time:1201,x:200,y:100,keys:1},
  ]);
  const result = analyze(replay, twoCircleBeatmap());
  assert.equal(result.events[0].aim.trajectory.status, 'measured');
  assert.equal(result.events[0].aim.aimClass, 'undershoot');
  assert.equal(result.events[0].aim.stop.x, 88);
  assert.ok(result.events[0].aim.signedLandingErrorRadii < -0.2);
  assert.equal(result.summary.undershoots, 1);
});

test('classifies a stop inside the deadband as centered', () => {
  const replay = replayFromPoints([
    {time:900,x:40,y:100}, {time:930,x:60,y:100}, {time:960,x:85,y:100},
    {time:980,x:103,y:100,keys:1}, {time:995,x:103,y:100,keys:1},
    {time:1010,x:103,y:100,keys:1}, {time:1025,x:103,y:100,keys:1},
    {time:1040,x:110,y:100,keys:1}, {time:1055,x:145,y:100,keys:1},
    {time:1070,x:180,y:100,keys:1}, {time:1200,x:200,y:100,keys:0},
    {time:1201,x:200,y:100,keys:1},
  ]);
  const result = analyze(replay, twoCircleBeatmap());
  assert.equal(result.events[0].aim.trajectory.status, 'measured');
  assert.equal(result.events[0].aim.aimClass, 'centered');
  assert.equal(result.summary.aimDirectionCounts.centered, 1);
});

test('excludes a continuous no-turn path and a path with a large frame gap', () => {
  const straight = replayFromPoints([
    {time:900,x:40,y:100}, {time:930,x:60,y:100}, {time:960,x:80,y:100},
    {time:980,x:97,y:100,keys:1}, {time:990,x:110,y:100,keys:1},
    {time:1000,x:125,y:100,keys:1}, {time:1010,x:140,y:100,keys:1},
    {time:1020,x:155,y:100,keys:1}, {time:1030,x:170,y:100,keys:1},
    {time:1040,x:185,y:100,keys:1}, {time:1200,x:200,y:100,keys:0},
    {time:1201,x:200,y:100,keys:1},
  ]);
  const gap = replayFromPoints([
    {time:900,x:40,y:100}, {time:930,x:60,y:100}, {time:960,x:80,y:100},
    {time:980,x:97,y:100,keys:1}, {time:1035,x:110,y:100,keys:1},
    {time:1050,x:120,y:100,keys:1}, {time:1065,x:120,y:100,keys:1},
    {time:1080,x:120,y:100,keys:1}, {time:1095,x:130,y:100,keys:1},
    {time:1110,x:160,y:100,keys:1}, {time:1125,x:190,y:100,keys:1},
    {time:1200,x:200,y:100,keys:0}, {time:1201,x:200,y:100,keys:1},
  ]);
  for (const replay of [straight, gap]) {
    const result = analyze(replay, twoCircleBeatmap());
    assert.equal(result.events[0].aim.trajectory.status, 'ambiguous');
    assert.equal(result.events[0].aim.aimClass, 'uncertain');
    assert.equal(result.summary.trajectorySamples, 0);
    assert.equal(result.summary.overshoots, 0);
    assert.equal(result.summary.undershoots, 0);
    assert.equal(result.summary.ambiguousTrajectories, 2);
  }
});
