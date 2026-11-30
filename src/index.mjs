import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class ReleaseIndex {
  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS releases (hash TEXT PRIMARY KEY, title TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS media_releases (media TEXT NOT NULL, hash TEXT NOT NULL REFERENCES releases(hash), verified INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(media,hash));
      CREATE TABLE IF NOT EXISTS metadata (media TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS release_title ON releases(title);
      CREATE INDEX IF NOT EXISTS release_updated ON releases(updated_at);
      CREATE INDEX IF NOT EXISTS media_hash ON media_releases(hash);
      CREATE INDEX IF NOT EXISTS metadata_updated ON metadata(updated_at);`);
    if(!this.db.prepare('PRAGMA table_info(media_releases)').all().some(column=>column.name==='verified'))this.db.exec('ALTER TABLE media_releases ADD COLUMN verified INTEGER NOT NULL DEFAULT 1');
    if(!this.db.prepare('PRAGMA table_info(releases)').all().some(column=>column.name==='title_verified')){
      this.db.exec('ALTER TABLE releases ADD COLUMN title_verified INTEGER NOT NULL DEFAULT 0; UPDATE releases SET title_verified=1 WHERE EXISTS(SELECT 1 FROM media_releases m WHERE m.hash=releases.hash AND m.verified=1)');
    }
  }

  import(rows, source) {
    const release = this.db.prepare('INSERT INTO releases(hash,title,size,source,updated_at,title_verified) VALUES(?,?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET title=CASE WHEN excluded.title_verified>=releases.title_verified THEN excluded.title ELSE releases.title END,size=MAX(releases.size,excluded.size),updated_at=excluded.updated_at,title_verified=MAX(releases.title_verified,excluded.title_verified)');
    const map = this.db.prepare('INSERT INTO media_releases(media,hash,verified) VALUES(?,?,?) ON CONFLICT(media,hash) DO UPDATE SET verified=MAX(media_releases.verified,excluded.verified)');
    let added = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        if (!/^[a-f0-9]{40}$/i.test(row.hash || '') || typeof row.title!=='string'||!row.title||row.title.length>2048) continue;
        const media=Array.isArray(row.media)?row.media.filter(x=>typeof x==='string'&&x.length<=256):[];
        const size=Number(row.size);const verified=media.length>0&&row.mediaTrusted!==false?1:0;
        release.run(row.hash.toLowerCase(), row.title, Number.isSafeInteger(Math.floor(size))?Math.max(0,Math.floor(size)):0, source, Date.now(),verified);
        for (const key of media) map.run(key,row.hash.toLowerCase(),row.mediaTrusted===false?0:1);
        added++;
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return added;
  }

  // Only used on the private per-account snapshot, never the shared public index.
  replaceSource(rows,source) {
    const keep=new Set(rows.map(row=>String(row.hash||'').toLowerCase()));
    this.import(rows,source);
    const remove=this.db.prepare('DELETE FROM releases WHERE hash=? AND source=?');
    const removeLinks=this.db.prepare('DELETE FROM media_releases WHERE hash=?');
    const old=this.db.prepare('SELECT hash FROM releases WHERE source=?').all(source);
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const {hash} of old)if(!keep.has(hash)){removeLinks.run(hash);remove.run(hash,source);}
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  search(media, title, limit = 500, {titleFallback = true} = {}) {
    const exact = this.db.prepare('SELECT r.*,m.verified AS mediaMatched FROM releases r JOIN media_releases m ON r.hash=m.hash WHERE m.media=? LIMIT ?').all(media,limit);
    if(!titleFallback)return exact;
    // Fallback index lookup, never a call to Torrentio/Comet or TorBox's retired search service.
    const tokens = title.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    if (!tokens.length) return exact;
    const where = tokens.map(() => 'lower(title) LIKE ? ESCAPE \'\\\'').join(' AND ');
    const titled=this.db.prepare(`SELECT * FROM releases WHERE ${where} LIMIT ?`).all(...tokens.map(t => '%'+t.replace(/[\\%_]/g,'\\$&')+'%'),limit).filter(row=>{
      const words=row.title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[];
      return tokens.every(t=>words.includes(t));
    });
    const result=[...new Map([...titled,...exact].map(row=>[row.hash,row])).values()];
    return limit<0?result:result.slice(0,limit);
  }

  // Called only between hosted searches. Explicitly invalidate discovery
  // freshness markers whenever a release or association they rely on is pruned.
  prunePublic({now=Date.now(),maxAge=7*86400000,maxReleases=120000,maxLinks=400000,maxMetadata=12000}={}){
    const db=this.db;
    db.exec('BEGIN IMMEDIATE');
    try{
      db.exec('CREATE TEMP TABLE IF NOT EXISTS prune_hashes(hash TEXT PRIMARY KEY); CREATE TEMP TABLE IF NOT EXISTS prune_media(media TEXT PRIMARY KEY); DELETE FROM prune_hashes; DELETE FROM prune_media;');
      db.prepare("INSERT OR IGNORE INTO prune_hashes SELECT hash FROM releases WHERE source IN ('zilean-metadata-seed','independent-hash-indexes') AND updated_at<?").run(now-maxAge);
      const excess=Math.max(0,db.prepare('SELECT COUNT(*) AS n FROM releases').get().n-db.prepare('SELECT COUNT(*) AS n FROM prune_hashes').get().n-maxReleases);
      if(excess)db.prepare("INSERT OR IGNORE INTO prune_hashes SELECT hash FROM releases WHERE source IN ('zilean-metadata-seed','independent-hash-indexes') AND hash NOT IN (SELECT hash FROM prune_hashes) ORDER BY updated_at,hash LIMIT ?").run(excess);
      db.exec('INSERT OR IGNORE INTO prune_media SELECT media FROM media_releases WHERE hash IN (SELECT hash FROM prune_hashes); DELETE FROM media_releases WHERE hash IN (SELECT hash FROM prune_hashes); DELETE FROM releases WHERE hash IN (SELECT hash FROM prune_hashes);');
      const linksExcess=Math.max(0,db.prepare('SELECT COUNT(*) AS n FROM media_releases').get().n-maxLinks);
      if(linksExcess){
        db.prepare('INSERT OR IGNORE INTO prune_media SELECT m.media FROM media_releases m JOIN releases r ON m.hash=r.hash WHERE r.source IN (\'zilean-metadata-seed\',\'independent-hash-indexes\') ORDER BY r.updated_at,m.media,m.hash LIMIT ?').run(linksExcess);
        db.prepare('DELETE FROM media_releases WHERE rowid IN (SELECT m.rowid FROM media_releases m JOIN releases r ON m.hash=r.hash WHERE r.source IN (\'zilean-metadata-seed\',\'independent-hash-indexes\') ORDER BY r.updated_at,m.media,m.hash LIMIT ?)').run(linksExcess);
      }
      db.exec("DELETE FROM metadata WHERE media IN (SELECT 'seed:v6:'||media FROM prune_media UNION SELECT 'hash-index:v6:'||media FROM prune_media)");
      db.prepare('DELETE FROM metadata WHERE updated_at<?').run(now-maxAge);
      const metadataExcess=Math.max(0,db.prepare('SELECT COUNT(*) AS n FROM metadata').get().n-maxMetadata);
      if(metadataExcess)db.prepare('DELETE FROM metadata WHERE media IN (SELECT media FROM metadata ORDER BY updated_at,media LIMIT ?)').run(metadataExcess);
      db.exec('DELETE FROM prune_hashes; DELETE FROM prune_media; COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  setMetadata(media, metadata) {
    const json=JSON.stringify(metadata);
    if(typeof json!=='string'||Buffer.byteLength(json)>1024*1024)return;
    this.db.prepare('INSERT INTO metadata VALUES(?,?,?) ON CONFLICT(media) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at').run(media,json,Date.now());
  }
  getMetadata(media) {
    const row=this.db.prepare('SELECT json,updated_at FROM metadata WHERE media=?').get(media);
    return row ? { ...JSON.parse(row.json), cachedAt: row.updated_at } : null;
  }
  stats() { return this.db.prepare('SELECT COUNT(*) AS releases,COUNT(DISTINCT source) AS sources FROM releases').get(); }
  close() { this.db.close(); }
}
