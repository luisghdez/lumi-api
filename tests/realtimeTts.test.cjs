const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test, before, after } = require("node:test");
const { WebSocketServer } = require("ws");
const { spawnSync } = require("node:child_process");

const { generateRealtimeTtsMp3 } = require("../src/services/realtimeTts");
const { generatePodcastTtsAudio } = require("../src/services/podcast_tts");
const { generateTtsAudioBuffer } = require("../src/services/textToSpeechService");

const pcm = Buffer.alloc(24_000 / 4 * 2);
for (let n = 0; n < pcm.length / 2; n++) {
  pcm.writeInt16LE(Math.round(1200 * Math.sin(2 * Math.PI * 440 * n / 24_000)), n * 2);
}

const cases = new Map([
  ["Stop early", "incomplete"],
  ["No audio", "empty"],
  ["Wait forever", "hang"],
  ["Disconnect", "disconnect"],
  ["Send provider error", "error"],
  ["Incomplete final sample", "odd"],
]);
const requests = [];
let openSockets = new Set();
let server;
const oldKey = process.env.OPENAI_API_KEY;
const oldBase = process.env.OPENAI_BASE_URL;

function send(ws, event) {
  ws.send(JSON.stringify(event));
}

before(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  process.env.OPENAI_API_KEY = "synthetic-unit-test-only";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  server.on("connection", (ws, req) => {
    openSockets.add(ws);
    ws.once("close", () => openSockets.delete(ws));
    assert.equal(req.url, "/v1/realtime?model=gpt-realtime-2.1-mini");
    assert.equal(req.headers.authorization, "Bearer synthetic-unit-test-only");
    let session;
    ws.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === "session.update") {
        session = event.session;
        assert.equal(session.type, "realtime");
        assert.deepEqual(session.output_modalities, ["audio"]);
        assert.deepEqual(session.audio.output.format, { type: "audio/pcm", rate: 24_000 });
        return send(ws, { type: "session.updated" });
      }
      assert.equal(event.type, "response.create");
      assert.ok(session);
      const { response } = event;
      const { text } = response.input[0].content[0];
      assert.equal(response.conversation, "none");
      assert.equal(response.input[0].role, "user");
      assert.equal(response.input[0].content[0].type, "input_text");
      assert.ok(!response.instructions.includes(text));
      assert.match(response.instructions, /verbatim/);
      requests.push({ text, voice: session.audio.output.voice });
      const scenario = cases.get(text);
      if (scenario === "disconnect") return ws.close(1011);
      if (scenario === "error") return send(ws, { type: "error", error: { code: "rate_limit_exceeded" } });
      if (scenario === "hang") return;
      send(ws, { type: "response.created", response: { id: "resp-a" } });
      if (scenario !== "empty") {
        // PCM chunks need not individually end at an Int16 sample boundary.
        const parts = scenario === "odd" ? [pcm.subarray(0, 3)] : [pcm.subarray(0, 301), pcm.subarray(301)];
        // This response is not ours and must not corrupt the buffer.
        send(ws, { type: "response.output_audio.delta", response_id: "other", delta: "AA==" });
        for (const part of parts) {
          send(ws, { type: "response.output_audio.delta", response_id: "resp-a", delta: part.toString("base64") });
        }
      }
      send(ws, { type: "response.done", response: { id: "resp-a", status: scenario === "incomplete" ? "incomplete" : "completed" } });
    });
  });
});

after(async () => {
  if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = oldKey;
  if (oldBase === undefined) delete process.env.OPENAI_BASE_URL;
  else process.env.OPENAI_BASE_URL = oldBase;
  for (const ws of openSockets) ws.terminate();
  await new Promise((resolve) => server.close(resolve));
});

function assertMp3(audio) {
  assert.ok(Buffer.isBuffer(audio));
  assert.ok(audio.length > 100);
  assert.equal(audio[0], 0xff);
  assert.equal(audio[1] & 0xe0, 0xe0);
}

test("the podcast and review entry points collect streamed PCM and return MP3", async () => {
  const fixtures = [
    [generatePodcastTtsAudio("A narrator line", "Host A"), "A narrator line", "echo"],
    [generatePodcastTtsAudio("Another narrator line", "Host B"), "Another narrator line", "shimmer"],
    [generateTtsAudioBuffer("A study feedback line"), "A study feedback line", "echo"],
  ];
  const buffers = await Promise.all(fixtures.map(async ([result]) => {
    const audio = await result;
    assertMp3(audio);
    return audio;
  }));
  for (const [, text, voice] of fixtures) assert.ok(requests.find((r) => r.text === text && r.voice === voice));
  const decoded = spawnSync("ffmpeg", ["-v", "error", "-f", "mp3", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: buffers[0] });
  if (decoded.error?.code !== "ENOENT") {
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    assert.ok(decoded.stdout.length >= pcm.length);
    assert.ok(decoded.stdout.some((byte) => byte !== 0));
  }
});

test("rejects partial, missing and malformed audio rather than returning a corrupt MP3", async () => {
  await assert.rejects(generateRealtimeTtsMp3("Stop early", "echo", "Speak clearly."), /did not complete/);
  await assert.rejects(generateRealtimeTtsMp3("No audio", "echo", "Speak clearly."), /empty or incomplete PCM/);
  await assert.rejects(generateRealtimeTtsMp3("Incomplete final sample", "echo", "Speak clearly."), /empty or incomplete PCM/);
});

test("rejects an upstream error cleanly so the review controller can fall back", async () => {
  await assert.rejects(generateTtsAudioBuffer("Send provider error"), /rate_limit_exceeded/);
  await assert.rejects(generateRealtimeTtsMp3("Disconnect", "echo", "Speak clearly."), /closed before completion/);
});

test("times out, releases the socket, and refuses blank input without connecting", async () => {
  await assert.rejects(generateRealtimeTtsMp3("Wait forever", "echo", "Speak clearly.", 150), /timed out/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(openSockets.size, 0);
  const beforeRequests = requests.length;
  await assert.rejects(generateRealtimeTtsMp3("  ", "echo", "Speak clearly."), /empty text/);
  assert.equal(requests.length, beforeRequests);
});

test("rejects remote plaintext before opening a connection", async () => {
  const base = process.env.OPENAI_BASE_URL;
  try {
    for (const address of ["http://example.invalid/v1", "ws://127.0.0.2/v1"]) {
      process.env.OPENAI_BASE_URL = address;
      await assert.rejects(
        generateRealtimeTtsMp3("Narrate this", "echo", "Speak clearly."),
        /requires a secure URL outside loopback/,
      );
    }
  } finally {
    process.env.OPENAI_BASE_URL = base;
  }
});
