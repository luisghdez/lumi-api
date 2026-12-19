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
beforeEach(() => { requests.length = responses.length = 0; });

function fakeModule(path, exports) {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
fakeModule("../dist/middleware/authUser", {
  authenticateUser: async (request) => { request.user = { uid: "synthetic-test" }; },
});
fakeModule("../dist/services/textToSpeechService", {
  generateTtsAudioBuffer: async () => Buffer.from("synthetic audio"),
  generateElevenLabsTtsAudioBuffer: async () => Buffer.from("synthetic fallback"),
});
const reviewRoutes = require("../dist/routes/reviewRoutes").default;
const { gradeReview, generateFeedback } = require("../dist/services/reviewService");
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
  reply(JSON.stringify({ score: 100, reasoning: "Core idea captured" }));
  reply(JSON.stringify({ feedbackMessage: "Correct! What makes an acid strong?" }));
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
  assert.equal(requests.length, 2);
  checkStructured(requests[0], "gradingResponse", 150, ["score", "reasoning"]);
  checkStructured(requests[1], "feedbackResponse", 200, ["feedbackMessage"]);
  assert.deepEqual(requests[0].messages.slice(1).map(({ role }) => role), ["assistant", "user"]);
  assert.match(requests[1].messages[0].content, /guiding question about "Acid"/);
});

test("review services preserve their error fallbacks after upstream rejection", async () => {
  reject();
  reject();
  const args = {
    focusTerm: "Base", focusDefinition: "A proton acceptor", conversationHistory: [],
    currentScore: 20, score: 20, attemptNumber: 2, terms: [],
  };
  assert.deepEqual(await gradeReview(args), { score: 20, reasoning: "Error occurred during grading" });
  assert.deepEqual(await generateFeedback(args), { feedbackMessage: "Great effort! Let's keep moving forward." });
  assert.equal(requests.length, 2);
  requests.forEach(checkModel);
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
