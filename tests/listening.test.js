import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { listeningNow, updateListening, listeningProfile, endListening } from '../src/listening.js';
import { spotifyMix } from '../music/spotify-mix.js';

test('only a temporary coarse weather area and known listening mode are accepted',()=>{
  const input = {clientId:'mobile',lat:43.612345,lon:-79.587654,place:'office'};
  assert.equal(updateListening(input),true);
  assert.equal(listeningNow().area,'43.6,-79.6');
  assert.equal(updateListening({...input,place:'invented'}),false);
  assert.equal(updateListening({...input,lon:Infinity}),false);
  const weather = {city:'Example',tempC:5,code:122};
  const profile = listeningProfile(weather);
  assert.equal(profile.code,3);
  assert.equal(profile.energy,.35);
  assert.match(profile.description,/office/);
  assert.match(profile.description,/overcast/);
  assert.doesNotMatch(profile.description,/43\.6/);
  assert.equal(listeningProfile(weather,'high').energy,.85);
  updateListening({clientId:'other',place:'off'});
  assert.equal(listeningNow().place,'office');
  updateListening({clientId:'mobile',place:'off'});
  assert.equal(listeningNow(),null);
  updateListening(input);
  listeningNow().expires = 0;
  assert.equal(listeningNow(),null);
  endListening();
});

test('energy changes Spotify priorities and keeps requested repeat exclusions',()=>{
  const songs = Array.from({length:12},(_,i)=>({title:'Track '+i,artist:'Artist '+i,source:'spotify',energy:i%2 ? .95 : .1}));
  const choose = place=>spotifyMix({charts:[songs],library:[],discoveries:[],reference:[]},
    {profile:listeningProfile(null,'auto',place),seed:'stable',blocked:[songs[0]],recent:[]},4);
  const office = choose('office'), road = choose('road');
  const sum = list=>list.reduce((s,t)=>s+t.energy,0);
  assert.ok(sum(road)>sum(office));
  assert.ok([...office,...road].every(t=>t.title!=='Track 0'));
});

test('device labels saved places, sends no exact position and drops GPS on denial',async()=>{
  const saved = new Map(), posts = [], window = /** @type {any} */ ({dispatchEvent(){}});
  let coords = {latitude:43.612345,longitude:-79.587654,accuracy:15,speed:0};
  let denied = false, time = Date.now();
  runInNewContext(readFileSync(new URL('../public/listening.js',import.meta.url),'utf8'),{
    window,Event,AbortController,document:{hidden:false},
    localStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)},
    navigator:{geolocation:{getCurrentPosition:(ok,fail)=>denied ? fail({code:1}) : ok({coords,timestamp:time})}},
    fetch:async (_,init)=>{posts.push(JSON.parse(init.body));return {ok:true};},
  });
  const device = window.createListening('test',()=>{});
  await device.refresh();
  assert.equal(posts.length,0);
  await device.refresh('toggle');
  await device.refresh('save','home');
  await device.refresh();
  assert.equal(posts.at(-1).place,'home');
  assert.equal(posts.at(-1).lat,43.6);
  assert.ok(!JSON.stringify(posts).includes('612345'));
  coords = {...coords,latitude:43.7};
  time += 180000;
  await device.refresh();
  assert.equal(posts.at(-1).place,'road');
  await device.refresh('save','school');
  assert.equal(posts.at(-1).place,'school');
  await device.refresh('forget','school');
  assert.ok(!saved.get('radio.places').includes('school'));
  await device.refresh('mode','room');
  assert.equal(posts.at(-1).place,'room');
  denied = true;
  await device.refresh('mode','auto');
  assert.equal(device.state().enabled,false);
  assert.deepEqual(posts.at(-1),{place:'off',clientId:'test'});
});
