
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const { execFile } = require("node:child_process");
const { readFile, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const run = require("node:util").promisify(execFile);
const Fastify = require("fastify");
const multipart = require("@fastify/multipart");

const sampleCourse = {
  name: "Lumi Course",
  flashcards: [{ term: "Mole", definition: "A counting unit." }],
  multipleChoiceQuestions: [{
    questionText: "What is a mole?", options: ["A counting unit", "A distance"],
    correctAnswer: "A counting unit", lessonType: "multipleChoice",
  }],
  fillInTheBlankQuestions: [{
    questionText: "The mole is a ______.", options: ["counting unit", "distance"],
    correctAnswer: "counting unit", lessonType: "fillInTheBlank",
  }],
};
const sampleSummary = { title: "Amounts in Chemistry", subject: "Chemistry", summary: "# The Mole\nA counting unit." };
const script = { segments: [{ id: "1", topic: "The mole", examples: ["Counting particles"], dialogue: [
  { speaker: "Host A", text: "Let's count particles." }, { speaker: "Host B", text: "Great idea." },
] }] };
const callIn = { acknowledgment: "Welcome!", questionProcessing: "You asked about moles.",
  answer: "A mole is a counting unit.", transition: "Back to our example." };
const apQuestion = { questionText: "One mole counts ______.", options: ["Particles", "Meters", "Time", "Pixels"], correctAnswer: "Particles" };
const apLesson = {
  flashcards: Array.from({ length: 5 }, (_, n) => ({ term: "Term " + n, definition: "Definition " + n })),
  multipleChoice: [apQuestion, apQuestion],
  fillInTheBlank: [apQuestion, apQuestion],
};
const apNote = "# Atomic Structure fixture\n- [ ] Count particles";
const transcript = "What is a mole?";
const textAnswer = "A mole counts particles. [Source 1]";
const deltas = ["Fixture ", "answer"];
const audioUrl = "https://example.invalid/fixture.mp3";
const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1cAAAAASUVORK5CYII=", "base64");

function multipartRequest({ name, type, body, fields = {} }) {
  const boundary = "lumi-jan14-migration-test";
  return {
    headers: { "content-type": "multipart/form-data; boundary=" + boundary },
    payload: Buffer.concat([
      Buffer.from(Object.entries(fields).map(([field, value]) =>
        "--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + field + "\"\r\n\r\n" + value + "\r\n").join("") +
        "--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + name +
        "\"\r\nContent-Type: " + type + "\r\n\r\n"),
      body, Buffer.from("\r\n--" + boundary + "--\r\n"),
    ]),
  };
}
function frames(r) {
  assert.equal(r.statusCode, 200);
  assert.match(r.headers["content-type"], /application\/x-ndjson/);
  return r.body.trim().split("\n").map(JSON.parse);
}
function assertStream(r, types, messages) {
  const rows = frames(r);
  assert.deepEqual(rows.map(x => x.type), types);
  assert.deepEqual(rows.filter(x => x.type === "delta").map(x => x.delta), deltas);
  assert.equal(rows.find(x => x.type === "message").content, messages);
  return rows;
}

test("January 14 model migration uses the real SDK and Lumi paths against a loopback provider", async t => {
  const requests = [], embeddingRequests = [], failures = [], persistence = [], syntheses = [], uploads = [], writes = [];
  const provider = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(req.headers.authorization, "Bearer lumi-test-only");
      if (req.url === "/v1/embeddings") {
        embeddingRequests.push(body);
        assert.equal(body.model, "text-embedding-3-small");
        res.setHeader("content-type", "application/json");
        const vector = Buffer.alloc(8);
        vector.writeFloatLE(1, 0);
        res.end(JSON.stringify({ data: [{ embedding: vector.toString("base64") }] }));
        return;
      }
      assert.equal(req.url, "/v1/chat/completions");
      requests.push(body);
      assert.equal(body.model, "gpt-6-luna");
      assert.equal(body.reasoning_effort, "none");
      assert.equal(Object.hasOwn(body, "temperature"), false);
      const user = body.messages.filter(m => m.role === "user").at(-1)?.content ?? "";
      if (user === "provider error fixture") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "synthetic rejected request" } }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const content of deltas) {
          res.write("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n");
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      const schema = body.response_format?.json_schema;
      let content = textAnswer;
      if (schema) {
        assert.equal(body.response_format.type, "json_schema");
        assert.equal(schema.strict, true);
        if (schema.name === "courseContent") content = JSON.stringify(sampleCourse);
        else if (schema.name === "courseSummary") content = JSON.stringify(sampleSummary);
        else if (schema.name === "apUnitContent") content = JSON.stringify({ lesson1: apLesson, lesson2: apLesson });
        else assert.fail("Unexpected response schema: " + schema.name);
      } else if (user.startsWith("Create a comprehensive, visually rich study guide")) {
        content = apNote;
      } else if (user.startsWith("Convert this study material")) {
        // Preserve existing support for fenced model JSON.
        content = "\x60\x60\x60json\n" + JSON.stringify(script) + "\n\x60\x60\x60";
      } else if (user.includes("A LISTENER IS CALLING IN")) {
        content = JSON.stringify(callIn);
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] }));
    } catch (err) {
      failures.push(err);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    }
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const prev = [process.env.OPENAI_API_KEY, process.env.OPENAI_BASE_URL];
  process.env.OPENAI_API_KEY = "lumi-test-only";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:" + provider.address().port + "/v1";
  const app = Fastify();
  t.after(async () => {
    await app.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    for (const [key, value] of [["OPENAI_API_KEY", prev[0]], ["OPENAI_BASE_URL", prev[1]]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    assert.deepEqual(failures, []);
  });

  const dialogue = () => ({ empty: false, docs: [
    { id: "fixture", data: () => ({ speaker: "Host A", text: "Counting particles.", order: 1 }) },
  ] });
  const dbRef = {
    collection: name => name === "dialogue" ? dialogueRef : dbRef,
    doc: () => dbRef,
    get: async () => ({ exists: true, data: () => ({ topic: "The mole" }) }),
  };
  const dialogueRef = {
    doc: () => dialogueRef, orderBy: () => dialogueRef, limit: () => dialogueRef,
    get: async () => dialogue(),
  };
  const db = { collection: dbRef.collection, batch: () => ({
    set: (...args) => writes.push(["set", ...args]), update: (...args) => writes.push(["update", ...args]),
    commit: async () => writes.push(["commit"]),
  }) };
  const msg = content => ({ id: "assistant-fixture", role: "assistant", content });
  const thread = {
    createThread: async (...args) => {
      persistence.push(["createThread", ...args]);
      return { threadId: "thread-fixture", thread: {}, assistantMessage: msg(args[2]) };
    },
    getThreadMessages: async () => ({ messages: [msg("Earlier reply")] }),
    createMessageInThread: async (...args) => {
      persistence.push(["createMessageInThread", ...args]); return { message: msg(args[3]) };
    },
    createImageThread: async (uid, file, mime) => {
      assert.equal(mime, "image/png"); assert.deepEqual(file, tinyPng);
      return { threadId: "thread-fixture", thread: {}, extractedText: "Moles from OCR fixture" };
    },
    addImageToThread: async (uid, threadId, file, mime) => {
      assert.equal(mime, "image/png"); assert.deepEqual(file, tinyPng);
      return { userMessageId: "user-fixture", extractedText: "Second OCR fixture" };
    },
    saveImageThreadResponse: async (...args) => {
      persistence.push(["saveImageThreadResponse", ...args]); return { message: msg(args[2]) };
    },
    saveImageMessageResponse: async (...args) => {
      persistence.push(["saveImageMessageResponse", ...args]); return { message: msg(args[2]) };
    },
  };
  const stubs = {
    "../middleware/authUser": { authenticateUser: async req => { req.user = { uid: "synthetic-user" }; } },
    "../config/firebaseConfig": { db, admin: { firestore: { FieldValue: { increment: n => n } } } },
    "../services/threadService": thread,
    "../services/courseService": { getCourseTitleById: async () => "Chemistry fixture" },
    "./qdrant": { qdrant: {
      getCollection: async () => ({}),
      search: async () => [{ score: 0.95, payload: { text: "One mole counts particles.", idx: 0 } }],
    } },
    "./embedAndChunk": { EMBED_DIM: 2 },
    "./podcast_tts": { generatePodcastTtsAudio: async (text, speaker) => {
      syntheses.push({ text, speaker }); return Buffer.from("stub audio bytes");
    } },
    "./firebaseStorageService": { uploadFileToFirebaseStorage: async (...args) => {
      uploads.push(args); return { publicUrl: audioUrl };
    } },
    "../services/podcast_transcribe": { transcribeUserAudioQuestion: async stream => {
      for await (const _ of stream) { /* consume uploaded synthetic audio */ }
      return transcript;
    } },
  };
  const originalLoad = Module._load;
  let course, general, podcast;
  try {
    Module._load = function (request, parent, ...rest) {
      if (parent?.filename.includes("/dist/") && Object.hasOwn(stubs, request)) return stubs[request];
      return originalLoad.call(this, request, parent, ...rest);
    };
    course = require("../dist/services/openAICourseContentService");
    general = require("../dist/services/generalChatService");
    podcast = require("../dist/services/podcastService");
    app.register(multipart);
    app.register(require("../dist/routes/ragRoutes").default);
    app.register(require("../dist/routes/podcastRoutes").default);
  } finally {
    Module._load = originalLoad;
  }
  await app.ready();

  await t.test("course generation and summary keep strict schemas and parse the expected fields", async () => {
    assert.deepEqual(await course.openAiCourseContent("Fixture study notes"), sampleCourse);
    const summary = await course.generateMarkdownSummaryFromTerms(["Mole"]);
    assert.deepEqual(summary, sampleSummary);
  });
  await t.test("general chat preserves plain replies and forwards conversation history", async () => {
    assert.equal(await general.processGeneralMessage("General fixture"), textAnswer);
    assert.equal(await general.processGeneralMessageWithHistory("Follow-up fixture", [msg("Earlier reply")]), textAnswer);
    assert.ok(requests.at(-1).messages.some(x => x.role === "assistant" && x.content === "Earlier reply"));
  });
  await t.test("direct course chat retains sources and the existing embeddings model", async () => {
    const r = await app.inject({ method: "POST", url: "/courses/course-fixture/chat", payload: { question: "What is a mole?" } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().answer, textAnswer);
    assert.equal(r.json().sources[0].text, "One mole counts particles.");
    assert.equal(embeddingRequests.at(-1).input, "What is a mole?");
  });
  await t.test("streamed course thread and follow-up keep NDJSON ordering, sources, and completed persistence", async () => {
    const r = await app.inject({ method: "POST", url: "/threads", payload: { initialMessage: transcript, courseId: "course-fixture" } });
    const rows = assertStream(r, ["start", "delta", "delta", "thread", "message", "done"], deltas.join(""));
    assert.equal(rows[0].sources[0].text, "One mole counts particles.");
    assert.equal(persistence.at(-1)[3], deltas.join(""));
    const f = await app.inject({ method: "POST", url: "/threads/thread-fixture/messages", payload: { message: "Why?", courseId: "course-fixture" } });
    assertStream(f, ["start", "delta", "delta", "message", "done"], deltas.join(""));
    assert.equal(persistence.at(-1)[4], deltas.join(""));
  });
  await t.test("image thread and image follow-up preserve multipart handling, OCR text and NDJSON completion", async () => {
    const fixture = multipartRequest({ name: "fixture.png", type: "image/png", body: tinyPng });
    const r = await app.inject({ method: "POST", url: "/threads/image", ...fixture });
    assertStream(r, ["thread", "start", "delta", "delta", "message", "done"], deltas.join(""));
    assert.match(requests.at(-1).messages.at(-1).content, /Moles from OCR fixture/);
    const m = await app.inject({ method: "POST", url: "/threads/thread-fixture/messages/image", ...fixture });
    assertStream(m, ["image_uploaded", "start", "delta", "delta", "message", "done"], deltas.join(""));
    assert.match(requests.at(-1).messages.at(-1).content, /Second OCR fixture/);
  });
  await t.test("provider rejection terminates stream with error and does not persist an answer", async () => {
    const before = persistence.length;
    const r = await app.inject({ method: "POST", url: "/threads", payload: { initialMessage: "provider error fixture" } });
    assert.deepEqual(frames(r).map(x => x.type), ["start", "error"]);
    assert.equal(persistence.length, before);
  });
  await t.test("new podcast endpoint retains parsed segments, both hosts, MP3 URLs and persistence", async () => {
    const r = await app.inject({ method: "POST", url: "/podcasts", payload: {
      courseId: "course-fixture", content: "Fixture notes about the mole.", title: "Fixture podcast",
    } });
    assert.equal(r.statusCode, 201);
    const [segment] = r.json().podcast.segments;
    assert.equal(segment.topic, "The mole");
    assert.equal(segment.order, 1);
    assert.deepEqual(segment.dialogue.map(x => [x.id, x.speaker, x.audioUrl]), [
      ["line_1", "Host A", audioUrl], ["line_2", "Host B", audioUrl],
    ]);
    assert.deepEqual(syntheses.map(x => x.speaker), ["Host A", "Host B"]);
    assert.deepEqual(writes.map(w => w[0]), ["set", "set", "set", "set", "commit"]);
  });
  await t.test("multipart podcast call-in retains response, voice handoff, and ephemeral storage", async () => {
    const before = writes.length;
    const fixture = multipartRequest({ name: "fixture.m4a", type: "audio/mp4", body: Buffer.from("stub input"), fields: {
      courseId: "course-fixture", segmentId: "1",
    } });
    const r = await app.inject({ method: "POST", url: "/podcasts/transcribe", ...fixture });
    assert.equal(r.statusCode, 200);
    const response = r.json();
    assert.equal(response.text, transcript);
    assert.equal(response.answer, callIn.answer);
    assert.equal(response.hostAudioUrl, audioUrl);
    assert.equal(response.speaker, "Host B");
    assert.equal(response.hostResponse, Object.values(callIn).join(" "));
    assert.deepEqual(syntheses.at(-1), { text: response.hostResponse, speaker: "Host B" });
    assert.equal(uploads.at(-1).at(-1), "podcasts/temp/course-fixture");
    assert.equal(writes.length, before);
  });
  await t.test("persistent podcast call-in retains write ordering and host reply", async () => {
    const before = writes.length;
    const reply = await podcast.handlePodcastInterrupt("course-fixture", "1", transcript);
    assert.equal(reply.audioUrl, audioUrl);
    assert.equal(reply.speaker, "Host B");
    assert.equal(reply.answer, callIn.answer);
    assert.deepEqual(writes.slice(before).map(w => w[0]), ["set", "set", "update", "commit"]);
  });
  await t.test("AP Chemistry benchmark CLI uses Luna for both calls and writes only scratch output", async () => {
    const { stdout } = await run(process.execPath, [
      "dist/scripts/compareModels.js", "--subject", "AP Chemistry", "--unit", "1", "--model", "gpt-6-luna",
    ]);
    const relativeDir = stdout.match(/Results saved to: ([^\r\n]+)\//)?.[1];
    assert.ok(relativeDir, stdout);
    const dir = path.resolve(relativeDir);
    assert.equal(path.dirname(dir), os.tmpdir());
    assert.match(path.basename(dir), /^lumi-model-comparison-/);
    try {
      const report = await readFile(path.join(dir, "summary.md"), "utf8");
      assert.match(report, /gpt-6-luna/);
      assert.doesNotMatch(report, /--force/);
      const lessons = JSON.parse(await readFile(path.join(dir, "gpt-6-luna", "lessons.json"), "utf8"));
      assert.deepEqual(lessons, { lesson1: apLesson, lesson2: apLesson });
      assert.equal(await readFile(path.join(dir, "gpt-6-luna", "note.md"), "utf8"), apNote);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  assert.equal(requests.length, 15);
});
