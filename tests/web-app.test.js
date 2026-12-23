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
