'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const lzma = require('lzma-purejs');

function osuString(value) {
  if (!value) return Buffer.from([0]);
  const data = Buffer.from(value, 'utf8');
  let length = data.length;
  const encoded = [];
  do {
    let byte = length & 0x7f;
    length >>>= 7;
    if (length) byte |= 0x80;
    encoded.push(byte);
  } while (length);
  return Buffer.concat([Buffer.from([0x0b, ...encoded]), data]);
}

function makeReplay(beatmapHash, playerName = 'fixture', replayHash = 'fixture-replay-hash') {
  const frameText = '0|100|100|0,1000|100|100|1,10|100|100|0,90|200|100|4,10|200|100|0,90|300|100|2,-12345|0|0|7';
  const compressed = Buffer.from(lzma.compressFile(Buffer.from(frameText, 'utf8')));
  const counts = Buffer.alloc(23);
  counts.writeUInt16LE(2, 0);
  counts.writeInt32LE(12345, 12);
  counts.writeUInt16LE(3, 16);
  counts.writeUInt8(1, 18);
  const ticks = Buffer.alloc(8);
  ticks.writeBigInt64LE(621355968000000000n, 0);
  const length = Buffer.alloc(4);
  length.writeInt32LE(compressed.length, 0);
  const replayId = Buffer.alloc(8);
  replayId.writeBigInt64LE(7n, 0);
  return Buffer.concat([
    Buffer.from([0]), Buffer.from([0x65, 0x34, 0x34, 0x01]), // 20200101 little-endian
    osuString(beatmapHash), osuString(playerName), osuString(replayHash),
    counts, osuString(''), ticks, length, compressed, replayId,
  ]);
}

function waitForServer(child, output) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start. Output: ${output()}`)), 10000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited (${code}). Output: ${output()}`)); });
    const poll = () => {
      const match = output().match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
      else setTimeout(poll, 50);
    };
    poll();
  });
}

async function main() {
  const root = path.join(__dirname, `.fixture-smoke-${Date.now()}`);
  const appData = path.join(root, 'appdata');
  const localData = path.join(root, 'local');
  const stableRoot = path.join(localData, 'osu!');
  const lazerRoot = path.join(appData, 'osu');
  const lazerStore = path.join(root, 'moved-lazer-store');
  const mapPath = path.join(stableRoot, 'Songs', 'fixture', 'fixture.osu');
  const replayPath = path.join(stableRoot, 'Replays', 'fixture.osr');
  const noAreaReplayPath = path.join(stableRoot, 'Replays', 'fixture-no-area.osr');
  const mapText = [
    'osu file format v14', '[General]', 'Mode:0',
    '[Metadata]', 'Title:Fixture Map', 'Artist:Fixture Artist', 'Version:Test',
    '[Difficulty]', 'CircleSize:5', 'OverallDifficulty:5',
    '[HitObjects]',
    '100,100,1000,1,0,0:0:0:0:',
    '200,100,1100,2,0,B|260:100,1,60',
    '300,100,1200,1,0,0:0:0:0:',
  ].join('\n');
  const mapBytes = Buffer.from(mapText, 'utf8');
  const mapHash = crypto.createHash('md5').update(mapBytes).digest('hex');
  await fs.mkdir(path.dirname(mapPath), { recursive: true });
  await fs.mkdir(path.dirname(replayPath), { recursive: true });
  await fs.mkdir(path.join(lazerRoot, 'Data', 'r'), { recursive: true });
  await fs.writeFile(path.join(lazerRoot, 'storage.ini'), `FullPath = ${lazerStore}\n`);
  await fs.writeFile(mapPath, mapBytes);
  await fs.writeFile(replayPath, makeReplay(mapHash));
  await fs.writeFile(noAreaReplayPath, makeReplay(mapHash, 'fixture-two', 'fixture-replay-two'));
  const lazerMapText = mapText.replace('Title:Fixture Map', 'Title:Lazer Store Fixture');
  const lazerMapBytes = Buffer.from(lazerMapText, 'utf8');
  const lazerMapHash = crypto.createHash('md5').update(lazerMapBytes).digest('hex');
  const blobHash = crypto.createHash('sha256').update(lazerMapBytes).digest('hex');
  const blobFolder = path.join(lazerStore, 'files', blobHash[0], blobHash.slice(0, 2));
  await fs.mkdir(blobFolder, { recursive: true });
  await fs.writeFile(path.join(blobFolder, blobHash), lazerMapBytes);
  const lazerReplayPath = path.join(lazerStore, 'Data', 'r', 'lazer-fixture.osr');
  await fs.mkdir(path.dirname(lazerReplayPath), { recursive: true });
  await fs.writeFile(lazerReplayPath, makeReplay(lazerMapHash, 'lazer-fixture'));

  let logs = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, APPDATA: appData, LOCALAPPDATA: localData, OSU_AIM_COACH_PORT: '0', OSU_AIM_COACH_NO_BROWSER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { logs += chunk.toString(); });
  child.stderr.on('data', chunk => { logs += chunk.toString(); });
  const baseUrl = await waitForServer(child, () => logs);

  try {
    const json = async (endpoint, options) => {
      const response = await fetch(`${baseUrl}${endpoint}`, options);
      const body = await response.json();
      assert.equal(response.ok, true, `${endpoint} returned ${response.status}: ${body.error || JSON.stringify(body)}`);
      return body;
    };
    const status = await json('/api/status');
    assert.equal(status.clients.stable.present, true);
    assert.equal(status.clients.lazer.present, true);
    assert.equal(path.resolve(status.clients.lazer.root), path.resolve(lazerStore));
    const stableList = await json('/api/replays?client=stable');
    assert.equal(stableList.length, 2);
    assert.deepEqual(stableList.map(row => row.playerName).sort(), ['fixture', 'fixture-two']);
    const lazerList = await json('/api/replays?client=lazer');
    assert.equal((Array.isArray(lazerList) ? lazerList : lazerList.replays).length, 1);
    const combined = await json('/api/replays?client=both');
    assert.equal(combined.replays.filter(row => row.client === 'stable').length, 2);
    assert.equal(combined.replays.filter(row => row.client === 'lazer').length, 1);
    const future = await json(`/api/replays?client=both&since=${Date.now() + 60_000}`);
    assert.deepEqual(future.replays, []);

    const area = await json('/api/areas', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Fixture area', width: 100, height: 60 }),
    });
    const analyzed = await json('/api/analyze', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replayPath, area }),
    });
    assert.equal(analyzed.summary.matchedCircles, 2);
    assert.equal(analyzed.summary.matchedNonCircleObjects, 1);
    assert.equal(analyzed.beatmap.title, 'Fixture Map');
    assert.equal(analyzed.history.recorded, true);
    const lazerAnalyzed = await json('/api/analyze', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replayPath: lazerReplayPath, area }),
    });
    assert.equal(lazerAnalyzed.beatmap.title, 'Lazer Store Fixture');

    const duplicate = await json('/api/analyze', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replayPath, area }),
    });
    assert.equal(duplicate.history.duplicate, true);
    const noArea = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replayPath: noAreaReplayPath, area: null }),
    });
    assert.equal(noArea.status, 400);
    assert.equal((await noArea.json()).code, 'AREA_REQUIRED');
    const annotated = await json('/api/analyze', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replayPath: noAreaReplayPath, area }),
    });
    assert.equal(annotated.history.recorded, true);
    const comparison = await json('/api/compare', {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({ids:[annotated.history.id, annotated.history.id]}),
    });
    assert.equal(comparison.plays, 1);
    assert.equal(comparison.withArea, 1);
    assert.equal(comparison.recommendation.status, 'insufficient-evidence');
    const history = await json('/api/history');
    assert.equal(history.records.length, 3);
    assert.equal(history.records.some(record => record.area?.width === 100), true);
    assert.equal(history.recommendation.status, 'insufficient-evidence');

    const imported = await json('/api/import/analyze?name=fixture.osr&client=stable&width=80&height=48', {
      method:'POST', headers:{'content-type':'application/octet-stream'}, body:await fs.readFile(replayPath),
    });
    assert.equal(imported.history.recorded, true);
    assert.notEqual(imported.history.id, analyzed.history.id);
    const preview = await json('/api/import/analyze?name=fixture.osr&client=stable&width=100&height=60&viewOnly=true', {
      method:'POST', headers:{'content-type':'application/octet-stream'}, body:await fs.readFile(replayPath),
    });
    assert.equal(preview.history.id, imported.history.id);
    assert.equal(preview.history.area.width, 80);
    const profile = (await json('/api/import/recommendations')).players.find(player => player.playerName === 'fixture');
    assert.deepEqual(profile.historyIds, [imported.history.id]);
    const localHistory = (await json('/api/history')).records;
    assert.equal(localHistory.some(record => record.id === imported.history.id), false);
    assert.equal(localHistory.find(record => record.id === analyzed.history.id).area.width, 100);
    await json('/api/import/profile/delete', {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({playerName:'fixture'}),
    });
    assert.deepEqual((await json('/api/import/recommendations')).players, []);
    await json('/api/areas/delete', {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:area.id}),
    });
    assert.deepEqual(await json('/api/areas'), []);
    assert.equal((await json('/api/history')).records.find(record => record.id === analyzed.history.id).area.width, 100);
    console.log('Integration smoke passed for both clients, replay dates and players, beatmap lookup, area validation, import isolation, replay preview, and preset deletion.');
  } finally {
    child.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
