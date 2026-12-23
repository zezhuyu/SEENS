import test from 'node:test';
import assert from 'node:assert/strict';
import { readArticleResult, summarizeArticle, storyNarration } from '../src/break-story.js';

const hit = {url:'https://example.org/project',title:'Building a station',author:'submitter'};
const report = {
  url:hit.url, author:'Ada May', year:'2026',
  caption:'Ada built a weather station for her school.',
  story:'The garden needed water every day, but the team did not know how much. The first sensor was cheap and worked at home. After a week outdoors it began recording rain in direct sunlight. The team opened the enclosure and found water trapped under the lid. They made a second lid with a drain and moved the station into the courtyard. They checked the readings against a manual gauge for a month. The two instruments agreed on six rainy days, but no one had tested the new enclosure in snow.',
  take:'I like that the team kept a manual gauge to check its work.'
};
function events(data, action='open_page', snippet='Total lines: 185') {
  return [{type:'web_search',action:{type:action,url:hit.url},results:[{type:'text_result',url:hit.url,snippet}]},
    {type:'agent_message',text:JSON.stringify(data)}].map(item=>JSON.stringify({type:'item.completed',item})).join('\n');
}
test('a search snippet, failed open, substituted URL or headline recap cannot become a story',()=>{
  for (const output of [events(report,'search'), events(report,'open_page','Access denied'),
      events({...report,url:'https://unrelated.example'}), events({...report,story:report.caption}),
      events({...report,take:'Cut off…'}), events({})]) {
    assert.equal(readArticleResult(output,[hit]),null);
  }
});
test('uses the original byline and speaks the whole account before the personal take',async()=>{
  const article = await summarizeArticle([hit],[],async(prompt,search)=>{
    assert.ok(search);
    assert.ok(prompt.includes(hit.url));
    assert.ok(!prompt.includes(hit.author));
    return events(report);
  });
  assert.equal(article?.artist,report.author);
  assert.equal(storyNarration({...article,story:'Replaced'}),[report.caption,report.story,'My take.',report.take].join(' '));
  assert.equal(storyNarration({url:'https://unknown.example'}),undefined);
  assert.equal(await summarizeArticle([hit],[hit],async()=>assert.fail()),null);
});
