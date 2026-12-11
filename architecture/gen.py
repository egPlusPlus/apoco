import os
HERE = os.path.dirname(os.path.abspath(__file__))
import html
E = html.escape

# ---------------- diagrams
def box(x,y,w,h,title,sub='',accent=False,fill='none'):
    s = f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="{fill}" stroke="{"var(--accent)" if accent else "currentColor"}" stroke-width="{2 if accent else 1.2}"/>'
    cy = y + (h/2 - 2 if sub else h/2 + 5)
    s += f'<text x="{x+w/2}" y="{cy}" text-anchor="middle" font-size="13" font-weight="600" fill="currentColor">{E(title)}</text>'
    if sub: s += f'<text x="{x+w/2}" y="{y+h/2+14}" text-anchor="middle" font-size="11" fill="currentColor" opacity=".7">{E(sub)}</text>'
    return s
def arrow(x1,y1,x2,y2,label='',dash=False,accent=False,ly=None):
    c = 'var(--accent)' if accent else 'currentColor'
    da = 'stroke-dasharray="5 4"' if dash else ''
    s = f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{c}" stroke-width="1.3" {da} marker-end="url(#{"aa" if accent else "a"})"/>'
    if label:
        s += f'<text x="{(x1+x2)/2}" y="{ly if ly else min(y1,y2)-7}" text-anchor="middle" font-size="12" fill="{c}">{E(label)}</text>'
    return s
DEFS = '<defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker><marker id="aa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--accent)"/></marker></defs>'

ov = [DEFS]
ov.append('<rect x="20" y="40" width="220" height="420" rx="14" fill="var(--panel)" stroke="currentColor" stroke-width="1.2"/>')
ov.append('<text x="36" y="68" font-size="14" font-weight="700" fill="currentColor">Renderer · Next.js UI</text><text x="36" y="87" font-size="11" fill="currentColor" opacity=".7">sandboxed: no Node, no key, no network</text>')
for i,(t,sub) in enumerate([('Screens','course, graph, notes'),('Composer','text · image · mic'),('Streaming reply','markdown, Stop'),('Mic + audio','PCM in, PCM out')]):
    y = 110 + i*65
    ov.append(box(40,y,180,48,t,sub,fill='var(--bg)'))
    ov.append(f'<line x1="220" y1="{y+24}" x2="262" y2="{y+24}" stroke="currentColor" stroke-width="1.2"/>')
ov.append('<rect x="262" y="40" width="56" height="420" rx="10" fill="var(--sky-soft)" stroke="var(--sky)" stroke-width="1.2"/>')
ov.append('<text transform="translate(295 250) rotate(-90)" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">preload · contextBridge · typed IPC</text>')
ov.append(arrow(318,215,350,215)); ov.append(arrow(350,285,318,285))
ov.append('<rect x="350" y="40" width="360" height="420" rx="14" fill="var(--panel)" stroke="currentColor" stroke-width="1.2"/>')
ov.append('<text x="366" y="68" font-size="14" font-weight="700" fill="currentColor">Main process · Node</text><text x="366" y="87" font-size="11" fill="currentColor" opacity=".7">the only place the key and the network live</text>')
mains = [('Key vault','safeStorage · key held in memory',True,'macOS Keychain','wraps key'),
         ('Claude client','@anthropic-ai/sdk · streaming',False,'api.anthropic.com','HTTPS'),
         ('Orchestrator','router → agents → grader',False,None,''),
         ('Store','better-sqlite3 · FTS5 · WAL',False,'tutor.db + attachments','reads/writes'),
         ('Voice manager','VAD · whisper.cpp · piper',False,'whisper.cpp · piper','spawns'),
         ('Importer','watches your notes folder',False,'Notes folder','read-only')]
ov.append('<rect x="752" y="40" width="216" height="420" rx="14" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="4 4" opacity=".6"/>')
ov.append('<text x="768" y="68" font-size="14" font-weight="700" fill="currentColor">Your Mac &amp; the internet</text>')
for i,(t,sub,acc,right,lab) in enumerate(mains):
    y = 105 + i*58
    ov.append(box(370,y,320,48,t,sub,accent=acc,fill='var(--bg)'))
    if right:
        ov.append(box(768,y,184,48,right,fill='var(--bg)',accent=acc))
        ov.append(arrow(690,y+24,766,y+24,lab,accent=acc))
OVERVIEW = f'<svg viewBox="0 0 980 480" role="img" aria-label="The renderer talks only to the main process over typed IPC; the main process alone holds the key, calls Claude, writes SQLite and runs the voice models.">{"".join(ov)}</svg>'

# sequence
L = {'R':110,'O':380,'S':620,'C':860}
sq = [DEFS]
for k,n in [('R','Renderer'),('O','Orchestrator'),('S','SQLite'),('C','Claude API')]:
    x = L[k]; sq.append(box(x-80,16,160,38,n,fill='var(--panel)'))
    sq.append(f'<line x1="{x}" y1="54" x2="{x}" y2="540" stroke="currentColor" stroke-dasharray="3 5" opacity=".45"/>')
steps = [(88,'R','O','session:send · text + image'),(122,'O','S','insert user message'),(158,'O','C','Router · effort low'),
 (190,'C','O','route: answer · probe · continue-case',1),(226,'O','S','load case, claims, evidence'),(258,'S','O','context',1),
 (294,'O','C','Tutor · streaming, cached prefix'),(326,'C','O','text deltas',1),(356,'O','R','turn:delta events'),
 (392,'O','S','save reply + agent_run'),(428,'O','C','Grader · structured output, async'),(460,'C','O','claim results',1),
 (496,'O','S','append evidence'),(530,'O','R','evidence:updated')]
for st in steps:
    y,a,b,lab = st[:4]; d = len(st)>4
    x1,x2 = L[a],L[b]; off = 4 if x2>x1 else -4
    sq.append(arrow(x1+off,y,x2-off,y,lab,dash=d,accent=(lab.startswith('Tutor'))))
SEQ = f'<svg viewBox="0 0 980 550" role="img" aria-label="One text turn: the orchestrator routes the message, builds context from SQLite, streams the tutor reply to the renderer, then grades the turn in the background and appends evidence.">{"".join(sq)}</svg>'

# voice
vc = [DEFS]
vc.append('<text x="20" y="28" font-size="13" font-weight="700" fill="currentColor">Listening</text><text x="20" y="148" font-size="13" font-weight="700" fill="currentColor">Speaking</text>')
r1 = [('Mic','getUserMedia'),('AudioWorklet','16 kHz mono PCM'),('VAD','800 ms of silence'),('whisper.cpp','ggml model · Metal'),('Composer','text you can edit'),('Send','same path as typing')]
r2 = [('Tutor deltas','from the stream'),('Splitter','sentences, no markdown'),('piper','your .onnx voice'),('PCM frames','22.05 kHz'),('Audio queue','AudioContext'),('Speaker','')]
for row,(items,y) in enumerate([(r1,40),(r2,160)]):
    for i,(t,s) in enumerate(items):
        x = 20+i*164
        vc.append(box(x,y,130,56,t,s,fill='var(--panel)',accent=(t in('whisper.cpp','piper'))))
        if i<5: vc.append(arrow(x+130,y+28,x+162,y+28))
vc.append('<path d="M413 96 C413 132 741 124 741 158" fill="none" stroke="var(--accent)" stroke-width="1.3" stroke-dasharray="5 4" marker-end="url(#aa)"/>')
vc.append('<text x="577" y="117" text-anchor="middle" font-size="12" fill="var(--accent)">you start talking: playback stops</text>')
VOICE = f'<svg viewBox="0 0 980 230" role="img" aria-label="Voice runs locally: speech is cut at a pause, transcribed by whisper.cpp into the composer, and tutor replies are split into sentences and spoken by piper; speaking over the tutor stops playback.">{"".join(vc)}</svg>'

# ---------------- tables
def table(head, rows, cls='stack', num=()):
    h = ''.join(f'<th>{E(c)}</th>' for c in head)
    b = ''.join('<tr>' + ''.join(f'<td>{c}</td>' for c in r) + '</tr>' for r in rows)
    return f'<table class="{cls}"><thead><tr>{h}</tr></thead><tbody>{b}</tbody></table>'
C = lambda s: f'<code>{E(s)}</code>'

SCHEMA = [
 ('Knowledge graph', 'One graph shared by every course: where an idea came from, what it claims, and what the verifier thinks of it.', [
  ('sources','A note file, PDF, web page, or a reference the Scout suggested.',[
    ('id','TEXT PK','ULID'),('kind','TEXT','note · pdf · url · suggested'),('title','TEXT',''),('path','TEXT NULL','file inside your notes folder'),
    ('url','TEXT NULL',''),('sha256','TEXT','the file’s current hash; a change queues it for extraction again'),('status','TEXT','approved · pending · rejected. Suggested references start pending'),('added_at','INTEGER','unix ms')]),
  ('extraction_queue','A note’s bytes waiting for the extractor. A source is queued when it is new or its hash changes. While a key exists, queued notes are extracted one at a time, oldest first; what the extractor returns is written in one transaction with the delete of this row. A failure keeps the row. Being offline, busy, rate-limited or refused for the account (403, or a 400 the next note gets too, such as billing_error) pauses extraction (1 min, doubling to 30 min, or as long as retry-after asks, up to 1 h; saving a key ends a pause the account caused) without using a try. PDFs stay queued for now.',[
    ('source_id','TEXT PK → sources','kept if the file is deleted, so a file put back unread still waits'),('sha256','TEXT','the hash to extract'),('queued_at','INTEGER','unix ms'),
    ('tries','INTEGER','failures of this note’s own (reply cut off, refused or unusable; a 400 only this note gets; too large; not saved) on this hash; at most 2, then it waits for the file to change. 0 again for a new hash'),('retry_at','INTEGER NULL','unix ms before which the second try may not start (10 min)'),
    ('failure','TEXT NULL','why it was given up on: too-large · cut-off · refused · unusable-reply · rejected · not-saved. The Notes screen counts these as couldn’t be read, each with its reason')]),
  ('passages','A section of a source. Claims cite passages, not whole files. Code, not the extractor, splits a note at its Markdown headings into passages of at most 4,000 characters, cutting long sections at a blank line, a line end or a space, so the same text always gives the same passages.',[
    ('id','TEXT PK',''),('source_id','TEXT FK → sources',''),('heading','TEXT','the heading path, “07 Caching › Eviction”'),('ord','INTEGER','order within the source; unique among its current passages'),('text','TEXT','also indexed in passages_fts (FTS5); search quotes each word, so typed text is never FTS syntax'),
    ('start_offset, end_offset','INTEGER','where the text sits in the note, in UTF-16 code units'),('superseded_at','INTEGER NULL','set when the note is split again but a claim or finding still cites this passage, which is kept for it')]),
  ('concepts','An idea: “cache-aside”, “consistent hashing”.',[
    ('id','TEXT PK',''),('name','TEXT UNIQUE',''),('summary','TEXT',''),('status','TEXT','verified · unverified. Unverified shows dashed and can’t be ringed'),('origin','TEXT','notes · explore')]),
  ('claims','One checkable statement about a concept, with its hidden rubric.',[
    ('id','TEXT PK',''),('concept_id','TEXT FK → concepts',''),('text','TEXT','what the learner sees after the fact'),
    ('rubric','TEXT','what a solid answer must contain. Sent to the tutor and grader, never to the renderer'),('status','TEXT','active · disputed · dismissed'),('agent_run_id','TEXT FK','which extraction made it')]),
  ('claim_passages','The citation: which passages back a claim.',[('claim_id','TEXT FK','PK with passage_id'),('passage_id','TEXT FK','')]),
  ('concept_edges','How ideas relate.',[('from_id','TEXT FK',''),('to_id','TEXT FK',''),('kind','TEXT','prereq · related · contrast')]),
  ('findings','What the verifier flagged in your notes.',[
    ('id','TEXT PK',''),('kind','TEXT','dispute · orphan · gap · conflict'),('claim_id','TEXT NULL',''),('passage_id','TEXT NULL',''),
    ('detail','TEXT','the verifier’s case'),('status','TEXT','open · accepted · dismissed. Dismissed stay visible'),('resolved_at','INTEGER NULL','')]),
  ('finding_messages','The chat where you argue a disputed note.',[('id','TEXT PK',''),('finding_id','TEXT FK',''),('role','TEXT','user · verifier'),('text','TEXT',''),('created_at','INTEGER','')]),
 ]),
 ('Courses', 'A course is problems in a prerequisite graph; each problem is several small cases about a made-up app.', [
  ('courses','',[('id','TEXT PK',''),('title','TEXT',''),('intensity','TEXT','sharp · exploring'),('source_mode','TEXT','notes · explore'),
    ('outline_locked','INTEGER','0/1. Required before an explore course can switch to sharp'),('created_at','INTEGER',''),('archived_at','INTEGER NULL','')]),
  ('course_sources','Which sources feed a course.',[('course_id','TEXT FK',''),('source_id','TEXT FK','')]),
  ('problems','',[('id','TEXT PK',''),('course_id','TEXT FK',''),('n','INTEGER','problem number'),('title','TEXT','“Reads are still too slow”'),
    ('kind','TEXT','problem · mock'),('gx, gy','REAL','position in the course graph')]),
  ('problem_prereqs','Edges of the course graph.',[('problem_id','TEXT FK',''),('requires_id','TEXT FK','')]),
  ('cases','One symptom-first scenario.',[('id','TEXT PK',''),('problem_id','TEXT FK',''),('n','INTEGER','case 1 of 4'),('title','TEXT',''),
    ('setup','TEXT','the app'),('symptom','TEXT','what is going wrong'),('root_cause','TEXT','hidden from the renderer'),('red_herring','TEXT NULL','never on a first meeting with an idea'),('status','TEXT','draft · ready')]),
  ('case_concepts','What a case is really about.',[('case_id','TEXT FK',''),('concept_id','TEXT FK',''),('role','TEXT','target · background · culprit')]),
 ]),
 ('Learning', 'What happened in sessions. Evidence is the only record of what you know; everything else is computed from it.', [
  ('sessions','',[('id','TEXT PK',''),('kind','TEXT','ask · case · review · quiz · mock · dispute'),('course_id','TEXT NULL',''),('case_id','TEXT NULL',''),
    ('origin_text','TEXT','the question pinned at the top'),('origin_attachment_id','TEXT NULL',''),('status','TEXT','open · done · abandoned'),
    ('summary','TEXT NULL','compacted history'),('summary_upto','TEXT NULL','last message the summary covers'),('draft','TEXT','unsent composer text'),('updated_at','INTEGER','')]),
  ('messages','',[('id','TEXT PK',''),('session_id','TEXT FK',''),('role','TEXT','user · tutor'),('text','TEXT','what you see'),
    ('content_json','TEXT NULL','Claude’s raw content blocks, replayed unchanged'),('attachment_id','TEXT NULL',''),('via','TEXT','typed · voice'),
    ('interrupted','INTEGER','1 if you pressed Stop'),('agent_run_id','TEXT NULL',''),('created_at','INTEGER','')]),
  ('attachments','Images you pasted or dropped.',[('id','TEXT PK',''),('sha256','TEXT UNIQUE','dedupes'),('mime','TEXT','png · jpeg · webp · gif'),('path','TEXT','attachments/&lt;sha&gt;.&lt;ext&gt;'),('bytes','INTEGER','')]),
  ('evidence','Append-only. Triggers reject UPDATE and DELETE.',[('id','TEXT PK',''),('claim_id','TEXT FK',''),('session_id','TEXT FK',''),('message_id','TEXT FK','the turn that showed it'),
    ('kind','TEXT','explained · applied · recalled · quiz'),('result','TEXT','solid · partial · miss'),('hinted','INTEGER','1 if the tutor had to show evidence first'),
    ('note','TEXT','the grader’s reason'),('agent_run_id','TEXT FK',''),('created_at','INTEGER','')]),
  ('review_queue','A cache rebuilt from evidence, never edited by hand.',[('claim_id','TEXT PK',''),('due_at','INTEGER',''),('interval_days','REAL',''),('last_result','TEXT','')]),
 ]),
 ('App', 'Settings and bookkeeping. Nothing here is secret.', [
  ('settings','Key–value, non-secret only.',[('key','TEXT PK','builder_mode, theme, voice_on, key_last4, notes_folder…'),('value','TEXT','JSON')]),
  ('voice_models','',[('id','TEXT PK',''),('kind','TEXT','whisper · piper'),('path','TEXT','where the file lives on your Mac'),('sha256','TEXT','re-checked at launch'),
    ('sample_rate','INTEGER','piper: from the .onnx.json'),('added_at','INTEGER','')]),
  ('agent_runs','One row per Claude call. No prompt text, no headers, no key.',[('id','TEXT PK',''),('agent','TEXT',''),('model','TEXT',''),('effort','TEXT',''),
    ('session_id','TEXT NULL',''),('prompt_version','INTEGER',''),('input_tokens, output_tokens','INTEGER',''),('cache_read, cache_write','INTEGER','to check caching works'),
    ('stop_reason','TEXT','end_turn · max_tokens · refusal'),('error','TEXT NULL','SDK error class'),('latency_ms','INTEGER',''),('created_at','INTEGER','')]),
  ('prompt_versions','Agent prompts you can edit in builder mode. Append-only: every save is a new version, and triggers reject UPDATE and DELETE.',[('agent','TEXT','PK with version'),('version','INTEGER',''),('system_text','TEXT',''),('created_at','INTEGER','')]),
 ]),
]
ntables = sum(len(g[2]) for g in SCHEMA)
schema_html = ''
for gname, gdesc, tabs in SCHEMA:
    schema_html += f'<h3>{E(gname)}</h3><p class="lede">{E(gdesc)}</p><div class="tgrid">'
    for tname, tdesc, cols in tabs:
        rows = [(C(c), f'<span class="ty">{E(t)}</span>', n) for c,t,n in cols]
        schema_html += f'<article class="tcard"><h4>{C(tname)}</h4>' + (f'<p>{E(tdesc)}</p>' if tdesc else '') + table(['Column','Type','Notes'], rows) + '</article>'
    schema_html += '</div>'

AGENTS = [
 ('Router','Each message you send, before the tutor','Picks how the tutor replies: answer a direct question briefly, probe where your understanding ends first, or continue the case','low','JSON {route} (output_config.format)'),
 ('Tutor','Every turn','Asks the next Socratic question; never gives the answer, never multiple choice','medium','Streamed text'),
 ('Grader','After each tutor turn, in the background','Scores the claims the turn touched against their rubrics','high','JSON: claim, result, hinted, note'),
 ('Extractor','A note file is added or changes','Turns the note’s passages (split by code) into concepts, claims and rubrics that cite them. Extracting a note again deletes its earlier claims, except those with evidence or a finding, which are dismissed and keep the passages they cite','high','JSON'),
 ('Verifier','After extraction, and in dispute chats','Checks claims against the passages; flags disputes, orphans, gaps','high','JSON findings, then text in chats'),
 ('Planner','A course is created or its outline changes','Lays out problems and their prerequisite graph','high','JSON'),
 ('Case writer','A problem is first opened','Writes its cases: app, symptom, culprit, red herring','high','JSON'),
 ('Quiz writer','A quiz or review starts','Writes fresh questions for due claims','medium','JSON'),
 ('Scout','Explore-first courses','Suggests references for you to approve (web search tool)','medium','JSON suggestions'),
 ('Compactor','A session passes ~60K tokens','Summarizes older turns into sessions.summary','low','Text'),
]

KEYSTEPS = [
 ('Enter','You paste the key into a password field in Settings and press Save. The renderer sends it once over <code>key:set</code> and clears the field.'),
 ('Check','Main trims it and checks the <code>sk-ant-</code> prefix, then calls <code>models.list()</code> with it. That costs no tokens. Only a 200 goes on; a 401 says “key rejected”, no network says “couldn’t reach Anthropic, nothing saved”.'),
 ('Store','<code>safeStorage.encryptString</code> encrypts it with a key macOS keeps in your Keychain. The ciphertext goes to <code>secrets/anthropic.key</code> (mode 0600). If <code>isEncryptionAvailable()</code> is false the app refuses to save. There is no plaintext fallback.'),
 ('Use','At launch, main decrypts it into a private variable inside the Claude client module and passes it as <code>apiKey</code> explicitly, so the SDK never picks up an environment variable or an <code>ant</code> profile instead. The renderer only ever learns <code>{state, last4}</code>.'),
 ('Fail','A 401 mid-session flips the state to <em>invalid</em>: the turn you were sending stays as a draft, and every screen except Settings shows the gate until you save a working key.'),
 ('Remove','Confirm, then main cancels in-flight requests, deletes the file, drops the variable and sets <em>missing</em>. Your courses, notes and evidence stay.'),
]
KEYRULES = [
 ('Renderer','Never sees the key after Save. Has no Node, no <code>fetch</code> to other hosts (CSP <code>connect-src \'self\'</code>), and only the IPC channels below.'),
 ('Network','Only main makes requests, and only to <code>api.anthropic.com</code>. <code>baseURL</code> is fixed in code, and requests to other hosts from any window are blocked.'),
 ('Logs','The logger replaces anything matching <code>sk-ant-[\\w-]+</code>. SDK debug logging is off. <code>agent_runs</code> stores token counts, never headers or prompts.'),
 ('Storage','The key is not in <code>tutor.db</code>, backups, exports or crash reports. Export copies the database and attachments, never <code>secrets/</code>.'),
 ('Electron','<code>contextIsolation</code>, <code>sandbox</code> and <code>webSecurity</code> on, <code>nodeIntegration</code> off, no <code>remote</code>, and new windows and navigation away from the app are denied.'),
 ('Billing','Usage goes to your Anthropic account. Settings shows this month’s tokens from <code>agent_runs</code>.'),
]
ERRORS = [
 (C('AuthenticationError')+' 401','Key revoked or wrong','State becomes invalid; the gate appears; the draft is kept'),
 (C('PermissionDeniedError')+' 403','Key can’t use the model','Message in Settings naming the model'),
 (C('RateLimitError')+' 429','Too many requests','The SDK retries twice; then “Busy, trying again in N s” from retry-after'),
 (C('InternalServerError')+' 5xx / 529','Anthropic overloaded or down','Back off and retry; the reply box keeps your text'),
 (C('APIConnectionError'),'Offline','Banner; you can still browse courses and notes'),
 (C('stop_reason: refusal'),'A safety classifier declined','Requests send fallbacks: "default", so most reroute; otherwise a neutral message'),
 (C('stop_reason: max_tokens'),'Reply hit its cap','Continue the reply in a follow-up request'),
]
IPC = [
 ('key:status','invoke','→ {state: ok · missing · invalid, last4}'),('key:set','invoke','key text → ok or error. The only time the key crosses IPC'),
 ('key:test · key:remove','invoke','→ ok or error'),('session:create','invoke','{kind, courseId?, caseId?, originText, attachmentId?} → session'),
 ('session:draft','invoke','{sessionId, draft} → {saved}. The composer’s unsent text, saved when typing pauses'),('session:draft-now','sendSync','{sessionId, draft} → {saved}. The same save while the window unloads, so it lands before quitting'),
 ('session:send','invoke','{sessionId, text, attachmentId?, via} → turnId'),('session:stop','invoke','{turnId}. Aborts the stream; the partial reply is kept'),
 ('turn:delta · turn:done · turn:error','event','{turnId, text} · {messageId} · {kind, retryAfter?}'),('evidence:updated','event','{claimIds}. Screens re-query strength'),
 ('attachment:add','invoke','image bytes → attachmentId (resized to ≤ 1568 px)'),('voice:model:add','invoke','{kind, path} → model or error'),
 ('voice:pcm','send','16 kHz PCM frames while listening'),('voice:transcript','event','{text, final}'),('tts:audio','event','{turnId, seq, pcm}'),
 ('query:*','invoke','read-only screen queries: session, questions (open asks), course, graph, notes, review'),
]
DISK = [
 ('tutor.db, tutor.db-wal','Everything in the schema below'),('secrets/anthropic.key','The encrypted key, mode 0600'),
 ('attachments/','Images, named by their SHA-256'),('logs/main.log','Rotated, with the key redacted'),
 ('chromium/','Electron’s profile (caches, web storage) and the lock that allows one running app per folder'),
 ('Your notes folder','Watched (fs.watch, recursive), read-only. The app never writes to it'),('Your model files','Referenced by path; the app checks their hash at launch'),
]

page = open(os.path.join(HERE,'tpl.html')).read()
for k,v in {'%%OVERVIEW%%':OVERVIEW,'%%SEQ%%':SEQ,'%%VOICE%%':VOICE,'%%SCHEMA%%':schema_html,'%%NTABLES%%':str(ntables),
  '%%AGENTS%%':table(['Agent','Runs when','Job','Effort','Returns'],[(f'<strong>{E(a)}</strong>',E(b),E(c),E(d),E(e)) for a,b,c,d,e in AGENTS]),
  '%%KEYSTEPS%%':''.join(f'<li><strong>{E(a)}</strong><span>{b}</span></li>' for a,b in KEYSTEPS),
  '%%KEYRULES%%':table(['Where','Rule'],[(f'<strong>{E(a)}</strong>',b) for a,b in KEYRULES]),
  '%%ERRORS%%':table(['What comes back','Means','The app does'],[(a,E(b),E(c)) for a,b,c in ERRORS]),
  '%%IPC%%':table(['Channel','Kind','Payload'],[(C(a),E(b),E(c)) for a,b,c in IPC]),
  '%%DISK%%':table(['Path','Holds'],[(C(a) if '/' in a or '.' in a else E(a),E(b)) for a,b in DISK]),
}.items(): page = page.replace(k,v)
open(os.path.join(HERE,'index.html'),'w').write(page)
print('tables', ntables, len(page))
