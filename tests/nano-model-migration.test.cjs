const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, beforeEach, test } = require("node:test");
const fastify = require("fastify");

// Keep the real OpenAI SDK's serialization and Zod parsing; fake the HTTP
// transport and never load project credentials or make a network request.
process.env.OPENAI_API_KEY = "fixture-only";
process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
const originalFetch = global.fetch;
const requests = [];
const responses = [];
global.fetch = async (url, init) => {
  assert.equal(String(url), "http://127.0.0.1:1/v1/chat/completions");
  assert.equal(init.method, "POST");
  requests.push(JSON.parse(init.body));
  const next = responses.shift();
  assert.ok(next, "unexpected OpenAI request");
  return Response.json(next.body, { status: next.status });
};
after(() => { global.fetch = originalFetch; });
beforeEach(() => { requests.length = responses.length = 0; delete process.env.REVIEW_ASSESSMENT_MODEL; });

function fakeModule(path, exports) {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
fakeModule("../dist/middleware/authUser", {
  authenticateUser: async (request) => { request.user = { uid: "synthetic-test" }; },
});
fakeModule("../dist/services/audioCacheService", {
  storeAudio: async () => {}, retrieveAudio: async () => undefined, deleteAudio: async () => {},
});
fakeModule("../dist/services/textToSpeechService", {
  generateTtsAudioBuffer: async () => Buffer.from("synthetic audio"),
  generateElevenLabsTtsAudioBuffer: async () => Buffer.from("synthetic fallback"),
});
const reviewRoutes = require("../dist/routes/reviewRoutes").default;
const { assessReview } = require("../dist/services/reviewService");
const { assessTalkLessonTurn } = require("../dist/services/talkTurnAssessment");
const { extractTextFromImage } = require("../dist/services/visionService");

function reply(content) {
  responses.push({ status: 200, body: {
    id: "fixture-completion", object: "chat.completion", created: 0,
    model: "gpt-6-luna", choices: [
      { index: 0, finish_reason: "stop", message: { role: "assistant", content, refusal: null } },
    ],
  } });
}

function reject() {
  responses.push({ status: 400, body: { error: { message: "fixture rejection" } } });
}

function checkModel(request) {
  assert.equal(request.model, "gpt-6-luna");
  assert.equal(request.reasoning_effort, "none");
  assert.equal("temperature" in request, false);
  assert.equal("max_tokens" in request, false);
}
function checkStructured(request, name, cap, keys) {
  checkModel(request);
  assert.equal(request.max_completion_tokens, cap);
  assert.equal(request.response_format.type, "json_schema");
  assert.equal(request.response_format.json_schema.name, name);
  assert.equal(request.response_format.json_schema.strict, true);
  assert.deepEqual(request.response_format.json_schema.schema.required, keys);
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
  "base64"
);

test("POST /review serializes grading and feedback; preserves score, text and session response", async (t) => {
  const app = fastify();
  t.after(() => app.close());
  await app.register(reviewRoutes);
  reply(JSON.stringify({ score: 100, feedbackMessage: "Correct! What makes an acid strong?" }));
  const terms = [
    { term: "Base", definition: "A proton acceptor", score: 20 },
    { term: "Acid", definition: "A proton donor", score: 0 },
  ];
  const result = await app.inject({ method: "POST", url: "/review", payload: {
    transcript: "A proton acceptor", focusTerm: "Base", focusDefinition: "A proton acceptor",
    terms, attemptNumber: 1, conversationHistory: [
      { role: "tutor", message: "What is a base?" },
      { role: "user", message: "A proton acceptor" },
    ],
  } });
  assert.equal(result.statusCode, 200, result.body);
  const { sessionId, updatedTerms, feedbackMessage } = result.json();
  assert.match(sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(updatedTerms, [ { ...terms[0], score: 100 }, terms[1] ]);
  assert.equal(feedbackMessage, "Correct! What makes an acid strong?");
  assert.equal(requests.length, 1);
  checkStructured(requests[0], "reviewAssessment", 250, ["score", "feedbackMessage"]);
  assert.deepEqual(requests[0].messages.slice(1).map(({ role }) => role), ["assistant", "user"]);
  assert.match(requests[0].messages[0].content, /"Acid"/);
});

const args = {
  transcript: "A proton acceptor", focusTerm: "Base", focusDefinition: "A proton acceptor",
  conversationHistory: [], currentScore: 20, attemptNumber: 2, terms: [],
};
const topic = { term: "Base", definition: "A proton acceptor", score: 20, attempts: 1, status: "active" };

test("atomic review preserves score and feedback fallback after rejection", async () => {
  reject();
  const result = await assessReview(args);
  assert.equal(result.score, 20);
  assert.match(result.feedbackMessage, /try explaining/);
  assert.equal(result.telemetry.usedFallback, true);
  assert.equal(result.telemetry.model, "gpt-6-luna");
  assert.equal(requests.length, 1);
  checkModel(requests[0]);
});

test("atomic review never rounds partial mastery up or reduces stored score", async () => {
  reply(JSON.stringify({ score: 99.9, feedbackMessage: "Almost." }));
  assert.equal((await assessReview(args)).score, 99);
  reply(JSON.stringify({ score: 3, feedbackMessage: "Try again." }));
  assert.equal((await assessReview(args)).score, 20);
  requests.forEach(r => checkStructured(r, "reviewAssessment", 250, ["score", "feedbackMessage"]));
});

test("retired environment or explicit evaluation override migrates to Luna", async () => {
  process.env.REVIEW_ASSESSMENT_MODEL = "gpt-4.1-nano";
  reply(JSON.stringify({ score: 80, feedbackMessage: "Good." }));
  assert.equal((await assessReview(args)).telemetry.model, "gpt-6-luna");
  reply(JSON.stringify({ score: 80, feedbackMessage: "Good." }));
  assert.equal((await assessReview({...args,model:"gpt-4.1-nano-2025-04-14"})).telemetry.model, "gpt-6-luna");
  requests.forEach(checkModel);
});

test("supported assessment model override retains prior sampling behavior", async () => {
  reply(JSON.stringify({ score: 80, feedbackMessage: "Good." }));
  await assessReview({...args,model:"gpt-5.6-luna"});
  assert.equal(requests[0].model, "gpt-5.6-luna");
  assert.equal("temperature" in requests[0], false);
  reply(JSON.stringify({ score: 80, feedbackMessage: "Good." }));
  await assessReview({...args,model:"gpt-4.1"});
  assert.equal(requests[1].model, "gpt-4.1");
  assert.equal(requests[1].temperature, 0.4);
});

test("continuous Talk classification uses Luna with unchanged structured contract", async () => {
  for (const kind of ["answer", "question", "unclear"]) {
    const expected = { kind, score: kind === "answer" ? 100 : 20, feedback: "Keep going." };
    reply(JSON.stringify(expected));
    assert.deepEqual(await assessTalkLessonTurn(topic, "test transcript"), expected);
  }
  assert.equal(requests.length, 3);
  requests.forEach(r => checkStructured(r, "talkLessonTurn", 350, ["kind","score","feedback"]));
});

test("Talk respects migrated retired override, supported override, and throws provider errors", async () => {
  process.env.REVIEW_ASSESSMENT_MODEL = "gpt-4.1-nano";
  reply(JSON.stringify({kind:"question",score:20,feedback:"Hint."}));
  await assessTalkLessonTurn(topic,"hint?");
  checkModel(requests[0]);
  process.env.REVIEW_ASSESSMENT_MODEL = "gpt-5.6-luna";
  reply(JSON.stringify({kind:"answer",score:100,feedback:"Good."}));
  await assessTalkLessonTurn(topic,"correct");
  assert.equal(requests[1].model,"gpt-5.6-luna");
  assert.equal("temperature" in requests[1],false);
  reject();
  await assert.rejects(assessTalkLessonTurn(topic,"test"), /fixture rejection/);
});

test("OCR serializes original buffered image as a PNG data URL and returns provider text", async () => {
  reply("synthetic image text");
  assert.equal(await extractTextFromImage(png), "synthetic image text");
  assert.equal(requests.length, 1);
  checkModel(requests[0]);
  assert.equal(requests[0].store, true);
  assert.deepEqual(requests[0].messages[0].content[1], {
    type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
  });
});

test("OCR accepts a local image path and preserves the empty-text fallback", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lumi-ocr-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "fixture.png");
  await writeFile(path, png);
  reply("");
  assert.equal(await extractTextFromImage(path), "No text detected.");
  checkModel(requests[0]);
});

test("OCR preserves upstream error propagation", async () => {
  reject();
  await assert.rejects(extractTextFromImage(png), /fixture rejection/);
  checkModel(requests[0]);
});
