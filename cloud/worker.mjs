// The parent Site supplies its own DB binding and condition. No participant secrets enter static assets.
const LIMIT = 600000;
const MAX_BODY = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const problem = (code, message) => Object.assign(new Error(message), {code});
const json = (data, status = 200, cors = false) => Response.json(data, {status, headers: {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  ...(cors ? {'Access-Control-Allow-Origin':'*'} : {})
}});
const bytes = text => encoder.encode(text);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function integer(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw problem(400, 'invalid_' + field);
  return value;
}
function field(value, key, max) {
  if (typeof value !== 'string') throw problem(400, 'invalid_' + key);
  const text = value.trim();
  if (!text || [...text].length > max || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) throw problem(400, 'invalid_' + key);
  return text;
}
const base64url = data => btoa(String.fromCharCode(...data)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const digest = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(text)));
const hex = data => Array.from(data, b=>b.toString(16).padStart(2,'0')).join('');
const hash = async text => hex(await digest(text));
const ticket = async (cond, id, nonce) => base64url(await digest('bird-study|' + cond + '|' + id + '|' + nonce));
const statement = (db, sql, ...args) => db.prepare(sql).bind(...args);
const id = prefix => prefix + crypto.randomUUID().replace(/-/g,'');

async function payload(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw problem(415,'expected_application_json');
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) throw problem(413,'invalid_request_length');
  const reader = request.body?.getReader();
  if (!reader) throw problem(400,'expected_json_object');
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let size=0, text='';
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) { await reader.cancel(); throw problem(413,'invalid_request_length'); }
      text += decoder.decode(value,{stream:true});
    }
    const data=JSON.parse(text + decoder.decode());
    if (!object(data)) throw problem(400,'expected_json_object');
    return data;
  } catch (e) { if (e.code >= 400) throw e; throw problem(400,'invalid_json_value'); }
}

async function register(db, cond, body, now) {
  const name = field(body.name,'name',120);
  if (body.condition !== cond) throw problem(400,'invalid_condition');
  const registration = body.registration_id === undefined ? random() : body.registration_id;
  if (typeof registration !== 'string' || !/^[A-Za-z0-9_-]{22,128}$/.test(registration))
    throw problem(400,'invalid_registration_id');
  const requestHash = await hash(cond + '|' + registration);
  const sid=id('S-'), pid=id('P-'), nonce=random();
  const tokenHash = await hash(await ticket(cond,registration,nonce));
  const results = await db.batch([
    statement(db,`INSERT INTO sessions(session_id,participant_id,condition,registration_hash,registration_nonce,
      token_hash,registered_at_ms,limit_ms,status) VALUES(?,?,?,?,?,?,?,?,'registered')
      ON CONFLICT(registration_hash) DO NOTHING`,sid,pid,cond,requestHash,nonce,tokenHash,now,LIMIT),
    statement(db,`INSERT INTO identities(participant_id,name,registered_at_ms)
      SELECT participant_id,?,registered_at_ms FROM sessions WHERE session_id=?`,name,sid),
    statement(db,`SELECT s.session_id,s.participant_id,s.registration_nonce,s.limit_ms,i.name
      FROM sessions s JOIN identities i USING(participant_id) WHERE s.registration_hash=? AND s.condition=?`,requestHash,cond)
  ]);
  const row=results[2].results[0];
  if (row.name !== name) throw problem(409,'registration_conflict');
  return {token:await ticket(cond,registration,row.registration_nonce),participant_id:row.participant_id,
    session_id:row.session_id,condition:cond,limit_ms:row.limit_ms};
}

function elapsed(row,now) {
  if (row.started_at_ms === null) return 0;
  return row.end_t_ms ?? Math.max(0,Math.min(row.limit_ms,now-row.started_at_ms));
}
function publicState(row,now) {
  const {status,condition,participant_id,session_id,reason,limit_ms}=row;
  return {status,condition,participant_id,session_id,reason,limit_ms,elapsed_ms:elapsed(row,now)};
}
function canonical(value) {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (!object(value)) {
    if (typeof value==='number' && !Number.isFinite(value)) throw problem(400,'invalid_event_data');
    return JSON.stringify(value);
  }
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
function eventRows(items) {
  if (!Array.isArray(items) || items.length>5000) throw problem(400,'invalid_event_batch');
  return items.map(e=>{
    if (!object(e)) throw problem(400,'invalid_event');
    const data=e.data===undefined ? {} : e.data;
    if (!object(data)) throw problem(400,'invalid_event_data');
    let val;
    try {val=canonical(data);} catch { throw problem(400,'invalid_event_data'); }
    if (bytes(val).length>32768) throw problem(400,'event_data_too_large');
    return [field(e.id,'event_id',128),integer(e.seq,'seq'),integer(e.t_ms,'t_ms'),field(e.type,'event_type',96),val];
  });
}
// A duplicate with changed content breaks the NOT NULL constraint and rolls the whole D1 batch back.
// An identical duplicate is a no-op. The second unique key also excludes a reused sequence number.
const INSERT_EVENTS = `INSERT INTO events(session_id,event_id,seq,t_ms,event_type,data_json,received_at_ms)
  SELECT ?,json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),json_extract(j.value,'$[2]'),
    json_extract(j.value,'$[3]'),json_extract(j.value,'$[4]'),? FROM json_each(?) j
  WHERE EXISTS(SELECT 1 FROM sessions WHERE session_id=? AND last_operation=?)
  ON CONFLICT(session_id,event_id) DO UPDATE SET seq=NULL
  WHERE events.seq<>excluded.seq OR events.t_ms<>excluded.t_ms OR events.event_type<>excluded.event_type
    OR events.data_json<>excluded.data_json`;
function eventChunks(rows) {
  const chunks=[];
  let size=2, parts=[];
  for (const row of rows) {
    const text=JSON.stringify(row), n=bytes(text).length+1;
    if (parts.length && size+n>450000) {chunks.push('['+parts.join(',')+']');parts=[];size=2;}
    parts.push(text);size+=n;
  }
  if (parts.length) chunks.push('['+parts.join(',')+']');
  return chunks;
}
function expire(row,now) {
  if (row.status==='active' && now-row.started_at_ms>=row.limit_ms)
    Object.assign(row,{status:'ended',reason:'time_limit',end_t_ms:row.limit_ms,ended_at_ms:row.started_at_ms+row.limit_ms});
}

async function sessionAction(db,cond,action,body) {
  if (typeof body.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.token)) throw problem(401,'invalid_token');
  const token=await hash(body.token);
  const rows=action==='events' || action==='end' ? eventRows(body.events===undefined ? [] : body.events) : [];
  if (action==='end') {
    if (!['participant','time_limit'].includes(body.reason)) throw problem(400,'invalid_reason');
    integer(body.t_ms,'t_ms');
  }
  // A concurrent request may commit between the read and batch. Only the successful revision
  // claimant may insert rows or finalize. Retrying recomputes the cutoff from the new state.
  for (let attempt=0;attempt<7;attempt++) {
    const row=await statement(db,`SELECT s.*,(SELECT MAX(t_ms) FROM events e WHERE e.session_id=s.session_id) AS latest
      FROM sessions s WHERE token_hash=? AND condition=?`,token,cond).first();
    if (!row) throw problem(401,'invalid_token');
    const now=Date.now(), previous=row.status;
    expire(row,now);
    if (action==='start' && row.status==='registered') Object.assign(row,{status:'active',started_at_ms:now});
    if ((action==='status'||action==='start') && previous===row.status) return publicState(row,now);
    if ((action==='events'||action==='end') && row.started_at_ms===null) throw problem(409,'session_not_started');
    let cutoff=elapsed(row,now);
    if (action==='end' && row.finalized_at_ms===null) {
      if (body.reason==='time_limit' && cutoff<row.limit_ms) throw problem(409,'deadline_not_reached');
      if (body.reason==='participant') cutoff=Math.min(cutoff,Math.max(row.latest??0,body.t_ms));
      Object.assign(row,{status:'ended',reason:cutoff===row.limit_ms?'time_limit':'participant',
        end_t_ms:cutoff,ended_at_ms:row.started_at_ms+cutoff,finalized_at_ms:now});
    }
    if (row.status==='active' && action==='events' && rows.some(e=>cutoff<e[2] && e[2]<=row.limit_ms))
      throw problem(409,'event_ahead_of_server_clock');
    const eligible=rows.filter(e=>e[2]<=cutoff), op=random(), sid=row.session_id;
    const batch=[statement(db,`UPDATE sessions SET status=?,started_at_ms=?,ended_at_ms=?,reason=?,end_t_ms=?,
      finalized_at_ms=?,revision=revision+1,last_operation=? WHERE session_id=? AND revision=?`,
      row.status,row.started_at_ms,row.ended_at_ms,row.reason,row.end_t_ms,row.finalized_at_ms,op,sid,row.revision)];
    for (const chunk of eventChunks(eligible)) batch.push(statement(db,INSERT_EVENTS,sid,now,chunk,sid,op));
    let results;
    try { results=await db.batch(batch); }
    catch (e) {
      if (/constraint failed: events\.(seq|session_id)/i.test(String(e)+' '+String(e.cause)))
        throw problem(409,'event_id_or_sequence_conflict');
      throw e;
    }
    if (!results[0].meta.changes) continue;
    const result=publicState(row,now);
    if (action==='end' || action==='events') {
      const accepted=results.slice(1).reduce((n,r)=>n+r.meta.changes,0);
      Object.assign(result,{accepted,duplicate:eligible.length-accepted,outside_window:rows.length-eligible.length});
    }
    return result;
  }
  throw problem(503,'retry_concurrent_request');
}

const SESSION_FIELDS='session_id,participant_id,condition,registered_at_ms,started_at_ms,ended_at_ms,limit_ms,status,reason,end_t_ms,finalized_at_ms';
const EVENT_FIELDS='session_id,event_id,seq,t_ms,event_type,data_json,received_at_ms';
const IDENTITY_FIELDS='participant_id,name,student_number,registered_at_ms';
async function authorize(request,env) {
  const expected=env.ADMIN_TOKEN_SHA256;
  const bearer=request.headers.get('Authorization')?.match(/^Bearer ([!-~]{32,512})$/);
  if (!bearer || typeof expected!=='string' || !/^[0-9a-f]{64}$/.test(expected)) throw problem(401,'unauthorized');
  const actual=await hash(bearer[1]);
  let diff=0;
  for (let i=0;i<expected.length;i++) diff |= actual.charCodeAt(i)^expected.charCodeAt(i);
  if (diff) throw problem(401,'unauthorized');
}
async function snapshot(db,cond,body) {
  if (body.include_identities!==undefined && typeof body.include_identities!=='boolean')
    throw problem(400,'invalid_include_identities');
  const identities=body.include_identities===true, token=random(), now=Date.now(), expires=now+3600000;
  await db.batch([
    statement(db,'DELETE FROM export_snapshots WHERE expires_at_ms<=?',now),
    statement(db,`UPDATE sessions SET status='ended',reason='time_limit',end_t_ms=limit_ms,
      ended_at_ms=started_at_ms+limit_ms,revision=revision+1
      WHERE condition=? AND status='active' AND started_at_ms+limit_ms<=?`,cond,now),
    statement(db,`INSERT INTO export_snapshots(snapshot,condition,event_ceiling,include_identities,expires_at_ms)
      SELECT ?,?,COALESCE(MAX(rowid),0),?,? FROM events`,token,cond,Number(identities),expires),
    statement(db,`INSERT INTO export_sessions(snapshot,cursor_id,${SESSION_FIELDS})
      SELECT ?,rowid,${SESSION_FIELDS} FROM sessions WHERE condition=?`,token,cond)
  ]);
  return {snapshot:token,condition:cond,expires_at_ms:expires,tables:identities?['sessions','events','identities']:['sessions','events']};
}
async function exportPage(db,cond,body) {
  const name=body.snapshot;
  if (typeof name!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(name)) throw problem(400,'invalid_snapshot');
  const after=integer(body.after??0,'after'), limit=integer(body.limit??100,'limit');
  if (limit<1||limit>100) throw problem(400,'invalid_limit');
  const config=await statement(db,'SELECT * FROM export_snapshots WHERE snapshot=? AND condition=? AND expires_at_ms>?',name,cond,Date.now()).first();
  if (!config) throw problem(404,'unknown_or_expired_snapshot');
  let stmt;
  if (body.table==='sessions')
    stmt=statement(db,`SELECT cursor_id,${SESSION_FIELDS} FROM export_sessions
      WHERE snapshot=? AND cursor_id>? ORDER BY cursor_id LIMIT ?`,name,after,limit+1);
  else if (body.table==='events')
    stmt=statement(db,`SELECT e.rowid AS cursor_id,${EVENT_FIELDS.split(',').map(s=>'e.'+s).join(',')}
      FROM events e WHERE e.rowid>? AND e.rowid<=? AND EXISTS
      (SELECT 1 FROM export_sessions x WHERE x.snapshot=? AND x.session_id=e.session_id)
      ORDER BY e.rowid LIMIT ?`,after,config.event_ceiling,name,limit+1);
  else if (body.table==='identities' && config.include_identities===1)
    stmt=statement(db,`SELECT x.cursor_id,${IDENTITY_FIELDS.split(',').map(s=>'i.'+s).join(',')}
      FROM export_sessions x JOIN identities i USING(participant_id)
      WHERE x.snapshot=? AND x.cursor_id>? ORDER BY x.cursor_id LIMIT ?`,name,after,limit+1);
  else throw problem(403,'table_unavailable');
  const result=(await stmt.all()).results;
  const page=result.slice(0,limit);
  return {condition:cond,table:body.table,rows:page.map(({cursor_id,...data})=>data),
    next_after:result.length>limit ? page[page.length-1].cursor_id : null};
}
async function verifyInstallation(db,cond) {
  let row=await db.prepare('SELECT condition FROM study_installation WHERE singleton=1').first();
  if (!row) {
    const results=await db.batch([
      statement(db,'INSERT INTO study_installation(singleton,condition) VALUES(1,?) ON CONFLICT(singleton) DO NOTHING',cond),
      db.prepare('SELECT condition FROM study_installation WHERE singleton=1')
    ]);
    row=results[1].results[0];
  }
  if (row?.condition!==cond) throw problem(503,'incorrect_study_database');
}
export default {
  async fetch(request,env) {
    const url=new URL(request.url), path=url.pathname;
    if (path!=='/api' && !path.startsWith('/api/')) return env.ASSETS.fetch(request);
    const health=path==='/api/health';
    try {
      const cond=env.CONDITION;
      if (!env.DB || !['B','C'].includes(cond)) throw problem(503,'study_unavailable');
      const db=env.DB.withSession ? env.DB.withSession('first-primary') : env.DB;
      if (health && ['HEAD','GET'].includes(request.method)) {
        await verifyInstallation(db,cond);
        await db.prepare(`SELECT s.session_id,i.participant_id,e.event_id
          FROM sessions s,identities i,events e LIMIT 0`).all();
        const response=json({service:'bird-atlas-'+cond.toLowerCase()+'-pilot',ready:true},200,true);
        return request.method==='HEAD' ? new Response(null,response) : response;
      }
      if (request.method!=='POST') throw problem(405,'use_post');
      const origin=request.headers.get('Origin');
      if (origin && origin!==url.origin) throw problem(403,'unrecognized_origin');
      const admin=path.startsWith('/api/admin/');
      if (admin) await authorize(request,env);
      await verifyInstallation(db,cond);
      if (admin) {
        if (!['/api/admin/snapshot','/api/admin/export'].includes(path)) throw problem(404,'not_found');
        const body=await payload(request);
        return json(path.endsWith('/snapshot') ? await snapshot(db,cond,body) : await exportPage(db,cond,body));
      }
      const action=path.slice(5);
      if (!['register','start','status','events','end'].includes(action)) throw problem(404,'not_found');
      const body=await payload(request);
      return json(action==='register' ? await register(db,cond,body,Date.now()) : await sessionAction(db,cond,action,body));
    } catch (e) {
      const publicError=Number.isInteger(e.code) && e.code>=400 && e.code<=599;
      return json({error:publicError ? e.message : 'storage_unavailable'},publicError ? e.code : 503,health);
    }
  }
};
