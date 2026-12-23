import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = name => readFileSync(new URL('../public/' + name, import.meta.url));

const manifest = JSON.parse(read('manifest.json').toString());

test('standalone app links to a native-size iPhone icon and valid manifest artwork', () => {
  for (const file of ['widget.html', 'index.html']) {
    const html = read(file).toString();
    assert.match(html, /rel="apple-touch-icon" sizes="180x180" href="\.\/apple-touch-icon.png"/);
    assert.ok(html.includes('href="./manifest.json"'));
    assert.ok(html.includes('src="./base-path.js"'));
  }
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.name, 'Seens Radio');
  for (const { src, sizes } of [...manifest.icons, { src: 'apple-touch-icon.png', sizes: '180x180' }]) {
    const png = read(src);
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), sizes);
  }
});

test('widget permits edge-to-edge launch and rotation', () => {
  const html = read('widget.html').toString();
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /name="apple-mobile-web-app-status-bar-style" content="black-translucent"/);
  assert.deepEqual(manifest.display_override, ['fullscreen', 'standalone']);
  assert.equal(manifest.orientation, undefined);
});

for (const scope of ['https://radio.test/', 'https://radio.test/seens/']) {
  test('web app launch, worker cache and media isolation at ' + scope, async () => {
    for (const key of ['id', 'start_url', 'scope']) assert.equal(new URL(manifest[key], scope).href, scope);
    const events = {};
    const removed = [];
    let assets = [];
    const self = {
      registration: { scope }, clients: { claim() {} }, skipWaiting() {},
      addEventListener(type, handler) { events[type] = handler; },
    };
    const caches = {
      open: async () => ({ addAll(urls) { assets = urls; } }),
      keys: async () => ['other-app', 'seens-radio-v3'],
      delete: name => removed.push(name),
    };
    runInNewContext(read('sw.js').toString(), { self, caches, URL });
    let done;
    for (const name of ['install', 'activate']) {
      events[name]({ waitUntil(promise) { done = promise; } });
      await done;
    }
    assert.deepEqual(removed, ['seens-radio-v3']);
    assert.ok(assets.includes(scope + 'apple-touch-icon.png'));
    assert.ok(assets.includes(scope + 'widget.html'));
    for (const url of assets) {
      assert.ok(url.startsWith(scope));
      assert.ok(read(url.slice(scope.length) || 'index.html').length);
    }
    for (const path of ['api/stream/12345678901', 'stream', 'tts/intro.mp3']) {
      events.fetch({ request: { method: 'GET', url: scope + path }, respondWith: () => assert.fail(path) });
    }
  });
}

test('Play retries a missing recording, replays an ended one and never dequeues', async () => {
  const window = /** @type {any} */ ({});
  runInNewContext(read('base-path.js').toString(),{window,location:{pathname:'/'}});
  const calls = [];
  const audio = {src:'',error:null,ended:true,currentTime:200,play:async()=>{calls.push('play')}};
  const resume = track => window.resumeSelection(audio,track,()=>calls.push('retry'),()=>calls.push('advance'));
  await resume({title:'Unresolved'});
  audio.src = '/api/stream/aaaaaaaaaaa';
  await resume({title:'Finished',streamUrl:audio.src});
  assert.equal(audio.currentTime,0);
  await resume({title:'New song without audio'});
  assert.deepEqual(calls,['retry','play','retry']);
});

test('intentional replay registers a new occurrence only after playback succeeds', async () => {
  const window = {};
  const requests = [];
  const fetch = async (url, options) => {
    requests.push([url, JSON.parse(options.body)]);
    return {ok:true,json:async()=>({playId:9})};
  };
  runInNewContext(read('base-path.js').toString(),{window,fetch,location:{pathname:'/'}});
  const track = {title:'Finished',streamUrl:'/api/stream/aaaaaaaaaaa',playId:8};
  const audio = {src:track.streamUrl,error:null,ended:true,currentTime:200,play:async()=>{}};
  await window.resumeSelection(audio,track,()=>{},()=>{});
  assert.deepEqual(requests,[['/api/next',{replayPlayId:8}]]);
  assert.equal(track.playId,9);
  audio.ended = false;
  await window.resumeSelection(audio,track,()=>{},()=>{});
  audio.ended = true;
  audio.play = async () => {throw Error('load failed');};
  await window.resumeSelection(audio,track,()=>{},()=>{});
  assert.equal(requests.length,1);
  assert.equal(track.playId,9);
});

test('Tune In primes both players synchronously and silent playback cannot advance the queue', () => {
  const html = read('widget.html').toString();
  const setup = html.slice(html.indexOf('const silentSrc ='), html.indexOf('const homeScreen ='));
  const calls = [];
  const deck = () => ({ src: '', play() { calls.push(this); return Promise.resolve(); } });
  const music = deck(), voice = deck();
  runInNewContext(setup + '\nprimePlayback(music, voice)', { music, voice });
  assert.deepEqual(calls, [music, voice]);
  const wav = Buffer.from(music.src.split(',')[1], 'base64');
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.ok(wav.length > 44 && wav.subarray(44).every(byte => byte === 0));
  assert.match(html, /primePlayback\(audioRef.current, ttsRef.current\);\s*startRadio\(\)/);
  assert.match(html, /const onEnded\s*= \(\) => \{\s*if \(audio.src === silentSrc\) return;/);
});

test('word highlighting fills unmatched text and earlier words and resets on seek', () => {
  const html = read('widget.html').toString();
  const start = html.indexOf('const currentWord = line.words.findLastIndex');
  const end = html.indexOf('\n      }', start);
  const paint = html.slice(start, end);
  const line = {words:[{start:1,end:2},{start:3,end:4},{start:5,end:6}]};
  const marks = Array.from({length:4}, () => new Map());
  const fill = {children:marks.map(values => ({style:{
    setProperty:(key,value)=>values.set(key,value),
    getPropertyValue:key=>values.get(key),
  }}))};
  const render = time => runInNewContext(paint, {line,fill,time});
  render(3.5);
  assert.equal(marks[0].get('--sung'),'100.00%');
  assert.equal(marks[1].get('--sung'),'50.00%');
  assert.equal(marks[1].get('--gap'),'100%');
  assert.equal(marks[2].get('--gap'),'0%');
  render(7);
  assert.equal(marks[3].get('--sung'),'100%');
  render(1.5);
  assert.equal(marks[1].get('--sung'),'0.00%');
  assert.equal(marks[1].get('--gap'),'0%');
});

test('automatic lyric drafts default on, wait for a failed lookup and attempt only once per track', () => {
  const html = read('widget.html').toString();
  assert.match(html, /useState\(\(\)=>localStorage.getItem\('autoTranscribeLyrics'\)!=='0'\)/);
  assert.match(html, /localStorage.setItem\('autoTranscribeLyrics',e.target.checked\?'1':'0'\)/);
  const effect = html.match(/if \(autoTranscribe && id && !draftStatus && \(\['missing','error'\].includes\(data.status\) \|\| \(data.status==='plain' && data.alignFailed\)\)\) transcribe\(\);/)[0];
  let calls = 0;
  const invoke = (status, draftStatus = '', autoTranscribe = true, id = 'abcdefghijk', alignFailed = false) =>
    runInNewContext(effect,{data:{status,alignFailed},draftStatus,autoTranscribe,id,transcribe:()=>calls++});
  for (const status of ['searching','aligning','plain','synced']) invoke(status);
  invoke('missing','',false);
  invoke('missing','',true,'');
  invoke('missing','working');
  invoke('missing','failed');
  assert.equal(calls,0);
  invoke('missing');
  invoke('error');
  assert.equal(calls,2);
  invoke('plain','',true,'abcdefghijk',true);
  assert.equal(calls,3);
  invoke('plain','working',true,'abcdefghijk',true);
  assert.equal(calls,3);
});

test('clock lyric layout targets direct children and preserves inline timed words', () => {
  const css = read('styles/mobile-radio.css').toString();
  assert.match(css, /\.clock-playing > span\s*\{[^}]*white-space:nowrap/);
  assert.match(css, /\.clock-playing > span:first-child\s*\{[^}]*-webkit-line-clamp:2/);
  assert.doesNotMatch(css, /\.clock-playing span\s*\{/);
});
