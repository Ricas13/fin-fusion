'use strict';

const { soft } = require('../platform/soft-failure');
const crypto=require('crypto');
const {query,transaction}=require('../db');
const client=require('./source-client');
const indexLock=require('./index-lock');
const operationLock=require('./operation-lock');

const PAGE_SIZE=250;
const PAGE_DELAY_MS=100;
const INCREMENTAL_HOURS=3;
const FULL_RECONCILE_HOURS=84;
const SOURCE_BATCH_LIMIT=1;

function sleep(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
function safeLog(value,max=500){return String(value?.message||value||'Unknown error').replace(/[\r\n\t\u2028\u2029]+/g,' ').replace(/\s{2,}/g,' ').trim().slice(0,max);}
function normalizeImdb(value){const id=String(value||'').trim().toLowerCase();return /^tt\d{5,12}$/.test(id)?id:null;}
function externalId(providerIds,...names){for(const name of names){const value=providerIds?.[name];if(value!==undefined&&value!==null&&String(value).trim())return String(value).trim();}return null;}
function titleKey(value){return String(value||'').toLowerCase().replace(/[^a-z0-9]+/g,'').slice(0,240)||null;}
function dateValue(value){if(!value)return null;const d=new Date(value);return Number.isNaN(d.getTime())?null:d;}
async function source(sourceId){const r=await query('SELECT * FROM stremio_sources WHERE id=$1',[sourceId]);return r.rows[0]||null;}
async function selectedLibraries(sourceId){const r=await query(`SELECT library_id,name,collection_type FROM stremio_source_libraries WHERE source_id=$1 AND selected=TRUE AND available=TRUE ORDER BY name`,[sourceId]);return r.rows;}
async function state(sourceId){const r=await query('SELECT * FROM stremio_source_index_state WHERE source_id=$1',[sourceId]);return r.rows[0]||null;}
function fullDue(row,forceFull=false){if(forceFull||row?.force_full||!row?.last_full_completed_at)return true;return Date.now()-new Date(row.last_full_completed_at).getTime()>=FULL_RECONCILE_HOURS*3600000;}
async function queue(sourceId,{full=false}={}){await query(`INSERT INTO stremio_source_index_state(source_id,status,next_incremental_at,force_full,updated_at) VALUES($1,'queued',NOW(),$2,NOW()) ON CONFLICT(source_id) DO UPDATE SET status='queued',next_incremental_at=NOW(),force_full=stremio_source_index_state.force_full OR EXCLUDED.force_full,updated_at=NOW()`,[sourceId,Boolean(full)]);}
async function clearAndQueue(sourceId,{actorUserId=null}={}){
  return indexLock.withIndexTransaction(async db=>{
    const sourceResult=await db.query('SELECT * FROM stremio_sources WHERE id=$1',[sourceId]),src=sourceResult.rows[0]||null;
    if(!src)throw new Error('Stremio source not found.');
    const stateResult=await db.query('SELECT * FROM stremio_source_index_state WHERE source_id=$1',[sourceId]),current=stateResult.rows[0]||null;
    if(current?.status==='running')throw new Error('This source is currently indexing. Wait for the current run to finish, then rebuild it.');
    const count=await db.query('SELECT COUNT(*)::int n FROM stremio_source_media_index WHERE source_id=$1',[sourceId]),preserved=Number(count.rows[0]?.n||0);
    await db.query(`INSERT INTO stremio_source_index_state(source_id,status,next_incremental_at,force_full,item_count,last_error,updated_at)
      VALUES($1,'queued',NOW(),TRUE,$2,NULL,NOW()) ON CONFLICT(source_id) DO UPDATE SET
      status='queued',next_incremental_at=NOW(),force_full=TRUE,item_count=EXCLUDED.item_count,last_error=NULL,updated_at=NOW()`,[sourceId,preserved]);
    await db.query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata)
      VALUES($1,'admin.stremio.source.index_rebuild','stremio_source',$2,$3::jsonb)`,[actorUserId,sourceId,JSON.stringify({preservedItems:preserved,queuedFull:true,zeroDowntime:true})]);
    return{sourceId,deleted:0,preserved,queued:true};
  },{busyMessage:'Stremio indexing is currently running. Wait for the current run to finish before rebuilding this external source.'});
}
async function refreshProgress(sourceId){
  const count=await query('SELECT COUNT(*)::int n FROM stremio_source_media_index WHERE source_id=$1',[sourceId]);
  const itemCount=Number(count.rows[0]?.n||0);
  await query(`UPDATE stremio_source_index_state SET status=CASE WHEN status='queued' THEN 'queued' ELSE 'running' END,item_count=$2,updated_at=NOW() WHERE source_id=$1`,[sourceId,itemCount]);
  return itemCount;
}
async function writeIndexedItems(db,{sourceId,library,generation,mode,items}){
  let changed=0;
  for(const item of items){
    const providerIds=item.ProviderIds||item.providerIds||{},imdb=normalizeImdb(externalId(providerIds,'Imdb','IMDB','IMDb')),tmdb=externalId(providerIds,'Tmdb','TMDB','TheMovieDb','MovieDb'),tvdb=externalId(providerIds,'Tvdb','TVDB','TheTvdb'),type=String(item.Type||item.type||''),name=item.Name||null,key=titleKey(name);
    if((!imdb&&!tmdb&&!tvdb&&!key)||!['Movie','Series'].includes(type)||!item.Id)continue;
    const params=[sourceId,library.library_id,imdb,tmdb,tvdb,key,String(item.Id),type,name,Number.isInteger(item.ProductionYear)?item.ProductionYear:null,item.Path||null,dateValue(item.DateLastSaved),generation];
    if(mode==='full'){
      await db.query(`INSERT INTO stremio_source_media_index_build(generation,source_id,library_id,imdb_id,tmdb_id,tvdb_id,title_key,item_id,item_type,name,production_year,path,date_last_saved,updated_at,seen_at)
        VALUES($13,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW())
        ON CONFLICT(generation,source_id,item_id) DO UPDATE SET library_id=EXCLUDED.library_id,imdb_id=EXCLUDED.imdb_id,tmdb_id=EXCLUDED.tmdb_id,tvdb_id=EXCLUDED.tvdb_id,title_key=EXCLUDED.title_key,item_type=EXCLUDED.item_type,name=EXCLUDED.name,production_year=EXCLUDED.production_year,path=EXCLUDED.path,date_last_saved=EXCLUDED.date_last_saved,updated_at=NOW(),seen_at=NOW()`,params);
    }else{
      await db.query(`INSERT INTO stremio_source_media_index(source_id,library_id,imdb_id,tmdb_id,tvdb_id,title_key,item_id,item_type,name,production_year,path,date_last_saved,scan_generation,updated_at,seen_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW(),NOW())
        ON CONFLICT(source_id,item_id) DO UPDATE SET library_id=EXCLUDED.library_id,imdb_id=EXCLUDED.imdb_id,tmdb_id=EXCLUDED.tmdb_id,tvdb_id=EXCLUDED.tvdb_id,title_key=EXCLUDED.title_key,item_type=EXCLUDED.item_type,name=EXCLUDED.name,production_year=EXCLUDED.production_year,path=EXCLUDED.path,date_last_saved=EXCLUDED.date_last_saved,scan_generation=EXCLUDED.scan_generation,updated_at=NOW(),seen_at=NOW()`,params);
    }
    changed++;
  }
  return changed;
}
async function indexSourceUnlocked(sourceId,{forceFull=false}={}){
  const src=await source(sourceId);if(!src)throw new Error('Stremio source not found.');if(!src.enabled)return{sourceId,processed:0,skipped:'disabled'};
  const libraries=await selectedLibraries(sourceId);if(!libraries.length)throw new Error('Select at least one Jellyfin library before indexing this source.');
  const generation=crypto.randomUUID(),startedAt=new Date(),sourceLabel=safeLog(src.name||sourceId,200);
  // Atomically consume the queue state that caused this run. Without the row
  // lock, a rebuild queued between reading state and publishing "running"
  // could be overwritten by this scan and then silently cleared on completion.
  // Clearing force_full here marks only the request this scan has consumed;
  // any later queue(full) writes it back to TRUE and survives for the rerun.
  const startState=await transaction(async db=>{
    await db.query(`INSERT INTO stremio_source_index_state(source_id,status,next_incremental_at,force_full,updated_at)
      VALUES($1,'never',NOW(),FALSE,NOW()) ON CONFLICT(source_id) DO NOTHING`,[sourceId]);
    const locked=await db.query('SELECT * FROM stremio_source_index_state WHERE source_id=$1 FOR UPDATE',[sourceId]);
    const prior=locked.rows[0]||null,mode=fullDue(prior,forceFull)?'full':'incremental';
    await db.query(`UPDATE stremio_source_index_state
      SET status='running',last_mode=$2,last_started_at=NOW(),last_error=NULL,force_full=FALSE,updated_at=NOW()
      WHERE source_id=$1`,[sourceId,mode]);
    return{prior,mode};
  });
  const prior=startState.prior,mode=startState.mode;
  const overlapSince=prior?.last_completed_at?new Date(new Date(prior.last_completed_at).getTime()-5*60*1000):null;
  if(mode==='full')await query('DELETE FROM stremio_source_media_index_build WHERE source_id=$1',[sourceId]);
  console.log(`Stremio source index started: ${sourceLabel} mode=${mode} libraries=${libraries.length}`);
  let changed=0;
  try{
    for(const library of libraries){
      let startIndex=0;
      while(true){
        const qs=new URLSearchParams({UserId:String(src.jellyfin_user_id),ParentId:String(library.library_id),Recursive:'true',IncludeItemTypes:'Movie,Series',Fields:'ProviderIds,Path,DateLastSaved',EnableImages:'false',StartIndex:String(startIndex),Limit:String(PAGE_SIZE)});
        if(mode==='incremental'&&overlapSince)qs.set('MinDateLastSaved',overlapSince.toISOString());
        const payload=await client.request(src,`/Items?${qs.toString()}`,{timeoutMs:20000,maxBytes:12*1024*1024}),items=Array.isArray(payload.Items)?payload.Items:[];
        if(!items.length)break;
        changed+=await transaction(db=>writeIndexedItems(db,{sourceId,library,generation,mode,items}));
        await refreshProgress(sourceId);
        startIndex+=items.length;
        const declared=Number(payload.TotalRecordCount||0);
        if(items.length<PAGE_SIZE||(declared&&startIndex>=declared))break;
        await sleep(PAGE_DELAY_MS);
      }
    }
    let itemCount=0;
    await transaction(async db=>{
      if(mode==='full'){
        const staged=await db.query('SELECT COUNT(*)::int n FROM stremio_source_media_index_build WHERE source_id=$1 AND generation=$2',[sourceId,generation]);
        itemCount=Number(staged.rows[0]?.n||0);
        await db.query('DELETE FROM stremio_source_media_index WHERE source_id=$1',[sourceId]);
        await db.query(`INSERT INTO stremio_source_media_index(source_id,library_id,imdb_id,tmdb_id,tvdb_id,title_key,item_id,item_type,name,production_year,path,date_last_saved,scan_generation,updated_at,seen_at)
          SELECT source_id,library_id,imdb_id,tmdb_id,tvdb_id,title_key,item_id,item_type,name,production_year,path,date_last_saved,generation,updated_at,seen_at
          FROM stremio_source_media_index_build WHERE source_id=$1 AND generation=$2`,[sourceId,generation]);
        await db.query('DELETE FROM stremio_source_media_index_build WHERE source_id=$1 AND generation=$2',[sourceId,generation]);
      }else{
        const count=await db.query('SELECT COUNT(*)::int n FROM stremio_source_media_index WHERE source_id=$1',[sourceId]);
        itemCount=Number(count.rows[0]?.n||0);
      }
      const latestState=await db.query('SELECT status,force_full FROM stremio_source_index_state WHERE source_id=$1 FOR UPDATE',[sourceId]);
      const rerunRequested=latestState.rows[0]?.status==='queued';
      const rerunFull=rerunRequested&&latestState.rows[0]?.force_full===true;
      await db.query(`UPDATE stremio_source_index_state
        SET status=$2,last_mode=$3,last_completed_at=NOW(),
            last_full_completed_at=CASE WHEN $3='full' THEN NOW() ELSE last_full_completed_at END,
            next_incremental_at=CASE WHEN $2='queued' THEN NOW() ELSE NOW()+($4||' hours')::interval END,
            force_full=$5,item_count=$6,last_error=NULL,updated_at=NOW()
        WHERE source_id=$1`,[sourceId,rerunRequested?'queued':'ready',mode,String(INCREMENTAL_HOURS),rerunFull,itemCount]);
      await db.query(`UPDATE stremio_sources SET auth_state='connected',last_success_at=NOW(),last_auth_check_at=NOW(),last_error=NULL,updated_at=NOW() WHERE id=$1`,[sourceId]);
    });
    console.log(`Stremio source index completed: ${sourceLabel} mode=${mode} indexed=${itemCount} changed=${changed}`);
    return{sourceId,mode,processed:changed,itemCount,startedAt,ok:true};
  }catch(error){
    const auth=error?.code==='STREMIO_SOURCE_AUTH';
    await transaction(async db=>{
      if(mode==='full')await db.query('DELETE FROM stremio_source_media_index_build WHERE source_id=$1 AND generation=$2',[sourceId,generation]).catch(soft('stremio/source-index stremio_source_media_index_build'));
      await db.query(`UPDATE stremio_source_index_state
        SET status=CASE WHEN status='queued' THEN 'queued' ELSE 'failed' END,
            last_error=$2,
            next_incremental_at=CASE WHEN status='queued' THEN NOW() ELSE NOW()+INTERVAL '3 hours' END,
            updated_at=NOW()
        WHERE source_id=$1`,[sourceId,String(error.message||error).slice(0,1500)]).catch(soft('stremio/source-index stremio_source_index_state'));
      // A refresh/index transport failure must not disable a source whose
      // existing credential and last completed serving snapshot are still usable.
      // Only an actual upstream authentication failure changes auth authority.
      await db.query(`UPDATE stremio_sources SET auth_state=CASE WHEN $2 THEN 'reconnect_required' ELSE auth_state END,last_auth_check_at=NOW(),last_error=$3,updated_at=NOW() WHERE id=$1`,[sourceId,auth,String(error.message||error).slice(0,1000)]).catch(soft('stremio/source-index stremio_sources'));
    }).catch(soft('stremio/source-index stremio_source_media_index_build'));
    throw error;
  }
}
async function indexSource(sourceId,options={}){return operationLock.withLock(`external-token:${sourceId}`,()=>indexSourceUnlocked(sourceId,options));}
function sourceBatchLimit(value=SOURCE_BATCH_LIMIT){return Math.max(1,Math.min(4,Number(value)||SOURCE_BATCH_LIMIT));}
async function dueSources({limit=SOURCE_BATCH_LIMIT}={}){const safeLimit=sourceBatchLimit(limit),r=await query(`SELECT s.id FROM stremio_sources s JOIN stremio_source_index_state i ON i.source_id=s.id WHERE s.enabled=TRUE AND s.auth_state IN ('connected','error') AND EXISTS(SELECT 1 FROM stremio_source_libraries l WHERE l.source_id=s.id AND l.selected=TRUE AND l.available=TRUE) AND (i.status IN ('never','queued') OR i.next_incremental_at<=NOW()) ORDER BY i.force_full DESC,COALESCE(i.next_incremental_at,'1970-01-01'::timestamptz),s.priority,s.name LIMIT $1`,[safeLimit]);return r.rows;}
async function dueSourceCount(){const r=await query(`SELECT COUNT(*)::int n FROM stremio_sources s JOIN stremio_source_index_state i ON i.source_id=s.id WHERE s.enabled=TRUE AND s.auth_state IN ('connected','error') AND EXISTS(SELECT 1 FROM stremio_source_libraries l WHERE l.source_id=s.id AND l.selected=TRUE AND l.available=TRUE) AND (i.status IN ('never','queued') OR i.next_incremental_at<=NOW())`);return Number(r.rows[0]?.n||0);}
async function indexDueSources({limit=SOURCE_BATCH_LIMIT}={}){const rows=await dueSources({limit});let processed=0,failed=0,sources=0;for(const row of rows){sources++;try{const result=await indexSource(row.id);processed+=Number(result.processed||0);}catch(error){failed++;console.error('Stremio source index failed:',safeLog(error));}}const remainingDue=await dueSourceCount();return{total:sources,processed,failed,remainingDue,waiting:remainingDue};}
async function lookupAll(sourceId,identity,itemType){const input=typeof identity==='string'?{imdb:identity}:identity||{},imdb=normalizeImdb(input.imdb),tmdb=input.tmdb?String(input.tmdb):null,tvdb=input.tvdb?String(input.tvdb):null,key=titleKey(input.title),year=Number.parseInt(input.year,10),type=itemType==='series'?'Series':'Movie';if(!imdb&&!tmdb&&!tvdb&&!key)return[];const r=await query(`SELECT i.*,l.name library_name,l.collection_type,
    CASE WHEN i.imdb_id=$3 THEN 100 WHEN i.tmdb_id=$4 THEN 90 WHEN i.tvdb_id=$5 THEN 85 WHEN i.title_key=$6 AND ($7::int IS NULL OR i.production_year IS NULL OR abs(i.production_year-$7::int)<=1) THEN 50 ELSE 0 END match_score
    FROM stremio_source_media_index i JOIN stremio_source_libraries l ON l.source_id=i.source_id AND l.library_id=i.library_id AND l.selected=TRUE AND l.available=TRUE
    WHERE i.source_id=$1 AND i.item_type=$2 AND ((i.imdb_id IS NOT NULL AND i.imdb_id=$3) OR (i.tmdb_id IS NOT NULL AND i.tmdb_id=$4) OR (i.tvdb_id IS NOT NULL AND i.tvdb_id=$5) OR (i.title_key IS NOT NULL AND i.title_key=$6 AND ($7::int IS NULL OR i.production_year IS NULL OR abs(i.production_year-$7::int)<=1)))
    ORDER BY match_score DESC,i.updated_at DESC,i.name`,[sourceId,type,imdb,tmdb,tvdb,key,Number.isFinite(year)?year:null]);return r.rows;}
async function lookup(sourceId,imdbId,itemType){const rows=await lookupAll(sourceId,imdbId,itemType);return rows[0]||null;}
async function states(){const r=await query(`SELECT s.id,s.name,s.enabled,s.priority,s.auth_state,s.jellyfin_username,s.base_url,(s.password_encrypted IS NOT NULL) password_configured,s.last_connected_at,s.last_success_at,s.last_error,s.token_rotation_enabled,s.token_rotation_hours,s.token_rotates_at,s.token_last_rotated_at,COALESCE(i.status,'never') index_status,COALESCE(i.item_count,0)::int item_count,i.last_mode,i.last_started_at,i.last_completed_at,i.last_full_completed_at,i.next_incremental_at,i.last_error index_error,COUNT(l.library_id) FILTER(WHERE l.selected AND l.available)::int selected_libraries FROM stremio_sources s LEFT JOIN stremio_source_index_state i ON i.source_id=s.id LEFT JOIN stremio_source_libraries l ON l.source_id=s.id GROUP BY s.id,i.source_id ORDER BY s.enabled DESC,s.priority,s.name`);return r.rows;}

module.exports={PAGE_SIZE,PAGE_DELAY_MS,INCREMENTAL_HOURS,FULL_RECONCILE_HOURS,SOURCE_BATCH_LIMIT,normalizeImdb,titleKey,selectedLibraries,state,fullDue,queue,clearAndQueue,refreshProgress,writeIndexedItems,indexSourceUnlocked,indexSource,sourceBatchLimit,dueSources,dueSourceCount,indexDueSources,lookupAll,lookup,states};
