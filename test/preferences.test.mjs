import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRelease,parsedStream,filterAndSort,estimatedMbps,compatibilityRank,recommendStream} from '../src/format.mjs';
import {configurationCipher,validateConfiguration} from '../src/configuration.mjs';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
const prefs={...JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url))),languageMode:'balanced',bandwidthMbps:100};
const meta={title:'Example Movie',year:2023,originalLanguage:'English',runtime:'120 min'};
const req={type:'movie'};
const file=(tag,size=15e9,title='Example.Movie.2023')=>title+'.1080p.BluRay.'+tag+'.x264-GRP.mkv';
function stream(name,folder=name,size=15e9){return parsedStream({hash:'a'.repeat(40),title:folder,mediaMatched:true},{size},{id:1,name,size},req);}
function accept(name,folder=name,overrides={},m=meta){return filterAndSort([stream(name,folder)],{...prefs,...overrides},m,req).length===1;}
test('subtitle markers do not confer English audio',()=>{
 for(const tag of ['FRENCH.English.SUBS','FRENCH.ENGSUB','FRENCH.SUBS.English','English.SUBS.FRENCH','French.Subs.ENG','French.ENG.SRT']){
  assert.ok(!parseRelease(file(tag)).languages.includes('English'),tag);
  assert.equal(accept(file(tag)),false,tag);
 }
 assert.ok(accept(file('English.DTS.French.SUBS')));
});
test('file language takes precedence over misleading folder language',()=>{
 assert.equal(accept(file('French'),file('English')),false);
 assert.equal(accept(file('English'),file('French')),true);
 assert.equal(accept(file('English.French')),true);
 assert.equal(accept(file('2xEng')),true);
});
test('balanced, strict, and original language modes behave predictably',()=>{
 assert.ok(accept(file('')));
 assert.ok(accept(file('MULTI')));
 assert.equal(accept(file('DUBBED')),false);
 assert.equal(accept(file(''),file(''),{languageMode:'strict'}),false);
 assert.equal(accept(file('MULTI'),file('MULTI'),{languageMode:'strict'}),false);
 assert.equal(accept(file('French'),file('French'),{}, {...meta,originalLanguage:'French'}),false);
 assert.ok(accept(file('French'),file('French'),{languageMode:'original'},{...meta,originalLanguage:'French'}));
});
test('bandwidth uses actual video size and runtime, with safe fallback and optional hard cap',()=>{
 assert.equal(estimatedMbps(54e9,meta,req),60);
 assert.equal(estimatedMbps(900e6,{runtime:'45 min',episodeRuntimes:{'1:2':'10 min'}},{type:'series',season:1,episode:2}),12);
 assert.equal(estimatedMbps(20.25e9,{}, {type:'series'}),60);
 const huge=stream(file('English'),file('English'),80e9),small=stream(file('English'),file('English'),15e9);
 const ordered=filterAndSort([huge,small],prefs,meta,req);
 assert.equal(ordered[0].size,15e9);assert.equal(ordered[1].overBudget,true);
 assert.equal(filterAndSort([huge,small],{...prefs,hardBandwidthCap:true},meta,req).length,1);
 assert.equal(filterAndSort([huge,small],{...prefs,bandwidthMbps:0,hardBandwidthCap:true},meta,req).length,2);
});
test('English evidence precedes unlabelled and unverified multilingual releases',()=>{
 const ordered=filterAndSort(['MULTI','','English'].map(tag=>stream(file(tag))),prefs,meta,req);
 assert.deepEqual(ordered.map(x=>x.audioRank),[0,2,3]);
});
test('wrong explicitly titled movie is rejected despite an indexed media association',()=>{
 const wrong=stream(file('English',15e9,'Example.Movie.One.2022'),file('English'));
 assert.equal(filterAndSort([wrong],prefs,meta,req).length,0);
});
test('preferences are validated and encrypted, preserving account signing identity',()=>{
 const key='fixture-only-key-123456789',cipher=configurationCipher(randomBytes(32).toString('base64url'));
 const a=cipher.open(cipher.seal({apiKey:key})),b=cipher.open(cipher.seal({apiKey:key,languageMode:'strict',bandwidthMbps:250,hardBandwidthCap:true}));
 assert.equal(a.bandwidthMbps,100);assert.equal(b.bandwidthMbps,250);assert.equal(b.languageMode,'strict');assert.equal(b.hardBandwidthCap,true);
 assert.equal(cipher.accountId(a),cipher.accountId(b));
 for(const v of [{bandwidthMbps:-1},{bandwidthMbps:'100'},{bandwidthMbps:10001},{languageMode:'bogus'},{hardBandwidthCap:'true'}])assert.throws(()=>validateConfiguration({apiKey:key,...v}),{code:'INVALID_PREFERENCES'});
});

test('resolution stays descending across audio tiers, bandwidth and IMAX preferences',()=>{
 const make=(resolution,tag,size=15e9)=>{const name=file(tag).replace('1080p',resolution);return stream(name,name,size);};
 const rows=[make('720p','English.IMAX'),make('1080p','English'),make('2160p','',80e9),make('1080p',''),make('2160p','English',15e9),make('480p','English')];
 const ordered=filterAndSort(rows,prefs,meta,req);
 assert.deepEqual(ordered.map(s=>s.parsedFile.resolution),['2160p','2160p','1080p','1080p','720p','480p']);
 assert.deepEqual(ordered.map(s=>s.audioRank),[0,2,0,2,0,0]);
 assert.equal(filterAndSort(rows,{...prefs,hardBandwidthCap:true},meta,req).some(s=>s.overBudget),false);
});

test('device profile ranks suitable encodings without hiding alternatives',()=>{
 const make=(filename,encode,resolution,visualTags=[],audioTags=[])=>({filename,estimatedMbps:8,audioRank:0,parsedFile:{encode,resolution,visualTags,audioTags,languages:['English'],quality:'WEB-DL'}});
 const dv=make('film.mkv','HEVC','2160p',['DV']),hdr=make('film.mkv','HEVC','2160p',['HDR10']),sdr=make('film.mkv','HEVC','2160p'),avc=make('film.mp4','AVC','1080p'),mkv=make('film.mkv','AVC','1080p');
 const rows=[dv,hdr,sdr,avc,mkv];
 assert.equal(compatibilityRank(dv,'hdr10'),2);assert.equal(compatibilityRank(hdr,'hdr10'),0);
 assert.equal(recommendStream([dv,hdr],{...prefs,deviceProfile:'hdr10'}),hdr);
 assert.equal(recommendStream(rows,{...prefs,deviceProfile:'sdr'}),sdr);
 assert.equal(recommendStream([dv,mkv,avc],{...prefs,deviceProfile:'web'}),avc);
 assert.equal(recommendStream([dv,avc],{...prefs,deviceProfile:'legacy'}),avc);
 assert.equal(rows.length,5);
 const key='fixture-only-key-123456789',cipher=configurationCipher(randomBytes(32).toString('base64url'));
 assert.equal(cipher.open(cipher.seal({apiKey:key,deviceProfile:'hdr10'})).deviceProfile,'hdr10');
 assert.equal(cipher.open(cipher.seal({apiKey:key})).deviceProfile,undefined);
 assert.throws(()=>validateConfiguration({apiKey:key,deviceProfile:'invented'}),{code:'INVALID_PREFERENCES'});
});

test('hour and minute runtimes use the actual duration for bandwidth warnings and caps',()=>{
 for(const runtime of ['1h 30m','1 hour 30 minutes','1h30min','90 mins']){
   assert.equal(estimatedMbps(54e9,{runtime},req),80);
   const large=stream(file('English'),file('English'),54e9);
   assert.equal(filterAndSort([large],{...prefs,hardBandwidthCap:true},{...meta,runtime},req).length,0);
 }
 assert.equal(estimatedMbps(54e9,{runtime:'1h 90m'},req),60);
});
