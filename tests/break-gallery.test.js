import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pickGalleryPiece, galleryNarration } from '../src/break-gallery.js';

test('automatic breaks alternate visual categories and exhaust the gallery before repeating',()=>{
  const history = [];
  for (let i=0; i<32; i++) {
    const piece = pickGalleryPiece(history,null);
    assert.notEqual(piece.cat,history.at(-1)?.cat);
    assert.ok(!history.slice(-15).some(item=>item.title === piece.title));
    assert.match(piece.imageUrl,/^\/gallery\/\d+\.jpg$/);
    assert.equal(readFileSync(new URL('../public'+piece.imageUrl,import.meta.url)).readUInt16BE(0),0xffd8);
    assert.ok(piece.url.endsWith(piece.imageUrl.slice(9,-4)));
    assert.ok(galleryNarration(piece.title)?.includes(piece.caption));
    history.push(piece);
  }
  assert.equal(new Set(history.map(p=>p.imageUrl)).size,16);
});

test('explicit selections keep the category and narration uses only known works',()=>{
  for (const cat of ['Painting','Photograph']) {
    const history = [];
    for (let i=0;i<8;i++) {
      const piece = pickGalleryPiece(history,cat);
      assert.equal(piece.cat,cat);
      history.push(piece);
    }
    assert.equal(new Set(history.map(p=>p.title)).size,8);
  }
  assert.equal(galleryNarration('Unknown'),null);
});
