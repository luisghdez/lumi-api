/* Fresh local emulator only; no real account, cloud DB, FCM, provider or payment data. */
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||'')) throw Error('Loopback Firestore emulator required');
process.env.GCLOUD_PROJECT='demo-lumi-activation';
process.env.OPENAI_API_KEY='fixture-only';
process.env.OPENAI_BASE_URL='http://127.0.0.1:1';
process.env.QDRANT_URL='http://127.0.0.1:1';
delete process.env.QDRANT_API_KEY;
require('ts-node').register({transpileOnly:true});
const admin=require('firebase-admin');
admin.initializeApp({projectId:'demo-lumi-activation',storageBucket:'demo-lumi-activation.invalid'});
const db=admin.firestore();
const allowed=['new','legacy','history','parallel','preview','other','generator','premium','free','missing-user'];
admin.auth().verifyIdToken=async token=>{
  if(!allowed.includes(token))throw Error('not a synthetic token');return {uid:token,email:token+'@example.invalid'};
};
let pushCount=0;
admin.messaging().sendEach=async messages=>{pushCount+=messages.length; return {responses:messages.map(()=>({success:true}))}};
function fake(path,exports){const filename=require.resolve(path);require.cache[filename]={id:filename,filename,loaded:true,exports}}
fake('../src/services/videoService',{getUserVideos:async()=>({videos:[]})});
fake('../src/services/friendService',{getFriends:async()=>[]});
let generationEmpty=false;
fake('../src/services/enhancedEmbedAndChunk',{
  embedAndStoreWithMetadata:async()=>{},embedAndStoreWithMetadataStreaming:async()=>({coarseChunks:['Original synthetic science notes'],processedFiles:[],embeddingPromise:Promise.resolve()})
});
fake('../src/services/firebaseStorageService',{uploadFileToFirebaseStorage:async(_,fileId)=>({fileName:fileId,fileUrl:'https://example.invalid/'+fileId})});
const item={questionText:'What is a unit?',options:['A','B'],correctAnswer:'A',lessonType:'multipleChoice'};
fake('../src/services/openAICourseContentService',{
  openAiCourseContent:async()=>generationEmpty?{flashcards:[],multipleChoiceQuestions:[],fillInTheBlankQuestions:[]}:
    {flashcards:[{term:'Mole',definition:'Counting unit'}],multipleChoiceQuestions:[item],fillInTheBlankQuestions:[{...item,lessonType:'fillInTheBlank'}]},
  generateMarkdownSummaryFromTerms:async()=>({title:'Fixture generated course',subject:'Chemistry',summary:'Counting units'})
});
const app=require('fastify')();
const user=uid=>db.collection('users').doc(uid);
const course=id=>db.collection('courses').doc(id);
const saved=(uid,id)=>user(uid).collection('savedCourses').doc(id);
const data=async ref=>(await ref.get()).data();
const call=(method,url,uid='new',payload,extraHeaders={})=>app.inject({method,url,headers:{...(uid?{authorization:'Bearer '+uid}:{}),...extraHeaders},...(payload!==undefined?{payload}:{})});
const json=async(method,url,uid,payload,status=200,extraHeaders={})=>{
  const res=await call(method,url,uid,payload,extraHeaders);assert.equal(res.statusCode,status,res.body);return res.json();
};
const save=(uid,id)=>json('POST','/saved-courses',uid,{courseId:id},201);
const complete=(uid,id,lesson,xp=10)=>json('PATCH',`/saved-courses/${id}/lessons/${lesson}/complete`,uid,{xp,lessonAttemptId:'fixture-123456',durationMs:1500});
async function events(uid,type){return (await db.collection('analyticsEvents').where('userId','==',uid).where('type','==',type).get()).docs.map(d=>d.data())}
before(async()=>{
  assert.equal((await db.collection('users').limit(1).get()).size,0,'fresh isolated emulator required');
  await app.register(require('@fastify/multipart'));
  for(const route of ['courseRoutes','savedCourseRoutes','userRoutes','notifRoutes','revenueCatWebhookRoutes'])await app.register(require('../src/routes/'+route).default);
  await app.ready();
  const batch=db.batch();
  for(const uid of ['legacy','history','parallel','preview','other','generator','premium','free'])batch.create(user(uid),{xpCount:0,streakCount:0,timezone:'UTC',isPremium:uid==='premium',activeProductId:uid==='premium'?'existing-pro':null,courseSlotsUsed:0});
  for(const id of ['ap1','ap2','aplegacy','aphistory','apother']){
    batch.create(course(id),{title:'Fixture '+id,subject:'AP Statistics',courseType:'ap_catalog',apSubject:'AP Statistics',unitCount:1,lessonCount:3,savedCount:0,createdAt:admin.firestore.Timestamp.now()});
    for(let n=1;n<=3;n++)batch.create(course(id).collection('lessons').doc('lesson'+n),{lessonNumber:n,unitNumber:1,unitName:'Fixture',flashcards:[{term:'Mole',definition:'Counting unit'}]});
  }
  // Legacy completion before the marker or analytics existed.
  batch.create(saved('legacy','aplegacy'),{courseId:'aplegacy',saved:true,courseType:'ap_catalog',progress:{lessons:{lesson1:{completed:true},lesson2:{completed:false},lesson3:{completed:false}}}});
  // Legacy analytics history without a surviving completed saved course.
  batch.create(db.collection('analyticsEvents').doc('historic'),{type:'lesson_completed',userId:'history',courseId:'old-deleted-course'});
  await batch.commit();
});
after(async()=>{delete process.env.REVENUECAT_WEBHOOK_AUTH_HEADER;await app.close();await db.terminate();await admin.app().delete()});

test('authenticated catalog and concurrent profile setup, onboarding persistence; invalid updates rejected',async()=>{
  assert.equal((await call('GET','/courses/ap-catalog',null)).statusCode,401);
  const cat=await json('GET','/courses/ap-catalog','new');
  assert.ok(cat.courses.some(c=>c.id==='ap1'));
  await Promise.all([json('POST','/users/me','new',{name:'Synthetic'}),json('POST','/users/me','new',{name:'Synthetic'})]);
  await json('PATCH','/users/me','new',{hasCompletedOnboarding:true,onboardingCourseIds:['ap1','ap2']});
  const profile=await data(user('new'));assert.equal(profile.hasCompletedOnboarding,true);assert.deepEqual(profile.onboardingCourseIds,['ap1','ap2']);
  await json('POST','/users/me','new',{name:'Retried'});assert.equal((await data(user('new'))).hasCompletedOnboarding,true);
  await json('PATCH','/users/me','new',{onboardingCourseIds:['../bad']},400);
  await json('PATCH','/users/me','new',{hasCompletedOnboarding:'yes'},400);
});
test('preview placeholder does not block enrollment; duplicate save emits one event/counter, preserves lesson IDs',async()=>{
  await json('GET','/courses/ap1/lessons','preview');
  assert.equal((await data(saved('preview','ap1'))).courseId,undefined);
  await Promise.all([save('preview','ap1'),save('preview','ap1')]);
  await save('preview','ap1');
  assert.equal((await data(course('ap1'))).savedCount,1);
  assert.equal((await events('preview','course_saved')).length,1);
  assert.deepEqual(Object.keys((await data(saved('preview','ap1'))).progress.lessons).sort(),['lesson1','lesson2','lesson3']);
});
test('first lesson need not be lesson1; retries preserve progress and award XP once',async()=>{
  await save('new','ap1');await save('new','ap1');
  assert.equal((await events('new','course_saved')).length,1);
  const outcomes=await Promise.all([complete('new','ap1','lesson2',15),complete('new','ap1','lesson2',15)]);
  assert.deepEqual(outcomes.map(x=>x.xpAwarded).sort((a,b)=>a-b),[0,15]);
  assert.equal((await complete('new','ap1','lesson2',15)).xpAwarded,0);
  assert.equal((await data(user('new'))).xpCount,15);
  assert.equal((await data(user('new'))).firstLessonId,'lesson2');
  assert.equal((await events('new','lesson_completed')).filter(e=>e.isFirstLesson).length,1);
  await save('new','ap1');
  const res=await json('GET','/courses/ap1/lessons','new');
  assert.equal(res.lessons.find(l=>l.id==='lesson2').completed,true);
  assert.equal((await data(course('ap1'))).savedCount,2);
});
test('concurrent completions in two courses emit only one learner-level first event',async()=>{
  await save('parallel','ap1');await save('parallel','ap2');
  const results=await Promise.all([complete('parallel','ap1','lesson1',7),complete('parallel','ap2','lesson2',9)]);
  assert.deepEqual(results.map(x=>x.xpAwarded).sort((a,b)=>a-b),[7,9]);
  assert.equal((await data(user('parallel'))).xpCount,16);
  const all=await events('parallel','lesson_completed');
  assert.equal(all.length,2);assert.equal(all.filter(e=>e.isFirstLesson).length,1);
});
test('legacy progress or legacy analytics prevents false first lesson events; course completion emitted once',async()=>{
  await complete('legacy','aplegacy','lesson2');
  await complete('legacy','aplegacy','lesson3');await complete('legacy','aplegacy','lesson3');
  assert.equal((await events('legacy','lesson_completed')).filter(e=>e.isFirstLesson).length,0);
  assert.equal((await events('legacy','course_completed')).length,1);
  assert.equal((await data(user('legacy'))).xpCount,20);
  await save('history','aphistory');await complete('history','aphistory','lesson1');
  assert.equal((await events('history','lesson_completed')).filter(e=>e.isFirstLesson).length,0);
});
test('bad XP, attempts, unknown/prototype lesson IDs do not modify progress or XP',async()=>{
  const before=await data(user('new'));
  for(const xp of [-1,1001,2.5,'1'])await json('PATCH','/saved-courses/ap1/lessons/lesson1/complete','new',{xp},400);
  await json('PATCH','/saved-courses/ap1/lessons/lesson1/complete','new',{xp:10,lessonAttemptId:12345678},400);
  await json('PATCH','/saved-courses/ap1/lessons/lesson1/complete','new',{xp:10,durationMs:-1},400);
  await json('PATCH','/saved-courses/ap1/lessons/missing/complete','new',{xp:10},500);
  await json('PATCH','/saved-courses/ap1/lessons/toString/complete','new',{xp:10},500);
  assert.equal((await data(user('new'))).xpCount,before.xpCount);
  assert.equal((await events('new','lesson_completed')).length,1);
});
test('merged #29 token transfer/unlink routes still work with onboarding changes',async()=>{
  await json('PATCH','/users/token','other',{fcmToken:'synthetic-device'});
  await json('PATCH','/users/token','preview',{fcmToken:'synthetic-device'});
  assert.equal((await data(user('other'))).fcmToken,undefined);
  assert.equal((await data(user('preview'))).fcmToken,'synthetic-device');
  await json('DELETE','/users/token','preview',{fcmToken:'old-token'});
  assert.equal((await data(user('preview'))).fcmToken,'synthetic-device');
  await json('DELETE','/users/token','preview',{fcmToken:'synthetic-device'});
  assert.equal((await data(user('preview'))).fcmToken,undefined);
  assert.equal(pushCount,0);
});
function form(content){const boundary='lumi-activation-fixture';return {headers:{authorization:'Bearer generator','content-type':'multipart/form-data; boundary='+boundary},payload:'--'+boundary+'\r\nContent-Disposition: form-data; name="content"\r\n\r\n'+content+'\r\n--'+boundary+'--\r\n'}}
test('actual generated course route marks ready, creates enrollment and increments one slot; empty result fails',async()=>{
  const valid=await app.inject({method:'POST',url:'/courses',...form('Synthetic notes about particles.')});
  assert.equal(valid.statusCode,201,valid.body);
  const id=valid.json().courseId;
  assert.equal((await data(course(id))).generationStatus,'ready');
  assert.ok((await data(saved('generator',id))).progress.lessons.lesson1);
  assert.equal((await data(user('generator'))).courseSlotsUsed,1);
  assert.equal((await events('generator','course_generation_completed')).length,1);
  generationEmpty=true;
  const invalid=await app.inject({method:'POST',url:'/courses',...form('Synthetic notes.')});
  generationEmpty=false;
  assert.equal(invalid.statusCode,500,invalid.body);
  assert.equal((await data(user('generator'))).courseSlotsUsed,1);
  const failures=await events('generator','course_generation_failed');assert.equal(failures.length,1);
  const failedId=failures[0].courseId;
  assert.equal((await data(course(failedId))).generationStatus,'failed');
  assert.equal((await saved('generator',failedId).get()).exists,false);
});
test('generation finalization is atomic and idempotent; failed user write leaves no enrollment or ready course',async()=>{
  const {createSavedCourseOptimized}=require('../src/services/savedCourseService');
  for(const id of ['atomic','failed-atomic'])await course(id).create({title:'Synthetic',subject:'Chemistry',savedCount:0,generationStatus:'saving',generationId:'gen-'+id});
  const args=id=>({courseId:id,generationId:'gen-'+id,lessonCount:1,title:'Synthetic',description:'Fixture',subject:'Chemistry',hasEmbeddings:true});
  await Promise.all([createSavedCourseOptimized('generator',args('atomic')),createSavedCourseOptimized('generator',args('atomic'))]);
  assert.equal((await data(user('generator'))).courseSlotsUsed,2);
  assert.equal((await data(course('atomic'))).savedCount,1);
  assert.equal((await data(course('atomic'))).generationStatus,'ready');
  await assert.rejects(createSavedCourseOptimized('missing-user',args('failed-atomic')));
  assert.equal((await saved('missing-user','failed-atomic').get()).exists,false);
  assert.equal((await data(course('failed-atomic'))).generationStatus,'saving');
  assert.equal((await data(course('failed-atomic'))).savedCount,0);
});
test('RevenueCat receipt route rejects missing/wrong auth, dedupes concurrent receipt events and never changes premium',async()=>{
  delete process.env.REVENUECAT_WEBHOOK_AUTH_HEADER;
  const event={id:'evt-renew',type:'RENEWAL',environment:'PRODUCTION',event_timestamp_ms:1000,app_user_id:'free',product_id:'new-pro',entitlement_ids:['Pro']};
  const webhook=(evt,secret='Bearer fixture-only',status=200)=>json('POST','/webhooks/revenuecat',null,{event:evt},status,{authorization:secret});
  await webhook(event,'Bearer fixture-only',503);
  process.env.REVENUECAT_WEBHOOK_AUTH_HEADER='Bearer fixture-only';
  await webhook(event,'Bearer wrong',401);
  await webhook({...event,event_timestamp_ms:-1},'Bearer fixture-only',400);
  const results=await Promise.all([webhook(event),webhook(event)]);
  assert.equal(results.filter(x=>x.duplicate).length,1);
  await webhook({...event,id:'evt-expire',type:'EXPIRATION',app_user_id:'premium'});
  await webhook({...event,id:'evt-transfer',type:'TRANSFER',transferred_from:['premium'],transferred_to:['free']});
  await webhook({...event,id:'evt-sandbox',type:'INITIAL_PURCHASE',environment:'SANDBOX'});
  await webhook({...event,id:'evt-temporary',type:'TEMPORARY_ENTITLEMENT_GRANT',expiration_at_ms:2000});
  assert.equal((await db.collection('revenueCatWebhookEvents').get()).size,5);
  assert.equal((await db.collection('analyticsEvents').where('type','==','subscription_webhook_received').get()).size,5);
  assert.equal((await data(db.collection('revenueCatWebhookEvents').doc('evt-transfer'))).userId,null);
  const free=await data(user('free')),premium=await data(user('premium'));
  assert.equal(free.isPremium,false);assert.equal(free.activeProductId,null);
  assert.equal(premium.isPremium,true);assert.equal(premium.activeProductId,'existing-pro');
  assert.equal(free.revenueCatEventTimestampMs,undefined);assert.equal(premium.revenueCatEventTimestampMs,undefined);
});
