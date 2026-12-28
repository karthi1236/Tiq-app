const express=require('express'),{Pool}=require('pg'),path=require('path'),crypto=require('crypto');
const E=process.env;
if(!E.DATABASE_URL)console.error('DATABASE_URL is not set. Add your Postgres connection string in Render.');
const pool=new Pool({connectionString:E.DATABASE_URL,ssl:/localhost|127\.0\.0\.1/.test(E.DATABASE_URL||'')?false:{rejectUnauthorized:false},max:5});
const SCHEMA=`create table if not exists jobs(id serial primary key,title text,dept text,location text,open int default 1);
create table if not exists candidates(id serial primary key,name text,email text,job_id int,stage text default 'Interview to be scheduled',created timestamptz default now());
create table if not exists interviews(id serial primary key,candidate_id int,meeting_url text,scheduled_at text,interviewer text,bot_id text,status text default 'scheduled',transcript text,feedback text,score int,override_score int,recommendation text,duration_sec int,recording_url text,error text,created timestamptz default now());
alter table interviews add column if not exists tech_stack text;
alter table interviews add column if not exists panel text;
alter table jobs add column if not exists tech_stack text;
alter table candidates add column if not exists experience numeric;
alter table interviews add column if not exists resp_sec real;
alter table interviews add column if not exists hook_at timestamptz;
alter table interviews add column if not exists t_bot_sent timestamptz;
alter table interviews add column if not exists t_meet_start timestamptz;
alter table interviews add column if not exists t_meet_end timestamptz;
alter table interviews add column if not exists t_tr_start timestamptz;
alter table interviews add column if not exists t_tr_end timestamptz;
alter table interviews add column if not exists t_rp_start timestamptz;
alter table interviews add column if not exists t_rp_end timestamptz;
alter table interviews add column if not exists t_detail_end timestamptz;
alter table interviews add column if not exists events text;
create table if not exists comparisons(id serial primary key,job_id int,status text default 'running',error text,created timestamptz default now(),ids text,result text);
alter table jobs add column if not exists positions int default 1;
alter table jobs add column if not exists status text;
alter table candidates add column if not exists stage_prev text;
update jobs set status=case when open=1 then 'Open' else 'Closed' end where status is null;
alter table candidates alter column stage set default 'Interview to be scheduled';
update candidates set stage='Interview to be scheduled' where stage='Interview to be scheduled';
update candidates set stage='Offered' where stage in ('Offer','Selected');
update interviews set panel='Interview Round 1' where panel is null or panel in ('','Interview Round 1');
update interviews set panel='Interview Round 2' where panel='Panel B';
update interviews set panel='Interview Round 3' where panel='Panel C';
update interviews set panel='Interview Round 4' where panel='Panel D';`;
const init=pool.query(SCHEMA).catch(e=>console.error('DB init failed:',e.message));
init.then(()=>fixAll()).then(()=>renameInterviewers()).then(()=>assignRoundInterviewers());
const RUB=[['Technical Knowledge & Domain Expertise',30],['Problem-Solving Process',20],['Communication & Clarity',15],['Collaboration & Culture Fit',15],['Motivation & Role Alignment',10],['Professionalism & Preparedness',10]];
const app=express();app.use(express.json({limit:'20mb'}));
for(const m of ['get','post']){const o=app[m].bind(app);app[m]=(p,...h)=>o(p,...h.map(f=>(req,res,next)=>Promise.resolve(f(req,res,next)).catch(e=>{console.error(e);if(!res.headersSent)res.status(500).json({error:e.message})})))}
const q=async(sql,a=[])=>{await init;let n=0;return pool.query(sql.replace(/\?/g,()=>'$'+(++n)),a)};
const all=async(sql,...a)=>(await q(sql,a)).rows,one=async(sql,...a)=>(await all(sql,...a))[0],run=(sql,...a)=>q(sql,a);

const STR={type:'STRING'},INT={type:'INTEGER'},arr=i=>({type:'ARRAY',items:i}),obj=(p,r)=>({type:'OBJECT',properties:p,required:r||Object.keys(p)});
const GSCHEMA=obj({criteria:arr(obj({name:STR,score:INT,reason:STR})),dimensions:obj({relevance:INT,completeness:INT,confidence:INT,empathy:INT,clarity:INT}),voice:obj({pace:STR,tone:STR,sentiment:STR}),recommendation:STR,interview_quality:INT,summary:STR,summary_bullets:arr(STR),strengths:arr(STR),concerns:arr(STR),strength_tags:arr(STR),improve_tags:arr(STR),missing_skills:arr(STR),answer_review:arr(obj({question:STR,candidate_answer:STR,verdict:STR,what_was_wrong:STR,ideal_answer:STR})),tech_feedback:obj({summary:STR,level:STR,skills:arr(obj({skill:STR,rating:INT,evidence:STR})),gaps:arr(STR),follow_up_questions:arr(STR)})});
const GCORE=obj({criteria:arr(obj({name:STR,score:INT,reason:STR})),dimensions:obj({relevance:INT,completeness:INT,confidence:INT,empathy:INT,clarity:INT}),voice:obj({pace:STR,tone:STR,sentiment:STR}),recommendation:STR,interview_quality:INT,scenario_handling:INT,summary:STR,summary_bullets:arr(STR),strengths:arr(STR),concerns:arr(STR),strength_tags:arr(STR),improve_tags:arr(STR)});
const GDET=obj({missing_skills:arr(STR),tech_feedback:obj({summary:STR,level:STR,skills:arr(obj({skill:STR,rating:INT,evidence:STR})),gaps:arr(STR),follow_up_questions:arr(STR)})});
const GREV=obj({answer_review:arr(obj({number:INT,type:STR,difficulty:INT,question:STR,candidate_answer:STR,answer_style:STR,verdict:STR,what_was_wrong:STR,ideal_answer:STR}))});
async function gemini(prompt,schema,maxTok,tries,ms){
  const model=E.GEMINI_MODEL||'gemini-2.5-flash',cfg={responseMimeType:'application/json',responseSchema:schema||GSCHEMA,temperature:0.2,maxOutputTokens:maxTok||12000};
  if(/2\.5-flash/.test(model))cfg.thinkingConfig={thinkingBudget:0};
  let err;
  for(let t=0;t<(tries||2);t++){
    try{
      const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,{method:'POST',headers:{'x-goog-api-key':E.GEMINI_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:cfg}),signal:AbortSignal.timeout(ms||60000)});
      const j=await r.json();if(!r.ok)throw new Error((j.error&&j.error.message)||'Gemini request failed');
      const c=j.candidates&&j.candidates[0],txt=((c&&c.content&&c.content.parts)||[]).map(p=>p.text||'').join('').replace(/^\s*```(?:json)?|```\s*$/g,'').trim();
      if(!txt)throw new Error('Gemini returned no text ('+((c&&c.finishReason)||'unknown')+')');
      try{return JSON.parse(txt)}catch(e){return JSON.parse(txt.replace(/,\s*([}\]])/g,'$1'))}
    }catch(e){err=e}
  }
  throw err;
}
async function analyze(id,t00){
  try{
    const row=await one('select i.transcript,coalesce(nullif(i.tech_stack,\'\'),j.tech_stack) tech_stack,c.name,c.experience,j.title from interviews i join candidates c on c.id=i.candidate_id left join jobs j on j.id=c.job_id where i.id=?',id);
    if(!row||!(row.transcript||'').trim())throw new Error('Transcript is empty');
    await run("update interviews set status='analyzing',error=null,t_rp_start=now() where id=?",id);
    const head=`You are an expert interview evaluator. Role: ${row.title||'not specified'}. Tech stack to assess: ${row.tech_stack||'not specified, so infer the technologies discussed in the transcript'}. Candidate: ${row.name}${row.experience!=null?' ('+Number(row.experience)+' years of experience; rate answers against what is expected for that experience)':''}. Judge only from the transcript and never invent evidence. Keep every text field short. The interview may be short, so never answer that there is not enough information: score what is present. Speech-to-text often misspells technology names (for example 'DB two', 'D B 2', 'J C L', 'cobol'), so treat those as the stack technologies. Speaker labels may be numbers; the interviewer is the one asking the questions. If the interviewer asked about a technology, count it as assessed: when the candidate gave no answer or a wrong answer, rate that skill low (1 to 3, not 0) and say what was missing. Use 0 only for technologies never raised.`,tr=`\n\nTranscript:\n${row.transcript.slice(0,150000)}`;
    const core=head+` Score these criteria with an integer from 0 up to the max, keep the exact names and order, with a one-sentence reason each: ${RUB.map(c=>c[0]+' (max '+c[1]+')').join('; ')}. dimensions are integers 0-100 for relevance, completeness, confidence, empathy and clarity. voice (pace Slow, Measured or Fast; tone one word; sentiment Positive, Neutral or Negative) is estimated from the wording only. recommendation is one of Recommended, Maybe, Not a fit. interview_quality is an integer 1-5 rating of the interviewer's question relevance, depth and coverage. scenario_handling is an integer 0-100 for how well the candidate handled real-world scenario questions, or -1 if the interviewer asked none. summary is 2 sentences and summary_bullets has 5-6 short bullets. strengths and concerns have up to 3 short items each. strength_tags and improve_tags are up to 3 labels each, at most 2 words per label.`+tr;
    const det=head+` missing_skills lists skills the role needs that the candidate did not show. tech_feedback: level is Junior, Mid or Senior (use Not enough evidence only if no technical question was asked at all); summary is 2 short sentences; give exactly one skills entry per technology in the tech stack, using the technology name exactly as written in the stack (rating 0-10, 0 if not discussed; evidence is one short sentence, or "Not discussed"); gaps has up to 3 items and follow_up_questions has 3 short questions.`+tr;
    const rev=head+` Go through the transcript from start to end and list EVERY question the interviewer asked, in the order asked, without skipping, merging or limiting the number (follow-up questions count too). For each give number, type (Technical, Scenario, Behavioural or Other), difficulty (an integer 1-5 for how demanding the QUESTION itself is, judged from the question and not from the answer: 1 = simple definition or yes/no recall, 2 = basic concept, 3 = applied or practical use, 4 = deep technical or troubleshooting, 5 = design, trade-off or expert scenario), question, candidate_answer (a faithful 1-3 sentence summary of what the candidate said, keeping the key terms, steps and examples they used, or "No answer" if the candidate did not answer), answer_style (Direct = gets to the answer quickly; Elaborate = adds useful explanation around the answer; Roundabout = spends a long time on unnecessary explanation or other topics before reaching the answer; No answer), verdict (Correct, Partially correct, Incorrect or Not answered for technical and scenario questions; Not applicable for other questions), what_was_wrong (the specific mistakes or missing points, or "Nothing significant") and ideal_answer (one short sentence; for other questions, what a strong answer would cover).`+tr;
    const t0=t00||Date.now(),tA=Date.now(),dp=gemini(det,GDET,3500,1).catch(()=>null),rp=gemini(rev,GREV,8192,1,110000).catch(()=>null);
    const [f,d,rv]=await Promise.all([gemini(core,GCORE,3500),dp,rp]);
    f.criteria=RUB.map((c,k)=>{const x=(f.criteria||[]).find(y=>y.name===c[0])||(f.criteria||[])[k]||{};return{name:c[0],max:c[1],score:Math.max(0,Math.min(c[1],Math.round(+x.score||0))),reason:x.reason||''}});
    f.score=f.criteria.reduce((t,c)=>t+c.score,0);
    if(d)Object.assign(f,d);else f.detail_failed=true;
    if(rv&&Array.isArray(rv.answer_review)&&rv.answer_review.length)f.answer_review=rv.answer_review;else f.review_failed=true;
    try{const pr=(await all('select feedback from interviews where id=?',id))[0],pf=pr&&pr.feedback?JSON.parse(pr.feedback):null;if(pf&&pf.sc_overridden){f.ai_strengths=f.strengths||[];f.ai_concerns=f.concerns||[];f.strengths=pf.strengths;f.concerns=pf.concerns;f.sc_overridden=true}}catch(e){}
    const tot=Math.round((Date.now()-t0)/1000);f.timing={core:tot,ai:Math.round((Date.now()-tA)/1000),total:tot};
    await run("update interviews set status='done',feedback=?,score=?,recommendation=?,t_rp_end=now(),t_detail_end=now() where id=?",JSON.stringify(f),Math.max(0,Math.min(100,Math.round(+f.score||0))),f.recommendation,id);
    await run("update candidates set stage='Interviewed' where stage in ('Interview to be scheduled','Scheduled') and id=(select candidate_id from interviews where id=?)",id);
  }catch(e){await run("update interviews set status='failed',error=? where id=?",e.message,id)}
}

// Meeting BaaS webhook (secret in query string, no basic auth)
const toText=x=>{if(!x)return '';if(typeof x==='string')return x;
  if(Array.isArray(x))return x.map(s=>{if(typeof s==='string')return s;const w=s.text||s.transcript||(Array.isArray(s.words)?s.words.map(k=>k.word||k.text).join(' '):''),n=s.speaker||s.speaker_name||s.name;return (n?n+': ':'')+w}).filter(Boolean).join('\n');
  for(const k of ['utterances','segments','transcript','transcription','results','data'])if(x[k])return toText(x[k]);return ''};
const lastEnd=x=>{let m=0;const w=v=>{if(!v||typeof v!=='object')return;if(Array.isArray(v))return v.forEach(w);for(const k of Object.keys(v)){const n=v[k];if((k==='end'||k==='end_time'||k==='endTime')&&typeof n==='number')m=Math.max(m,n);else w(n)}};w(x);return m>36000?m/1000:m};
function parseTranscript(x){
  const U=[],num=v=>typeof v==='number'?v:(typeof v==='string'&&v.trim()!==''&&!isNaN(+v)?+v:null);
  const walk=v=>{
    if(!v||typeof v!=='object')return;
    if(Array.isArray(v)){v.forEach(walk);return}
    if(Array.isArray(v.utterances)&&v.utterances.length){walk(v.utterances);return}
    if(Array.isArray(v.segments)&&v.segments.length){walk(v.segments);return}
    const words=Array.isArray(v.words)?v.words:null,t=typeof v.text==='string'?v.text:typeof v.transcript==='string'?v.transcript:(words?words.map(w=>(w&&(w.word||w.text))||'').join(' '):'');
    const sp=v.speaker!=null?v.speaker:v.speaker_name!=null?v.speaker_name:v.speaker_id!=null?v.speaker_id:v.name;
    if(t&&t.trim()&&(sp!=null||words||v.start!=null||v.start_time!=null)){
      let st=num(v.start!=null?v.start:v.start_time),en=num(v.end!=null?v.end:v.end_time);
      if(words&&words.length){const a=words[0]||{},z=words[words.length-1]||{};if(st==null)st=num(a.start!=null?a.start:a.start_time);if(en==null)en=num(z.end!=null?z.end:z.end_time)}
      U.push({sp:sp==null?'':String(sp),t:t.trim(),st,en});return}
    Object.keys(v).forEach(k=>walk(v[k]))
  };
  walk(x);
  if(!U.length)return{text:'',resp:null,span:0};
  const mx=Math.max(0,...U.map(u=>u.en||0)),k=mx>36000?1000:1;
  U.forEach(u=>{if(u.st!=null)u.st/=k;if(u.en!=null)u.en/=k});
  if(U.every(u=>u.st!=null))U.sort((a,b)=>a.st-b.st);
  const M=[];U.forEach(u=>{const l=M[M.length-1];if(l&&l.sp===u.sp){l.t+=' '+u.t;if(u.en!=null)l.en=u.en}else M.push({...u})});
  const gaps=[];for(let i=1;i<M.length;i++){const g=M[i].st-M[i-1].en;if(M[i].sp!==M[i-1].sp&&isFinite(g)&&g>=0&&g<=120)gaps.push(g)}
  const lab=sp=>sp===''?'Speaker':/^\d+$/.test(sp)?'Speaker '+sp:sp;
  return{text:M.map(u=>lab(u.sp)+': '+u.t).join('\n'),resp:gaps.length?Math.round(gaps.reduce((a,b)=>a+b,0)/gaps.length*10)/10:null,span:Math.max(0,...M.map(u=>u.en||0))}
}
app.post('/webhooks/meetingbaas',async(req,res)=>{
  if(req.query.secret!==E.WEBHOOK_SECRET)return res.sendStatus(401);
  res.sendStatus(200);
  (async()=>{let row;const T0=Date.now();try{
    const b=req.body||{},d=b.data||{},id=+((d.extra&&d.extra.interview_id)||(b.extra&&b.extra.interview_id))||0;
    row=(id&&await one('select id,status,events,hook_at from interviews where id=?',id))||(d.bot_id&&await one('select id,status,events,hook_at from interviews where bot_id=?',d.bot_id));
    if(!row)return;
    const evs=(()=>{try{return JSON.parse(row.events||'[]')}catch(e){return[]}})();evs.push({at:new Date().toISOString(),event:String(b.event||''),status:JSON.stringify(d.status||d.status_code||b.status||'').slice(0,80),keys:Object.keys(d).slice(0,30).join(',')});
    await run('update interviews set events=? where id=?',JSON.stringify(evs.slice(-40)),row.id);
    if(b.event==='bot.failed')return await run("update interviews set status='failed',error=? where id=?",'Meeting BaaS reported a failure: '+([d.error_code,d.error_message||(typeof d.error==='string'?d.error:''),d.message].filter(Boolean).join(' – ')||'no reason given'),row.id);
    const okY=t=>isFinite(t)&&new Date(t).getUTCFullYear()>2000&&new Date(t).getUTCFullYear()<2100,tsI=v=>{const t=v?Date.parse(v):NaN;return okY(t)?new Date(t).toISOString():null},unixIso=v=>{if(v==null||v==='')return null;let n=typeof v==='number'?v:(isFinite(+v)?+v:Date.parse(v));if(!isFinite(n))return null;if(n<1e11)n*=1000;return okY(n)?new Date(n).toISOString():null};
    if(b.event!=='bot.completed'){try{const code=String((d.status&&d.status.code)||d.status_code||''),at=tsI(d.status&&d.status.created_at)||new Date().toISOString();
      if(code==='in_call_recording')await run('update interviews set t_meet_start=coalesce(?,t_meet_start) where id=?',unixIso(d.status&&d.status.start_time)||at,row.id);
      if(code==='call_ended')await run("update interviews set status=case when status='bot_sent' then 'transcribing' else status end,t_meet_end=coalesce(t_meet_end,?) where id=?",at,row.id);
      if(code==='transcribing')await run("update interviews set status=case when status='bot_sent' then 'transcribing' else status end,t_tr_start=coalesce(?,t_tr_start),t_meet_end=coalesce(t_meet_end,?) where id=?",at,at,row.id);
      }catch(e){console.error('status event error:',e.message)}
      return}
    if(row.status==='analyzing'||row.status==='done')return;
    if(!(await all('update interviews set hook_at=now() where id=? and hook_at is null returning id',row.id)).length)return;
    await run("update interviews set status='transcribing',error=null,t_tr_start=coalesce(t_tr_start,now()),t_meet_start=coalesce(?,t_meet_start),t_meet_end=coalesce(?,t_meet_end) where id=?",tsI(d.joined_at||d.started_at||d.entered_at||d.recording_started_at),tsI(d.exited_at||d.ended_at||d.left_at||d.recording_ended_at),row.id);
    let text='',span=0,resp=null;
    if(typeof d.transcription==='string'&&/^https?:/.test(d.transcription)){const fr=await fetch(d.transcription);if(!fr.ok)throw new Error('Could not download transcript ('+fr.status+')');const raw=await fr.text();let t='';try{const pr=parseTranscript(JSON.parse(raw));t=pr.text;span=pr.span;resp=pr.resp}catch(e){}text=t||(raw.length>300?raw.slice(0,60000):'')}else text=toText(d.transcription);
    if(!String(text).trim())throw new Error('The bot left after '+Math.round(+(d.duration_seconds||d.duration||0))+' s without capturing any speech. It left because of its silence timer (SILENCE_TIMEOUT), its everyone-left timer (EVERYONE_LEFT_TIMEOUT), or because nobody spoke. Raise these in Render if the bot leaves too early, then deploy the bot again.');
    await run('update interviews set transcript=?,recording_url=?,duration_sec=? where id=?',text,d.mp4||null,(()=>{const ts=v=>v?Date.parse(v):NaN,rp=+(d.duration_seconds||d.duration||d.duration_sec)||((ts(d.exited_at||d.ended_at||d.left_at)-ts(d.joined_at||d.started_at||d.entered_at))/1000)||0;return Math.round(rp||span||0)})(),row.id);
    await run('update interviews set resp_sec=?,t_tr_end=now() where id=?',resp,row.id);
    analyze(row.id,T0);
  }catch(e){console.error(e);if(row)await run("update interviews set status='failed',error=? where id=?",'Webhook error: '+e.message,row.id)}})();
});

const PW=(E.ADMIN_PASSWORD||'').trim(),TOK=crypto.createHmac('sha256',PW||'unset').update('tiq').digest('hex');
const LOGIN=`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tuch Interview Intelligence</title><style>body{font:16px system-ui,sans-serif;background:#f2f5fa;display:grid;place-items:center;min-height:100vh;margin:0}form{background:#fff;padding:24px;border-radius:14px;width:min(92vw,360px);box-shadow:0 2px 8px #0002}h1{margin:0 0 12px;font-size:22px}input{width:100%;padding:12px;font-size:16px;border:1px solid #d0d5dd;border-radius:8px;box-sizing:border-box}button{width:100%;margin-top:12px;padding:12px;font-size:16px;background:#1556c9;color:#fff;border:0;border-radius:8px}label{display:block;margin-top:10px;font-size:14px}#e{color:#b42318;margin-top:8px}</style></head><body><form id="f"><h1>Tuch Interview Intelligence</h1>%%NOPW%%<input id="p" type="password" placeholder="Password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="Password"><label><input id="s" type="checkbox" style="width:auto"> Show password</label><button>Sign in</button><div id="e"></div></form><script>var p=document.getElementById('p'),e=document.getElementById('e');document.getElementById('s').onchange=function(){p.type=this.checked?'text':'password'};document.getElementById('f').onsubmit=function(x){x.preventDefault();fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:p.value})}).then(function(r){if(r.ok)location.href='/';else e.textContent='Wrong password. Check the value in Render and try again.'})}</script></body></html>`;
app.get(['/manifest.json','/sw.js','/icon-192.png','/icon-512.png'],async(req,res)=>res.sendFile(path.join(__dirname,req.path.slice(1))));
app.get('/login',async(req,res)=>res.type('html').send(LOGIN.replace('%%NOPW%%',PW?'':'<p style="color:#b42318">ADMIN_PASSWORD is not set on the server. Add it in Render, then redeploy.</p>')));
app.post('/login',async(req,res)=>{const p=String((req.body||{}).password||'').trim();if(PW&&p===PW){res.set('Set-Cookie','tiq='+TOK+'; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000'+(req.headers['x-forwarded-proto']==='https'?'; Secure':''));return res.json({ok:1})}res.status(401).json({error:'Wrong password'})});
app.use((req,res,next)=>{const c=(req.headers.cookie||'').split(/;\s*/).find(x=>x.startsWith('tiq='));if(c&&c.slice(4)===TOK)return next();if(req.path.startsWith('/api'))return res.status(401).json({error:'Please sign in'});res.redirect('/login')});




const ROUND_IV={1:'Santosh',2:'Peter',3:'Inigo',4:'Kannan',5:'Prasanna',6:'Shan',7:'Karthi'};
const roundIv=p=>{const m=/(\d+)\s*$/.exec(String(p||''));return m?ROUND_IV[+m[1]]||'':''};
async function assignRoundInterviewers(){try{await run("create table if not exists meta(k text primary key,v text)");if((await all("select v from meta where k='interviewers_v2'"))[0])return;
  for(const r of await all('select id,panel,interviewer from interviews order by id')){const nm=roundIv(r.panel);if(nm&&nm!==r.interviewer)await run('update interviews set interviewer=? where id=?',nm,r.id)}
  await run("insert into meta(k,v) values('interviewers_v2','done') on conflict(k) do nothing")}catch(e){console.error('assign round interviewers',e.message)}}
async function renameInterviewers(){try{await run("create table if not exists meta(k text primary key,v text)");if((await all("select v from meta where k='interviewers_v1'"))[0])return;
  const NAMES=['Santosh','Raghu','Kavin','Peter','Inigo'],map={};let n=0;
  for(const r of await all('select id,interviewer from interviews order by id')){const old=String(r.interviewer||'').trim();if(!old||NAMES.includes(old))continue;if(!map[old])map[old]=NAMES[n++%NAMES.length];await run('update interviews set interviewer=? where id=?',map[old],r.id)}
  await run("insert into meta(k,v) values('interviewers_v1','done') on conflict(k) do nothing")}catch(e){console.error('rename interviewers',e.message)}}
const normRound=p=>{const t=String(p||'').trim().replace(/\s+/g,' ');if(!t)return'Interview Round 1';const m=/^(?:interview\s*)?(?:panel|round)\s*([a-d]|\d+)$/i.exec(t);if(m){const k=m[1].toLowerCase();return'Interview Round '+(/\d/.test(k)?+k:'abcd'.indexOf(k)+1)}return t.toLowerCase().replace(/\b\w/g,c=>c.toUpperCase())};
const roundNo=n=>{const m=/^Interview Round (\d+)$/.exec(n);return m?+m[1]:null};
async function reconcileJobs(){await run("update jobs set status='Open',open=1 where status='Closed' and coalesce(positions,1)>(select count(*) from candidates c where c.job_id=jobs.id and c.stage in ('Offered','Joined'))");
  await run("update jobs set status='Closed',open=0 where status='Open' and coalesce(positions,1)<=(select count(*) from candidates c where c.job_id=jobs.id and c.stage in ('Offered','Joined'))")}
async function fixAll(){try{
  const rows=await all('select id,candidate_id,panel,status,created from interviews order by candidate_id,created,id');const used={};
  for(const r of rows){const n=normRound(r.panel);if(r.status==='failed'){if(n!==r.panel)await run('update interviews set panel=? where id=?',n,r.id);continue}
    const u=used[r.candidate_id]=used[r.candidate_id]||new Set();let f=n;
    if(u.has(f)){let k=(roundNo(n)||1)+1;while(u.has('Interview Round '+k))k++;f='Interview Round '+k}
    u.add(f);if(f!==r.panel)await run('update interviews set panel=? where id=?',f,r.id)}
  await reconcileJobs()}catch(e){console.error('fixAll',e.message)}}
const nextRoundFor=async(cid,want)=>{const rows=await all("select panel from interviews where candidate_id=? and status<>'failed'",cid),u=new Set(rows.map(r=>normRound(r.panel)));let f=normRound(want);if(u.has(f)){let k=(roundNo(f)||1)+1;while(u.has('Interview Round '+k))k++;f='Interview Round '+k}return f};
app.use('/api/state',async(req,res,next)=>{try{await reconcileJobs()}catch(e){}next()});
app.get('/api/state',async(_,res)=>res.json({comparisons:await all('select id,job_id,status,error,created,ids,result from comparisons order by id desc limit 30'),jobs:await all('select * from jobs'),candidates:await all('select * from candidates'),
  interviews:(await all('select id,candidate_id,meeting_url,scheduled_at,interviewer,bot_id,status,tech_stack,panel,resp_sec,hook_at,t_bot_sent,t_meet_start,t_meet_end,t_tr_start,t_tr_end,t_rp_start,t_rp_end,t_detail_end,events,feedback,coalesce(override_score,score) score,score auto_score,override_score,to_char(created at time zone \'UTC\',\'YYYY-MM-DD HH24:MI:SS\') created,recommendation,duration_sec,recording_url,error,length(transcript) tlen from interviews order by id desc')).map(i=>({...i,feedback:i.feedback?JSON.parse(i.feedback):null}))}));
app.get('/api/interviews/:id/transcript',async(req,res)=>res.json(await one('select transcript from interviews where id=?',req.params.id)||{}));
app.post('/api/jobs',async(req,res)=>{const{title,dept,location,tech_stack}=req.body;const pos=Math.max(1,Math.min(999,parseInt(req.body.positions)||1));if(!title)return res.status(400).json({error:'Title required'});await run("insert into jobs(title,dept,location,tech_stack,positions,status,open) values(?,?,?,?,?,'Open',1)",title,dept||'',location||'',String(tech_stack||'').slice(0,300),pos);res.json({ok:1})});
const filledOf=async jid=>((await all("select count(*)::int as n from candidates where job_id=? and stage in ('Offered','Joined')",jid))[0]||{n:0}).n;
app.post('/api/jobs/:id/status',async(req,res)=>{try{const id=+req.params.id,j=(await all('select id,title,positions,status from jobs where id=?',id))[0];if(!j)return res.status(404).json({error:'Job not found'});const st=req.body.status;
  if(st==='Closed')return res.status(400).json({error:'A job closes automatically once all its positions are marked Offered in the Candidates tab.'});
  if(st==='On hold'){if((j.status||'Open')!=='Open')return res.status(400).json({error:'Only an open job can be put on hold.'});
    await run("update jobs set status='On hold',open=0 where id=?",id);
    await run("update candidates set stage_prev=stage,stage='On hold' where job_id=? and stage not in ('Offered','Joined','Dropped','On hold')",id)}
  else if(st==='Cancelled'){if(j.status==='Cancelled')return res.json({ok:1});await run("update jobs set status='Cancelled',open=0 where id=?",id)}
  else if(st==='Open'){if((j.status||'Open')==='Open')return res.json({ok:1});
    if(await filledOf(id)>=(j.positions||1))return res.status(400).json({error:'All positions for this job are filled. Increase Number of positions first, then reopen.'});
    await run("update jobs set status='Open',open=1 where id=?",id);
    await run("update candidates set stage=coalesce(stage_prev,'Interview to be scheduled'),stage_prev=null where job_id=? and stage='On hold'",id)}
  else return res.status(400).json({error:'Unknown status'});
  res.json({ok:1})}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/jobs/:id/positions',async(req,res)=>{const id=+req.params.id;{const jj=(await all('select status from jobs where id=?',id))[0];if(jj&&(jj.status||'Open')!=='Open')return res.status(400).json({error:'Number of positions is locked while the job is not Open. Reopen the job to change it.'})}const n=Math.max(1,Math.min(999,parseInt(req.body.positions)||1));await run('update jobs set positions=? where id=?',n,id);let closed=null;
  try{const j=(await all('select title,status from jobs where id=?',id))[0];if(j&&j.status==='Open'&&await filledOf(id)>=n){await run("update jobs set status='Closed',open=0 where id=?",id);closed=j.title}}catch(e){}
  try{await reconcileJobs()}catch(e){}
  res.json({ok:1,closed})});
app.post('/api/jobs/:id/stack',async(req,res)=>{await run('update jobs set tech_stack=? where id=?',String(req.body.tech_stack||'').slice(0,300),req.params.id);res.json({ok:1})});
app.post('/api/jobs/:id/toggle',async(req,res)=>{await run('update jobs set open=1-open where id=?',req.params.id);res.json({ok:1})});
app.post('/api/candidates',async(req,res)=>{const{name,email,job_id}=req.body;if(!name)return res.status(400).json({error:'Name required'});const ex=req.body.experience===''||req.body.experience==null?null:Math.max(0,Math.min(60,parseFloat(req.body.experience)));await run('insert into candidates(name,email,job_id,experience) values(?,?,?,?)',name,email||'',job_id||null,Number.isFinite(ex)?ex:null);res.json({ok:1})});
app.post('/api/candidates/:id/experience',async(req,res)=>{const ex=req.body.experience===''||req.body.experience==null?null:Math.max(0,Math.min(60,parseFloat(req.body.experience)));await run('update candidates set experience=? where id=?',Number.isFinite(ex)?ex:null,req.params.id);res.json({ok:1})});
app.post('/api/candidates/:id/stage',async(req,res)=>{{const cj=(await all('select c.stage,j.status from candidates c left join jobs j on j.id=c.job_id where c.id=?',req.params.id))[0];if(cj&&cj.status==='On hold'&&cj.stage==='On hold')return res.status(400).json({error:'This job is on hold, so the candidate stage is frozen. Reopen the job to change it.'})}await run('update candidates set stage=? where id=?',req.body.stage,req.params.id);let closed=null;
  try{if(['Offered','Joined'].includes(req.body.stage)){const c=(await all('select job_id from candidates where id=?',req.params.id))[0];if(c&&c.job_id){const j=(await all('select id,title,positions,status from jobs where id=?',c.job_id))[0];const n=(await all("select count(*)::int as n from candidates where job_id=? and stage in ('Offered','Joined')",c.job_id))[0].n;if(j&&j.status==='Open'&&n>=(j.positions||1)){await run("update jobs set status='Closed',open=0 where id=?",j.id);closed=j.title}}}}catch(e){console.error('auto-close',e.message)}
  res.json({ok:1,closed})});
app.post('/api/interviews',async(req,res)=>{const b=req.body;if(!b.candidate_id||!/^https?:\/\//.test(b.meeting_url||''))return res.status(400).json({error:'Candidate and a valid meeting URL are required'});
  try{const cj=(await all('select j.id,j.title,j.positions,j.status from candidates c join jobs j on j.id=c.job_id where c.id=?',b.candidate_id))[0];if(cj){const f=await filledOf(cj.id);if(f>=(cj.positions||1))return res.status(400).json({error:'All '+(cj.positions||1)+' position(s) for “'+cj.title+'” are already offered, so no more interviews can be scheduled for this job.'});if((cj.status||'Open')!=='Open')return res.status(400).json({error:'“'+cj.title+'” is '+String(cj.status).toLowerCase()+', so interviews cannot be scheduled. Reopen the job first.'})}}catch(e){console.error('guard',e.message)}
await run('insert into interviews(candidate_id,meeting_url,scheduled_at,interviewer,tech_stack,panel) values(?,?,?,?,?,?)',b.candidate_id,b.meeting_url,b.scheduled_at||null,(String(b.interviewer||'').trim()||roundIv(await nextRoundFor(b.candidate_id,b.panel))),(String(b.tech_stack||'').trim()||((await one('select j.tech_stack from candidates c join jobs j on j.id=c.job_id where c.id=?',b.candidate_id))||{}).tech_stack||'').slice(0,300),(await nextRoundFor(b.candidate_id,b.panel)).slice(0,40));await run("update candidates set stage='Scheduled' where stage='Interview to be scheduled' and id=?",b.candidate_id);res.json({ok:1})});
app.post('/api/interviews/:id/reanalyze',async(req,res)=>{analyze(req.params.id);res.json({ok:1})});
app.post('/api/interviews/:id/panel',async(req,res)=>{await run('update interviews set panel=? where id=?',String(req.body.panel||'Interview Round 1').trim().slice(0,40)||'Interview Round 1',req.params.id);res.json({ok:1})});
app.post('/api/interviews/refresh-ai',async(req,res)=>{const ids=(await all("select id from interviews where status='done'"+(req.body&&req.body.all?'':" and feedback not like '%interview_quality%'")+' order by id')).map(r=>r.id);res.json({ok:1,count:ids.length});(async()=>{for(const id of ids)await analyze(id)})()});
app.post('/api/interviews/:id/duration',async(req,res)=>{const m=+req.body.minutes;await run('update interviews set duration_sec=? where id=?',m>0?Math.round(m*60):null,req.params.id);res.json({ok:1})});
const GCMP=obj({questions:arr(obj({topic:STR,question:STR,difficulty:INT,answers:arr(obj({candidate:STR,score:INT,rank:INT,summary:STR,note:STR}))})),verdict:STR});
const ccode=id=>'CND'+String(id).padStart(3,'0');
async function compareInputs(jobId){
  const rows=await all("select i.id,i.candidate_id,i.panel,i.feedback,c.name from interviews i join candidates c on c.id=i.candidate_id where c.job_id=? and i.status='done' and i.feedback is not null order by i.id",jobId),by={},ids=[];
  rows.forEach(r=>{let f;try{f=JSON.parse(r.feedback)}catch(e){return}const ar=(f.answer_review||[]).filter(q=>(!q.type||/technical|scenario/i.test(q.type))&&!/not applicable/i.test(q.verdict||''));if(!ar.length)return;ids.push(r.id);(by[r.candidate_id]=by[r.candidate_id]||{code:ccode(r.candidate_id),name:r.name,items:[]}).items.push(...ar.map(q=>({q:q.question,d:q.difficulty||null,a:q.candidate_answer,v:q.verdict,s:q.answer_style||null})))});
  return{by,ids:ids.join(',')}}
async function runCompare(id,jobId){
  try{
    const{by,ids}=await compareInputs(jobId),cands=Object.values(by);
    if(cands.length<2)throw new Error('Need at least two candidates with reviewed interviews for this job');
    const job=(await one('select title,tech_stack from jobs where id=?',jobId))||{};
    const data=cands.map(c=>`CANDIDATE ${c.code} (${c.name})\n`+c.items.slice(0,60).map((x,k)=>`${k+1}. Q: ${x.q} | Difficulty: ${x.d||'?'} | Answer: ${String(x.a||'').slice(0,400)} | Verdict: ${x.v} | Style: ${x.s||'?'}`).join('\n')).join('\n\n');
    const prompt=`You are an expert interview evaluator comparing candidates for the same job (${job.title||'job'}; tech stack: ${job.tech_stack||'not specified'}). Below are the questions the interviewers asked each candidate and a summary of each answer. Task: (1) Group questions that ask the same or substantially the same thing into one comparison question (give it a short topic, a canonical question and a difficulty 1-5); a question asked to only one candidate still gets its own entry. (2) For every comparison question, score each candidate who was asked it from 0 to 10 (accuracy about 60%, completeness about 25%, clarity and directness about 15%), give their rank among the candidates who answered it (1 = best, ties share a rank), a summary of what they said in at most 20 words, and a note in at most 15 words on what made it better or worse than the others. Use the candidate codes exactly as given. (3) verdict: 3-4 sentences on how the candidates compare. Judge only from the data.\n\n${data}`;
    const f=await gemini(prompt,GCMP,12000,1,150000);
    await run("update comparisons set status='done',result=?,ids=? where id=?",JSON.stringify(f),ids,id);
  }catch(e){await run("update comparisons set status='failed',error=? where id=?",e.message,id)}}
app.post('/api/compare',async(req,res)=>{
  const jobId=+req.body.job_id;if(!jobId)return res.status(400).json({error:'Choose a job'});
  const{by}=await compareInputs(jobId);if(Object.keys(by).length<2)return res.status(400).json({error:'Need at least two candidates with reviewed interviews for this job. Tap Re-run AI feedback on older interviews first.'});
  const r=await all('insert into comparisons(job_id) values(?) returning id',jobId);runCompare(r[0].id,jobId);res.json({id:r[0].id})});
app.post('/api/interviews/:id/sc',async(req,res)=>{const r=(await all('select feedback from interviews where id=?',req.params.id))[0];if(!r||!r.feedback)return res.status(404).json({error:'No report yet'});let f;try{f=JSON.parse(r.feedback)}catch(e){return res.status(400).json({error:'Report unreadable'})}
  const cl=a=>(Array.isArray(a)?a:String(a||'').split('\n')).map(x=>String(x).trim().slice(0,300)).filter(Boolean).slice(0,12);
  if(req.body.reset){if(f.sc_overridden){f.strengths=f.ai_strengths||f.strengths;f.concerns=f.ai_concerns||f.concerns}delete f.sc_overridden;delete f.ai_strengths;delete f.ai_concerns}
  else{if(!f.sc_overridden){f.ai_strengths=f.strengths||[];f.ai_concerns=f.concerns||[]}f.strengths=cl(req.body.strengths);f.concerns=cl(req.body.concerns);f.sc_overridden=true}
  await run('update interviews set feedback=? where id=?',JSON.stringify(f),req.params.id);res.json({ok:1})});
app.post('/api/interviews/:id/override',async(req,res)=>{const v=req.body.score;await run('update interviews set override_score=? where id=?',v===null||v===''||v===undefined?null:Math.max(0,Math.min(100,Math.round(+v))),req.params.id);res.json({ok:1})});
const tcfg=()=>({bot_detection:null,everyone_left_timeout:+E.EVERYONE_LEFT_TIMEOUT||15,grace_period:0,max_recording_duration:+E.MAX_RECORDING_SECONDS||null,no_one_joined_timeout:600,silence_timeout:+E.SILENCE_TIMEOUT||300,waiting_room_timeout:600});
async function mbCreate(i,withTimeout,withSecret){const body={meeting_url:i.meeting_url,bot_name:E.BOT_NAME||'Tuch Notetaker',transcription_enabled:true,transcription_config:{provider:(E.STT_PROVIDER||'gladia').toLowerCase(),api_key:null,custom_params:null},callback_enabled:true,callback_config:{url:`${E.PUBLIC_URL||E.RENDER_EXTERNAL_URL}/webhooks/meetingbaas?secret=${E.WEBHOOK_SECRET}`,method:'POST',...(withSecret===false?{}:{secret:E.WEBHOOK_SECRET})},extra:{interview_id:i.id}};if(withTimeout)body.timeout_config=tcfg();const r=await fetch('https://api.meetingbaas.com/v2/bots',{method:'POST',headers:{'x-meeting-baas-api-key':E.MEETING_BAAS_API_KEY,'Content-Type':'application/json'},body:JSON.stringify(body)});const j=await r.json().catch(()=>({}));return{r,j}}
app.post('/api/interviews/:id/leave',async(req,res)=>{const i=await one('select bot_id from interviews where id=?',req.params.id);if(!i||!i.bot_id)return res.status(404).json({error:'This interview has no bot to stop'});const r=await fetch(`https://api.meetingbaas.com/v2/bots/${i.bot_id}/leave`,{method:'POST',headers:{'x-meeting-baas-api-key':E.MEETING_BAAS_API_KEY}});const j=await r.json().catch(()=>({}));if(!r.ok)return res.status(502).json({error:(j.message||j.error||'Could not stop the bot')+' ('+r.status+')'});await run('update interviews set t_meet_end=coalesce(t_meet_end,now()) where id=?',req.params.id);res.json({ok:1})});
app.post('/api/interviews/:id/bot',async(req,res)=>{
  const i=await one('select * from interviews where id=?',req.params.id);if(!i)return res.sendStatus(404);
  try{
    let ok=null,firstErr=null;
    for(const [t,sc] of [[true,true],[false,true],[false,false]]){const x=await mbCreate(i,t,sc),bid=(x.j.data&&x.j.data.bot_id)||x.j.bot_id;if(x.r.ok&&bid){ok=bid;break}if(!firstErr)firstErr=x.j;if(![400,422].includes(x.r.status))break}
    if(!ok)throw new Error(JSON.stringify(firstErr||{}).slice(0,300));
    await run("update interviews set bot_id=?,status='bot_sent',error=null where id=?",ok,i.id);
    try{await run("update interviews set t_bot_sent=now(),t_meet_start=null,t_meet_end=null,t_tr_start=null,t_tr_end=null,t_rp_start=null,t_rp_end=null,t_detail_end=null,hook_at=null,events=null where id=?",i.id)}catch(e){console.error('timestamp reset failed:',e.message)}
    res.json({ok:1});
  }catch(e){await run("update interviews set status='failed',error=? where id=?",'Could not send the bot: '+e.message,i.id);res.status(502).json({error:e.message})}
});
app.get(['/','/index.html'],async(req,res)=>res.sendFile(path.join(__dirname,'index.html')));
app.listen(E.PORT||3000,()=>console.log('Tuch Interview Intelligence running on port '+(E.PORT||3000)));
