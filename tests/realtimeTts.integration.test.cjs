/** Actual review & podcast routes, SDK HTTP + WS on loopback, synthetic storage/auth/transcription. */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {WebSocketServer}=require('ws');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {spawnSync}=require('node:child_process');
const Fastify=require('fastify');
const multipart=require('@fastify/multipart');
const pcm=Buffer.alloc(12000);
for(let i=0;i<pcm.length/2;i++)pcm.writeInt16LE(Math.round(1200*Math.sin(2*Math.PI*440*i/24000)),i*2);
const script={segments:[{id:'1',topic:'The mole',examples:['Counting particles'],dialogue:[
  {speaker:'Host A',text:'Let us count particles.'},{speaker:'Host B',text:'Great idea.'}
]}]};
const callIn={acknowledgment:'Welcome!',questionProcessing:'You asked about moles.',answer:'A mole is a counting unit.',transition:'Back to the example.'};
function fakeModule(path,exports){const filename=require.resolve(path);require.cache[filename]={id:filename,filename,loaded:true,exports}}
function assertMp3(buffer){
  assert.ok(Buffer.isBuffer(buffer)&&buffer.length>100);
  assert.equal(buffer[0],0xff);assert.equal(buffer[1]&0xe0,0xe0);
  const result=spawnSync('ffmpeg',['-v','error','-f','mp3','-i','pipe:0','-f','s16le','pipe:1'],{input:buffer});
  if(result.error?.code!=='ENOENT'){assert.equal(result.status,0,result.stderr?.toString());assert.ok(result.stdout.length>=pcm.length)}
}
async function poll(fn){for(let i=0;i<100;i++){const x=await fn();if(x.statusCode!==404)return x;await delay(20)}throw Error('audio did not arrive')}

test('actual API entry points preserve MP3 handoff, ownership, fallback and podcast storage on a loopback Realtime provider',async t=>{
  const requests=[],uploads=[],writes=[],objects=new Map(),socketErrors=[];
  let fallbackCount=0;
  let reviewFeedback='A correct study explanation.';
  let fallbackAudio;
  let failPodcast=false;
  const provider=http.createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(req.url,'/v1/chat/completions');
      assert.equal(req.headers.authorization,'Bearer integration-fixture-only');
      const user=body.messages.at(-1).content;
      let content;
      if(body.response_format?.json_schema?.name==='reviewAssessment')content=JSON.stringify({score:100,feedbackMessage:reviewFeedback});
      else if(user.startsWith('Convert this study material'))content=JSON.stringify(script);
      else if(user.includes('A LISTENER IS CALLING IN'))content=JSON.stringify(callIn);
      else throw Error('unexpected HTTP completion');
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:body.model,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content,refusal:null}}]}));
    }catch(e){socketErrors.push(e);res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:e.message}}))}
  });
  const wss=new WebSocketServer({server:provider});
  wss.on('connection',(ws,req)=>{
    let voice;
    ws.on('message',raw=>{
      try{
        assert.equal(req.url,'/v1/realtime?model=gpt-realtime-2.1-mini');
        assert.equal(req.headers.authorization,'Bearer integration-fixture-only');
        const event=JSON.parse(raw.toString());const send=x=>ws.send(JSON.stringify(x));
        if(event.type==='session.update'){
          voice=event.session.audio.output.voice;
          assert.deepEqual(event.session.audio.output.format,{type:'audio/pcm',rate:24000});
          return send({type:'session.updated'});
        }
        assert.equal(event.type,'response.create');
        const text=event.response.input[0].content[0].text;
        requests.push({text,voice});
        if(text==='Fallback review fixture'||(failPodcast&&text===script.segments[0].dialogue[0].text))
          return send({type:'error',error:{code:'fixture_provider_failure'}});
        send({type:'response.created',response:{id:'fixture'}});
        send({type:'response.output_audio.delta',response_id:'fixture',delta:pcm.subarray(0,503).toString('base64')});
        send({type:'response.output_audio.delta',response_id:'fixture',delta:pcm.subarray(503).toString('base64')});
        send({type:'response.done',response:{id:'fixture',status:'completed'}});
      }catch(e){socketErrors.push(e);ws.close(1011)}
    });
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  const oldKey=process.env.OPENAI_API_KEY,oldBase=process.env.OPENAI_BASE_URL,oldReviewModel=process.env.REVIEW_ASSESSMENT_MODEL;
  process.env.OPENAI_API_KEY='integration-fixture-only';
  process.env.OPENAI_BASE_URL='http://127.0.0.1:'+provider.address().port+'/v1';
  delete process.env.REVIEW_ASSESSMENT_MODEL;
  const app=Fastify();
  t.after(async()=>{
    await app.close();for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));provider.closeAllConnections();await new Promise(r=>provider.close(r));
    for(const [k,v] of [['OPENAI_API_KEY',oldKey],['OPENAI_BASE_URL',oldBase],['REVIEW_ASSESSMENT_MODEL',oldReviewModel]]){if(v===undefined)delete process.env[k];else process.env[k]=v}
    assert.deepEqual(socketErrors,[]);
  });

  const dialogueRef={doc:()=>dialogueRef,orderBy:()=>dialogueRef,limit:()=>dialogueRef,get:async()=>({empty:false,docs:[{id:'fixture',data:()=>({speaker:'Host A',text:'Counting particles.',order:1})}]})};
  const dbRef={collection:name=>name==='dialogue'?dialogueRef:dbRef,doc:()=>dbRef,get:async()=>({exists:true,data:()=>({topic:'The mole'})})};
  const db={collection:dbRef.collection,batch:()=>({set:(...args)=>writes.push(['set',...args]),update:(...args)=>writes.push(['update',...args]),commit:async()=>writes.push(['commit'])})};
  const storage={bucket:()=>({file:name=>({
    save:async(buffer,options)=>{assertMp3(buffer);objects.set(name,{buffer:Buffer.from(buffer),metadata:options.metadata})},
    exists:async()=>[objects.has(name)],getMetadata:async()=>[objects.get(name)?.metadata],
    download:async()=>[objects.get(name).buffer],delete:async()=>objects.delete(name),
  })})};
  fakeModule('../dist/config/firebaseConfig',{db,storage,admin:{firestore:{FieldValue:{serverTimestamp:()=>0}}}});
  fakeModule('../dist/middleware/authUser',{authenticateUser:async(req,reply)=>{const uid=req.headers['x-fixture-user'];if(!uid)return reply.code(401).send({error:'Unauthorized'});req.user={uid}}});
  fakeModule('../dist/services/firebaseStorageService',{uploadFileToFirebaseStorage:async(buffer,id,name,type,folder)=>{
    assertMp3(buffer);assert.equal(type,'audio/mpeg');assert.match(name,/\.mp3$/);uploads.push({id,name,type,folder,buffer});return {publicUrl:'https://example.invalid/'+id+'.mp3'}
  }});
  fakeModule('../dist/services/podcast_transcribe',{transcribeUserAudioQuestion:async(stream)=>{const chunks=[];for await(const chunk of stream)chunks.push(chunk);assert.equal(Buffer.concat(chunks).toString(),'fixture');return 'What is a mole?'}});
  fakeModule('elevenlabs',{ElevenLabsClient:class{constructor(){this.textToSpeech={convert:async function*(){fallbackCount++;yield fallbackAudio}}}}});
  await app.register(multipart);
  await app.register(require('../dist/routes/reviewRoutes').default);
  await app.register(require('../dist/routes/podcastRoutes').default);
  await app.ready();
  const headers={'x-fixture-user':'synthetic-user'};
  const payload={transcript:'A proton acceptor',focusTerm:'Base',focusDefinition:'A proton acceptor',terms:[{term:'Base',score:20}],attemptNumber:1};
  const audioGet=(id,user='synthetic-user')=>app.inject({url:'/review/audio?sessionId='+id,headers:{'x-fixture-user':user}});
  await t.test('POST review and audio polling handoff preserve MP3, owner restriction and one-time retrieval',async()=>{
    const res=await app.inject({method:'POST',url:'/review',headers,payload});
    assert.equal(res.statusCode,200,res.body);assert.equal(res.json().updatedTerms[0].score,100);
    const id=res.json().sessionId;
    for(let i=0;i<100&&!objects.has('review-audio/'+id+'.mp3');i++)await delay(20);
    assert.equal((await audioGet(id,'other-user')).statusCode,404);
    const audio=await poll(()=>audioGet(id));assert.equal(audio.headers['content-type'],'audio/mpeg');assertMp3(audio.rawPayload);
    fallbackAudio=audio.rawPayload;assert.equal((await audioGet(id)).statusCode,404);
    assert.deepEqual(requests.at(-1),{text:reviewFeedback,voice:'echo'});
  });
  await t.test('provider error triggers existing ElevenLabs fallback and audio polling still returns MP3',async()=>{
    reviewFeedback='Fallback review fixture';
    const res=await app.inject({method:'POST',url:'/review',headers,payload});assert.equal(res.statusCode,200,res.body);
    const audio=await poll(()=>audioGet(res.json().sessionId));assert.deepEqual(audio.rawPayload,fallbackAudio);
    assert.equal(fallbackCount,1);
  });
  await t.test('new podcast uploads real encoded MP3 for each host with expected URLs and persistence',async()=>{
    const res=await app.inject({method:'POST',url:'/podcasts',headers,payload:{courseId:'fixture-course',content:'Mole notes',title:'Fixture'}});
    assert.equal(res.statusCode,201,res.body);
    const lines=res.json().podcast.segments[0].dialogue;
    assert.deepEqual(lines.map(l=>l.speaker),['Host A','Host B']);
    assert.ok(lines.every(l=>l.audioUrl.endsWith('.mp3')));
    assert.deepEqual(requests.slice(-2).map(r=>r.voice),['echo','shimmer']);
    assert.equal(uploads.length,2);assert.deepEqual(writes.map(x=>x[0]),['set','set','set','set','commit']);
  });
  await t.test('ephemeral multipart call-in uses alternate voice and temp MP3 without new database writes',async()=>{
    const before=writes.length;const boundary='lumi-tts-fixture';
    const fields=Object.entries({courseId:'fixture-course',segmentId:'1'}).map(([k,v])=>'--'+boundary+'\r\nContent-Disposition: form-data; name="'+k+'"\r\n\r\n'+v+'\r\n').join('');
    const payload=Buffer.from(fields+'--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="fixture.m4a"\r\nContent-Type: audio/mp4\r\n\r\nfixture\r\n--'+boundary+'--\r\n');
    const res=await app.inject({method:'POST',url:'/podcasts/transcribe',headers:{...headers,'content-type':'multipart/form-data; boundary='+boundary},payload});
    assert.equal(res.statusCode,200,res.body);assert.equal(res.json().answer,callIn.answer);assert.equal(res.json().speaker,'Host B');
    assert.ok(res.json().hostAudioUrl.endsWith('.mp3'));assert.equal(requests.at(-1).voice,'shimmer');assert.equal(uploads.at(-1).folder,'podcasts/temp/fixture-course');assert.equal(writes.length,before);
  });
  await t.test('failed podcast speech returns an error and does not publish metadata',async()=>{
    failPodcast=true;const beforeWrites=writes.length,beforeUploads=uploads.length;
    const res=await app.inject({method:'POST',url:'/podcasts',headers,payload:{courseId:'failed-course',content:'Mole notes'}});
    assert.equal(res.statusCode,500,res.body);assert.equal(writes.length,beforeWrites);assert.equal(uploads.length,beforeUploads);
  });
});
