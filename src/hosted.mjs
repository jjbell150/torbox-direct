import {existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {TorBox,requestViewerIp} from './torbox.mjs';
import {ReleaseIndex} from './index.mjs';
import {diagnoseOwned} from './diagnostics.mjs';
import {BoundedCache} from './cache.mjs';
import {DirectEngine,publicSources} from './engine.mjs';
import {configurationCipher,ConfigurationError} from './configuration.mjs';
import {configureHTML,configureScript,renderConfiguration} from './configure.mjs';

// Multi-account hosting, ElfHosted style: the page starts blank, each visitor brings
// their own TorBox key, and the key only ever lives inside that visitor's encrypted
// install link. The server keeps an encryption secret and nothing account-specific.

const ROOT=fileURLToPath(new URL('../',import.meta.url));
const SOURCE_ARCHIVE_URL=process.env.VERCEL_GIT_COMMIT_SHA ? `https://github.com/jjbell150/torbox-direct/archive/${process.env.VERCEL_GIT_COMMIT_SHA}.zip` : 'https://github.com/jjbell150/torbox-direct/archive/refs/heads/main.zip';
const MAX_ENGINES=16,MAX_ACTIVE_SEARCHES=24;
const PUBLIC_INDEX_MAINTENANCE_MS=60000;
const MAX_BODY=8192;
const CONFIGURE_LIMIT=10,CONFIGURE_WINDOW_MS=10*60000;
const TOKEN=/^v1\.[A-Za-z0-9_-]{50,1600}$/;
const SECURITY_HEADERS={'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-store'};
const PAGE_CSP="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export function manifest(config,baseUrl) {
  return {
    id:'app.vercel.torbox-direct',version:'0.6.0',name:'TorBox Direct',
    description:'Direct TorBox cache checks and playback, with your 4K, Dolby Vision and IMAX stream style. Discovery uses an ID-to-hash release index.',
    logo:baseUrl+'/logo.png',
    resources:[{name:'stream',types:['movie','series','anime'],idPrefixes:['tt','tmdb:','mal:','kitsu:','anilist:','anidb:']}],
    types:['movie','series','anime'],catalogs:[],
    behaviorHints:{configurable:true,configurationRequired:!config},
  };
}

function loadPreferences() {
  return JSON.parse(readFileSync(join(ROOT,'deployment/preferences.json'),'utf8'));
}

function sharedIndex() {
  // Public release metadata only, shared between accounts. Never account data.
  try {return new ReleaseIndex(join(tmpdir(),'torbox-direct','public-releases-v2.sqlite'));}
  catch {return new ReleaseIndex();}
}

async function readJson(req) {
  const tooLarge=()=>new ConfigurationError('REQUEST_TOO_LARGE','Request too large.',413);
  if(!/^application\/json\b/i.test(String(req.headers['content-type']||'')))throw new ConfigurationError('UNSUPPORTED_MEDIA_TYPE','Send the form as JSON.',415);
  if(Number(req.headers['content-length'])>MAX_BODY)throw tooLarge();
  // Vercel's Node runtime pre-parses JSON bodies; a plain Node server leaves the stream.
  if(req.body!==undefined&&req.body!==null) {
    const raw=typeof req.body==='object'&&!Buffer.isBuffer(req.body)?JSON.stringify(req.body):String(req.body);
    if(Buffer.byteLength(raw)>MAX_BODY)throw tooLarge();
    return typeof req.body==='object'&&!Buffer.isBuffer(req.body)?req.body:JSON.parse(raw);
  }
  const chunks=[];let size=0;
  for await(const chunk of req) {
    size+=chunk.length;
    if(size>MAX_BODY)throw new ConfigurationError('REQUEST_TOO_LARGE','Request too large.',413);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');
}

export function createHostedHandler({secret=process.env.TORBOX_DIRECT_SECRET,publicBaseUrl=process.env.PUBLIC_BASE_URL,fetchImpl=fetch,userData}={}) {
  let cipher,index,preferences,sources;
  const engines=new Map();
  const ready=()=>{
    cipher??=configurationCipher(secret);
    index??=sharedIndex();
    sources??=publicSources(index,{fetchImpl});
    preferences??=userData||loadPreferences();
  };
  // Best-effort per-instance throttle for link generation (each attempt calls TorBox).
  const attempts=new Map();
  const searchLimits=new Map();
  const diagnosticLimits=new BoundedCache({maxEntries:2048,maxWeight:2048});
  let activeDiagnostics=0,activeSearches=0,lastMaintenance=0;
  const acquireSearch=config=>{
    // The same TorBox account shares its budget across all configuration profiles.
    const id=cipher.accountId({...config,tmdbKey:undefined}),now=Date.now();
    let state=searchLimits.get(id);
    if(!state){
      if(searchLimits.size>=2048){for(const [key,entry] of searchLimits)if(!entry.active&&now-entry.started>=60000)searchLimits.delete(key);}
      if(searchLimits.size>=2048)throw new ConfigurationError('ADDON_BUSY','Try again shortly.',503);
      state={started:now,count:0,active:0};searchLimits.set(id,state);
    }
    if(now-state.started>=60000){state.started=now;state.count=0;}
    if(state.count>=120||state.active>=12)throw new ConfigurationError('SEARCH_RATE_LIMITED','Too many simultaneous or recent searches. Try again shortly.',429);
    if(activeSearches>=MAX_ACTIVE_SEARCHES)throw new ConfigurationError('ADDON_BUSY','Try again shortly.',503);
    // Maintenance never deletes candidates while an admitted search is using the index.
    if(!activeSearches&&now-lastMaintenance>=PUBLIC_INDEX_MAINTENANCE_MS){
      lastMaintenance=now;
      try{index.prunePublic();}
      catch{console.log(JSON.stringify({event:'index-maintenance-error'}));}
    }
    state.count++;state.active++;activeSearches++;
    return ()=>{state.active--;activeSearches--;};
  };
  const throttled=req=>{
    const ip=process.env.VERCEL==='1'?(requestViewerIp(req)||'unknown'):String(req.socket?.remoteAddress||'unknown');
    const now=Date.now(),window=attempts.get(ip)?.filter(t=>now-t<CONFIGURE_WINDOW_MS)||[];
    const limited=window.length>=CONFIGURE_LIMIT;
    if(!limited)window.push(now);attempts.set(ip,window);
    if(attempts.size>10000)attempts.delete(attempts.keys().next().value);
    return limited;
  };
  const engineFor=config=>{
    const id=cipher.accountId(config),engineId=id+':'+config.languageMode+':'+config.bandwidthMbps+':'+config.hardBandwidthCap+':'+(config.deviceProfile||'auto')+':'+(config.cardStyle||'simple');
    let engine=engines.get(engineId);
    if(engine){engines.delete(engineId);engines.set(engineId,engine);return engine;}
    const accountId=cipher.accountId({...config,tmdbKey:undefined});
    const sharedTorbox=[...engines.values()].find(entry=>entry.torboxAccountId===accountId)?.torbox;
    if(engines.size>=MAX_ENGINES){
      const idle=[...engines].find(([,entry])=>!entry.activeRequests);
      if(!idle)throw new ConfigurationError('ADDON_BUSY','Try again in a moment.',503);
      engines.delete(idle[0]);idle[1].libraryIndex.close();
    }
    engine=new DirectEngine({
      index,libraryIndex:new ReleaseIndex(),
      torbox:sharedTorbox||new TorBox({apiKey:config.apiKey,fetchImpl}),responseCacheWeight:8*1024*1024,
      userData:{...preferences,cardStyle:config.cardStyle||'simple',languageMode:config.languageMode,bandwidthMbps:config.bandwidthMbps,hardBandwidthCap:config.hardBandwidthCap,deviceProfile:config.deviceProfile||'auto'},signingKey:cipher.signingKey(id),tmdbKey:config.tmdbKey,fetchImpl,sources,
    });
    engine.torboxAccountId=accountId;
    engines.set(engineId,engine);
    return engine;
  };
  const baseUrl=req=>{
    if(publicBaseUrl)return publicBaseUrl.replace(/\/+$/,'');
    const host=String(req.headers.host||'').trim();
    const loopback=/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
    const proto=(process.env.VERCEL==='1'&&!loopback)||req.socket?.encrypted?'https':'http';
    if(!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)||!/^https?$/.test(proto))throw new ConfigurationError('BAD_HOST','Unknown host.',400);
    return `${proto}://${host}`;
  };

  return async function handler(req,res) {
    const send=(status,body,headers={})=>{
      if(res.headersSent){res.end();return;}
      const isText=typeof body==='string';
      res.writeHead(status,{...SECURITY_HEADERS,'Content-Type':isText?'text/plain; charset=utf-8':'application/json; charset=utf-8',...headers});
      res.end(req.method==='HEAD'?undefined:(isText?body:JSON.stringify(body)));
    };
    try {
      let url=new URL(req.url,'http://placeholder.invalid');
      // vercel.json rewrites every path to /api/addon?__route=<path>.
      const route=url.searchParams.get('__route');
      if(route!==null)url=new URL('/'+route.replace(/^\/+/,''),'http://placeholder.invalid');
      const path=url.pathname;
      const addonHeaders={'Access-Control-Allow-Origin':'*'};
      const editMatch=path.match(/^\/([^/]+)\/configure$/);
      const editToken=editMatch&&TOKEN.test(editMatch[1])?editMatch[1]:null;
      const diagnosticMatch=path.match(/^\/([^/]+)\/diagnostics$/);
      const diagnosticToken=diagnosticMatch&&TOKEN.test(diagnosticMatch[1])?diagnosticMatch[1]:null;
      const pageHeaders={'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':PAGE_CSP,'X-Frame-Options':'DENY'};
      if(req.method==='OPTIONS'){res.writeHead(204,{...SECURITY_HEADERS,...addonHeaders,'Access-Control-Allow-Methods':'GET, HEAD, OPTIONS'});res.end();return;}
      if(req.method==='POST'&&path!=='/api/configure'&&path!=='/configure'&&!editToken&&!diagnosticToken)return send(405,{error:{code:'METHOD_NOT_ALLOWED'}});
      if(!['GET','HEAD','POST'].includes(req.method))return send(405,{error:{code:'METHOD_NOT_ALLOWED'}});

      if(path==='/'&&req.method!=='POST'){res.writeHead(302,{...SECURITY_HEADERS,Location:'/configure'});res.end();return;}
      if(path==='/configure'&&req.method!=='POST')return send(200,configureHTML,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':PAGE_CSP,'X-Frame-Options':'DENY'});
      if(path==='/configure.js')return send(200,configureScript,{'Content-Type':'text/javascript; charset=utf-8'});
      if(path==='/health')return send(200,{ok:true});
      if(path==='/manifest.json')return send(200,manifest(null,baseUrl(req)),addonHeaders);
      if(['/logo.png','/logo.svg','/favicon.ico','/apple-touch-icon.png'].includes(path)){
        const type=path.endsWith('.ico')?'image/x-icon':path.endsWith('.png')?'image/png':'image/svg+xml';
        res.writeHead(200,{...SECURITY_HEADERS,...addonHeaders,'Content-Type':type,'Cache-Control':'public, max-age=86400'});
        res.end(req.method==='HEAD'?undefined:readFileSync(join(ROOT,'deployment',path.slice(1))));return;
      }
      if(path==='/source.zip') {
        const file=join(ROOT,'deployment/source.zip');
        // Container hosts build from the repo without git metadata, so offer the public source instead.
        if(!existsSync(file)){res.writeHead(302,{...SECURITY_HEADERS,Location:SOURCE_ARCHIVE_URL});res.end();return;}
        res.writeHead(200,{...SECURITY_HEADERS,'Content-Type':'application/zip','Content-Disposition':'attachment; filename="torbox-direct-source.zip"'});
        res.end(req.method==='HEAD'?undefined:readFileSync(file));return;
      }

      if((path==='/api/configure'||path==='/configure'||editToken)&&req.method==='POST') {
        if(req.headers.origin&&req.headers.origin!==baseUrl(req))return send(403,{error:{code:'INVALID_ORIGIN',message:'Open the configure page to create your link.'}});
        ready();
        if(throttled(req))throw new ConfigurationError('TOO_MANY_ATTEMPTS','Too many attempts. Wait a few minutes and try again.',429);
        let input;
        try{input=await readJson(req);}catch(error){if(error instanceof ConfigurationError)throw error;throw new ConfigurationError('INVALID_REQUEST','Could not read the form. Try again.');}
        if(editToken) {
          const previous=cipher.open(editToken);
          if(!input||typeof input!=='object'||Array.isArray(input))throw new ConfigurationError('INVALID_REQUEST','Could not read the form. Try again.');
          if(input.clearTmdbKey!==undefined&&typeof input.clearTmdbKey!=='boolean')throw new ConfigurationError('INVALID_REQUEST','Invalid TMDB key action.');
          input={...previous,...input,apiKey:input.apiKey===undefined||input.apiKey===''?previous.apiKey:input.apiKey,tmdbKey:input.clearTmdbKey===true?'':input.tmdbKey===undefined||input.tmdbKey===''?previous.tmdbKey:input.tmdbKey};
        }
        const token=cipher.seal(input);
        const config=cipher.open(token);
        // Prove the key works before handing out a link. The key is not logged or kept.
        try{await new TorBox({apiKey:config.apiKey,fetchImpl}).account();}
        catch(error){
          if(error.status===429)throw Object.assign(new ConfigurationError('TORBOX_RATE_LIMITED','TorBox is rate limiting requests. Try again shortly.',429),{retryAfter:error.retryAfter});
          if(error.status>=500||error.code==='TORBOX_UNREACHABLE'||error.code==='TORBOX_INVALID_RESPONSE')throw new ConfigurationError('TORBOX_UNAVAILABLE','TorBox is not answering right now. Try again shortly.',503);
          throw new ConfigurationError('TORBOX_REJECTED_KEY','TorBox did not accept this API key. Check it and try again.');
        }
        console.log(JSON.stringify({event:'configured'}));
        return send(200,{manifestUrl:`${baseUrl(req)}/${token}/manifest.json`,hasTmdbKey:Boolean(config.tmdbKey)});
      }

      if(diagnosticToken&&req.method==='POST'){
        if(req.headers.origin!==baseUrl(req))return send(403,{error:{code:'INVALID_ORIGIN',message:'Run this test from your configuration page.'}});
        ready();
        const config=cipher.open(diagnosticToken),id=cipher.accountId({...config,tmdbKey:undefined});
        if(diagnosticLimits.get(id)||activeDiagnostics>=2)throw new ConfigurationError('DIAGNOSTIC_BUSY','Try the diagnostic again in a minute.',429);
        diagnosticLimits.set(id,true,{ttl:60000});activeDiagnostics++;
        try{
          const report=await diagnoseOwned(new TorBox({apiKey:config.apiKey,fetchImpl}));
          console.log(JSON.stringify({event:'diagnostic',ok:report.ok,checks:report.checks.map(({name,ok,code})=>({name,ok,code}))}));
          return send(200,report);
        }finally{activeDiagnostics--;}
      }

      const match=path.match(/^\/([^/]+)\/(.+)$/);
      if(!match||!TOKEN.test(match[1]))return send(404,{error:{code:'NOT_FOUND'}},addonHeaders);
      ready();
      const [,token,rest]=match;
      const config=cipher.open(token);
      if(rest==='configure')return send(200,renderConfiguration(config),pageHeaders);
      if(rest==='manifest.json')return send(200,manifest(config,baseUrl(req)),addonHeaders);
      const stream=rest.match(/^stream\/(movie|series|anime)\/([^/]+)\.json$/);
      if(stream) {
        if(req.method==='HEAD')return send(204,{},addonHeaders);
        const releaseSearch=acquireSearch(config);
        let engine;
        try{engine=engineFor(config);}catch(error){releaseSearch();throw error;}
        engine.activeRequests=(engine.activeRequests||0)+1;
        try {
          const result=await engine.search(stream[1],decodeURIComponent(stream[2]),`${baseUrl(req)}/${token}`);
          console.log(JSON.stringify({event:'search',type:stream[1],...result.metrics}));
          return send(200,{streams:result.streams},{...addonHeaders,'Server-Timing':`total;dur=${result.metrics.totalMs}, torbox;dur=${result.metrics.torboxMs}`});
        } catch(error) {
          console.log(JSON.stringify({event:'search-error',code:error.code||'INTERNAL_ERROR'}));
          // An unsupported ID is a normal "no streams" answer, not an addon failure.
          if(error.code==='UNSUPPORTED_ID')return send(200,{streams:[]},addonHeaders);
          return send(error.status||502,{streams:[],error:{code:error.code||'REQUEST_FAILED',message:error.code?error.message:'Request failed'}},{...addonHeaders,...(error.status===429?{'Retry-After':String(error.retryAfter||60)}:{})});
        }finally{engine.activeRequests--;releaseSearch();}
      }
      const play=rest.match(/^play\/([A-Za-z0-9_.-]+)$/);
      if(play&&(req.method==='GET'||req.method==='HEAD')) {
        const engine=engineFor(config);engine.activeRequests=(engine.activeRequests||0)+1;
        try{
          // A player probe must not mutate the account or create a download link.
          if(req.method==='HEAD'){const target=engine.probePlayback(play[1],{clientIp:requestViewerIp(req)});res.writeHead(target?307:204,{...SECURITY_HEADERS,...addonHeaders,...(target?{Location:target.url}:{})});res.end();return;}
          const target=await engine.playback(play[1],{clientIp:requestViewerIp(req)});
          console.log(JSON.stringify({event:'playback',failover:target.failover===true}));
          res.writeHead(307,{...SECURITY_HEADERS,...addonHeaders,Location:target.url});res.end();return;
        }finally{engine.activeRequests--;}
      }
      return send(404,{error:{code:'NOT_FOUND'}},addonHeaders);
    } catch(error) {
      const status=error.status||(error instanceof ConfigurationError?400:502);
      if(!(error instanceof ConfigurationError))console.log(JSON.stringify({event:'error',code:error.code||'INTERNAL_ERROR'}));
      return send(status,{error:{code:error.code||'REQUEST_FAILED',message:error.code?error.message:'Request failed'}},{'Access-Control-Allow-Origin':'*',...(status===429?{'Retry-After':String(error.retryAfter||60)}:{})});
    }
  };
}
