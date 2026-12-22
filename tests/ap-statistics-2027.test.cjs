/* Real Firestore emulator + Fastify route integration; no cloud project or real user token.
 * Start a fresh emulator on 127.0.0.1:8687 with project demo-lumi-apstats.
 * FIRESTORE_EMULATOR_HOST=127.0.0.1:8687 node --test tests/ap-statistics-2027.test.cjs
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  throw new Error('These tests require a local Firestore emulator; refusing remote access');
}
process.env.OPENAI_API_KEY = 'test-not-a-real-key';
process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1';
process.env.QDRANT_URL = 'http://127.0.0.1:1';
delete process.env.QDRANT_API_KEY;
process.env.GCLOUD_PROJECT = 'demo-lumi-apstats';
require('ts-node').register({transpileOnly:true});
const admin = require('firebase-admin');
admin.initializeApp({ projectId: 'demo-lumi-apstats', storageBucket: 'demo-lumi-apstats.invalid' });
// Real auth middleware executes; only its token verifier is synthetic.
admin.auth().verifyIdToken = async token => {
  if (!['legacy-user','new-user','preview-user'].includes(token)) throw Error('Not a test token');
  return { uid: token, email: token + '@example.invalid' };
};
const db = admin.firestore();
// The synthetic users have no tokens; guard against accidentally calling real FCM.
admin.messaging().sendEach = async () => { throw new Error("FCM must not be invoked in this test"); };
const legacyContent = require('../src/data/apCatalog/generated/ap-statistics.json');
const { AP_STATISTICS_2027, AP_STATISTICS_2027_ID: id } = require('../src/data/apCatalog/statisticsVersion');
const { AP_CATALOG } = require('../src/data/apCatalog/unitCatalog');
const { seedStatistics2027, seed, deleteAll } = require('../src/scripts/seedAPCourses');
const Fastify = require('fastify');
const app = Fastify();
const oldId = 'legacy-stats';
const otherId = 'existing-ap-chemistry';
const oldCourse = db.collection('courses').doc(oldId);
const current = db.collection('courses').doc(id);
const saved = (user, course) => db.collection('users').doc(user).collection('savedCourses').doc(course);
const http = async (method, url, token='legacy-user', payload) => app.inject({method,url,
  headers: token ? {authorization: 'Bearer '+token} : {}, ...(payload ? {payload} : {})});
const catalog = async () => {
  const res = await http('GET','/courses/ap-catalog');
  assert.equal(res.statusCode,200,res.body);
  return res.json().courses;
};
const statsRows = list => list.filter(x=>x.apSubject==='AP Statistics');
const lessons = async (course, token='legacy-user') => {
  const res = await http('GET','/courses/'+course+'/lessons',token);
  assert.equal(res.statusCode,200,res.body);
  return res.json().lessons;
};
const enroll = async (course, token='legacy-user') => {
  const res=await http('POST','/saved-courses',token,{courseId:course});
  assert.equal(res.statusCode,201,res.body);
  return res.json();
};
const complete = async (course, lesson, token='legacy-user') => {
  const res=await http('PATCH',`/saved-courses/${course}/lessons/${lesson}/complete`,token,{xp:10});
  assert.equal(res.statusCode,200,res.body);
  return res.json();
};
async function snapshot(ref) {
  const doc=await ref.get(); return doc.data();
}
let oldLesson, oldNote, oldMeta, oldProgress;
before(async ()=>{
  // Test project only. Refuse a non-fresh database to avoid erasing anything.
  assert.equal((await db.collection('courses').limit(1).get()).size,0, 'Start a fresh local emulator');
  await app.register(require('../src/routes/courseRoutes').default);
  await app.register(require('../src/routes/savedCourseRoutes').default);
  await app.ready();
  const batch=db.batch();
  batch.create(oldCourse,{title:'AP Statistics',subject:'AP Statistics',apSubject:'AP Statistics',courseType:'ap_catalog',unitCount:9,lessonCount:18,savedCount:0,createdAt:admin.firestore.Timestamp.now()});
  let i=0;
  for (const unit of legacyContent.units) {
    batch.create(oldCourse.collection('notes').doc('unit-'+unit.unitNumber),{unitNumber:unit.unitNumber,unitName:unit.unitName,content:unit.note});
    for(const lesson of unit.lessons) {
      ++i;batch.create(oldCourse.collection('lessons').doc('lesson'+i),{...lesson,lessonNumber:i,unitNumber:unit.unitNumber,unitName:unit.unitName});
    }
  }
  batch.create(db.collection('courses').doc(otherId),{title:'AP Chemistry',apSubject:'AP Chemistry',courseType:'ap_catalog',unitCount:9,lessonCount:1,savedCount:0});
  for(const user of ['legacy-user','new-user','preview-user']) batch.create(db.collection('users').doc(user),{xpCount:0,timezone:'UTC'});
  await batch.commit();
});
after(async()=>{await app.close();await db.terminate();await admin.app().delete()});

test('2027 content and generation outline have five mapped units, valid cards, 4-option questions and no removed topics',()=>{
  const units=AP_STATISTICS_2027.units;
  assert.deepEqual(units.map(x=>x.unitNumber),[1,2,3,4,5]);
  assert.deepEqual(AP_CATALOG.find(x=>x.apSubject==='AP Statistics').units.map(x=>x.unitName),units.map(x=>x.unitName));
  assert.equal(units.flatMap(x=>x.lessons).length,27);
  assert.doesNotMatch(JSON.stringify(units),/geometric distribution|geometric random variable|goodness.of.fit|inference for (quantitative data: )?slopes?|combining random variables|departures from linearity/i);
  for(const u of units){
    assert.ok(u.note.includes('## Practice'));
    for(const l of u.lessons){
      assert.equal(l.flashcards.length,5);
      assert.ok(l.flashcards.every(x=>x.term.trim()&&x.definition.trim()));
      for(const kind of ['multipleChoice','fillInTheBlank']){
        assert.equal(l[kind].length,2);
        for(const q of l[kind]){
          assert.equal(q.lessonType,kind);
          assert.ok(q.questionText.trim());
          assert.equal(q.options.length,4);
          assert.equal(new Set(q.options).size,4);
          assert.equal(q.options.filter(o=>o===q.correctAnswer).length,1);
        }
      }
    }
  }
});
test('legacy catalog remains selectable before seed; save and complete actual legacy lesson',async()=>{
  const rows=await catalog();
  assert.equal(statsRows(rows)[0].id,oldId);
  assert.equal((await http('GET','/courses/ap-catalog',null)).statusCode,401);
  assert.equal((await enroll(oldId)).lessonCount,18);
  await complete(oldId,'lesson1');
  assert.equal((await lessons(oldId))[0].completed,true);
  oldMeta=await snapshot(oldCourse);oldLesson=await snapshot(oldCourse.collection('lessons').doc('lesson1'));
  oldNote=await snapshot(oldCourse.collection('notes').doc('unit-1'));oldProgress=(await snapshot(saved('legacy-user',oldId))).progress;
});
test('reserved ID collision is rejected and old catalog stays visible',async()=>{
  await current.create({courseType:'ap_catalog',apSubject:'AP Statistics',curriculumVersion:2027,unitCount:5,lessonCount:1});
  await assert.rejects(seedStatistics2027,/collision/);
  assert.deepEqual(statsRows(await catalog()).map(r=>r.id),[oldId]);
  await current.delete();
});
test('atomic seed rejects orphan-document collision with no partial course or notes published',async()=>{
  const orphan=current.collection('lessons').doc('lesson2');
  await orphan.create({fixture:'collision'});
  await assert.rejects(seedStatistics2027,/ALREADY_EXISTS|already exists/i);
  assert.equal((await current.get()).exists,false);
  assert.equal((await current.collection('notes').get()).size,0);
  assert.equal((await current.collection('lessons').get()).size,1);
  assert.deepEqual(statsRows(await catalog()).map(r=>r.id),[oldId]);
  await orphan.delete();
});
test('real seeder creates a complete separate course; AP catalog selects only 2027, other subjects unchanged',async()=>{
  await seed(false,'AP Statistics');
  const rows=await catalog();
  assert.equal(rows.length,2);
  assert.equal(rows.find(r=>r.apSubject==='AP Chemistry').id,otherId);
  const [row]=statsRows(rows);
  assert.equal(statsRows(rows).length,1);
  assert.equal(row.id,id); assert.equal(row.curriculumVersion,2027);assert.equal(row.unitCount,5);assert.equal(row.lessonCount,27);
  assert.deepEqual(await snapshot(oldCourse),oldMeta);
  assert.deepEqual(await snapshot(oldCourse.collection('lessons').doc('lesson1')),oldLesson);
  assert.deepEqual(await snapshot(oldCourse.collection('notes').doc('unit-1')),oldNote);
  assert.deepEqual((await snapshot(saved('legacy-user',oldId))).progress,oldProgress);
  assert.equal((await current.collection('lessons').get()).size,27);
  assert.equal((await current.collection('notes').get()).size,5);
  assert.equal((await snapshot(current)).mergedFlashcards.length,135);
});
test('generic search and featured results label both editions without mutating stored metadata',async()=>{
  for (const path of ['/courses/all?subject=AP%20Statistics&page=1&limit=10','/courses/featured']) {
    const res=await http('GET',path);
    assert.equal(res.statusCode,200,res.body);
    const rows=statsRows(res.json().courses);
    assert.equal(rows.find(r=>r.id===oldId).title,'AP Statistics (Legacy)');
    assert.equal(rows.find(r=>r.id===id).title,'AP Statistics (2027)');
  }
  assert.equal((await snapshot(oldCourse)).title,'AP Statistics');
});
test('old and new routes return original notes/content and clean independent enrollments',async()=>{
  const old=await lessons(oldId);
  assert.equal(old.length,18);assert.equal(old[0].completed,true);
  const oldRes=await http('GET',`/courses/${oldId}/notes/1`);
  assert.equal(oldRes.json().note.content,oldNote.content);
  const enrollment=await enroll(id);
  assert.equal(enrollment.lessonCount,27);
  const list=await lessons(id);
  assert.equal(list.length,27);
  assert.ok(list.every(l=>!l.completed));
  assert.deepEqual([...new Set(list.map(l=>l.unitNumber))],[1,2,3,4,5]);
  assert.deepEqual(list.map(l=>l.id),Array.from({length:27},(_,i)=>'lesson'+(i+1)));
  assert.ok(list.every((l,i)=>i%2===0?l.writeQuestion:l.speakQuestion));
  for(const unit of AP_STATISTICS_2027.units){
    const res=await http('GET',`/courses/${id}/notes/${unit.unitNumber}`);
    assert.equal(res.statusCode,200,res.body);assert.equal(res.json().note.content,unit.note);
  }
  assert.equal((await http('GET',`/courses/${id}/notes/6`)).statusCode,404);
  await complete(id,'lesson2');
  assert.equal((await lessons(id))[1].completed,true);
  assert.deepEqual((await snapshot(saved('legacy-user',oldId))).progress,oldProgress);
  const originalProgress=(await snapshot(saved('legacy-user',id))).progress;
  await enroll(oldId);await enroll(id);await enroll(id);
  assert.deepEqual((await snapshot(saved('legacy-user',id))).progress,originalProgress);
  assert.deepEqual((await snapshot(saved('legacy-user',oldId))).progress,oldProgress);
  assert.equal((await snapshot(current)).savedCount,1);
  assert.equal((await snapshot(oldCourse)).savedCount,1);
});
test('preview placeholder and concurrent first enrolls create real independent progress without double-counting',async()=>{
  // Existing GET creates a lastAttempt-only placeholder. It cannot block later enrollment.
  await lessons(id,'preview-user');
  assert.equal((await snapshot(saved('preview-user',id))).courseId,undefined);
  await enroll(id,'preview-user');
  assert.equal(Object.keys((await snapshot(saved('preview-user',id))).progress.lessons).length,27);
  await Promise.all([enroll(id,'new-user'),enroll(id,'new-user')]);
  assert.equal((await snapshot(current)).savedCount,3);
  assert.ok((await lessons(id,'new-user')).every(l=>!l.completed));
  assert.equal((await lessons(id,'legacy-user'))[1].completed,true);
});
test('activation analytics and XP remain independent by edition, but first completion is learner-level',async()=>{
  const activationEvents=async(user,type)=>(await db.collection('analyticsEvents').where('userId','==',user).where('type','==',type).get()).docs.map(d=>d.data());
  const legacySaveEvents=await activationEvents('legacy-user','course_saved');
  assert.deepEqual(legacySaveEvents.map(e=>e.courseId).sort(),[oldId,id].sort());
  assert.equal((await snapshot(saved('legacy-user',id))).curriculumVersion,2027);
  assert.deepEqual((await snapshot(saved('legacy-user',id))).tags,['Math']);
  const legacyCompletions=await activationEvents('legacy-user','lesson_completed');
  assert.equal(legacyCompletions.length,2);
  assert.equal(legacyCompletions.find(e=>e.courseId===oldId).isFirstLesson,true);
  assert.equal(legacyCompletions.find(e=>e.courseId===id).isFirstLesson,false);
  assert.equal((await complete(id,'lesson2')).xpAwarded,0);
  assert.equal((await snapshot(db.collection('users').doc('legacy-user'))).xpCount,20);
  assert.equal((await activationEvents('legacy-user','lesson_completed')).length,2);
  assert.equal((await activationEvents('preview-user','course_saved')).length,1);
  assert.equal((await activationEvents('new-user','course_saved')).length,1);
  const first=await complete(id,'lesson4','new-user');
  assert.equal(first.xpAwarded,10);
  const retry=await complete(id,'lesson4','new-user');
  assert.equal(retry.xpAwarded,0);
  assert.equal((await activationEvents('new-user','lesson_completed')).filter(e=>e.isFirstLesson).length,1);
  assert.equal((await snapshot(db.collection('users').doc('new-user'))).xpCount,10);
  assert.deepEqual((await snapshot(saved('legacy-user',oldId))).progress,oldProgress);
});
test('reseed, update and bulk-delete guard cannot reset or remove either Statistics edition',async()=>{
  const meta=await snapshot(current);
  const doc=await snapshot(current.collection('lessons').doc('lesson1'));
  const prior=(await snapshot(saved('legacy-user',id))).progress;
  assert.equal(await seedStatistics2027(),'exists');
  await seed(true,'AP Statistics');
  assert.deepEqual(await snapshot(current),meta);
  assert.deepEqual(await snapshot(current.collection('lessons').doc('lesson1')),doc);
  // Bulk delete operates on this isolated test fixture only, never a real project.
  await deleteAll();
  assert.equal((await current.get()).exists,true);
  assert.equal((await oldCourse.get()).exists,true);
  assert.equal((await db.collection('courses').doc(otherId).get()).exists,false);
  assert.deepEqual((await snapshot(saved('legacy-user',id))).progress,prior);
  assert.deepEqual((await snapshot(saved('legacy-user',oldId))).progress,oldProgress);
});
