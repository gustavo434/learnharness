import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-japanese-turn-"));
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
process.env.OPENROUTER_API_KEY = "fake-test-provider-key";
const token = "fake-wanikani-turn-token";
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = new URL(String(input));
	assert.equal(url.origin, "https://api.wanikani.com");
	assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`);
	const now = new Date().toISOString();
	if (url.pathname === "/v2/user") return Response.json({ object: "user", data: { id: "fixture", level: 19, subscription: { max_level_granted: 60 } } });
	let data: unknown[] = [];
	if (url.pathname === "/v2/assignments") data = [{ object: "assignment", data: { subject_id: 1, subject_type: "vocabulary", srs_stage: 2, hidden: false, started_at: now, available_at: now, burned_at: null } }];
	if (url.pathname === "/v2/subjects") data = [{ id: 1, object: "vocabulary", data: { characters: "寄る", level: 1, hidden_at: null, meanings: [{ meaning: "stop by", accepted_answer: true, primary: true }], readings: [{ reading: "よる", accepted_answer: true, primary: true }] } }];
	return Response.json({ object: "collection", data, pages: { next_url: null } });
};
after(() => { globalThis.fetch = original; });

const { japaneseResponse } = await import("../src/server/japanese.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { newAnswerResult, newGraphContextMessage, newUserMessage } = await import("../src/core/native-messages.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { createPracticeAgent, createProberAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn, settledTurnResponse } = await import("../src/server/turn-runs.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");

async function japaneseCommand(body: object) {
	const response = await japaneseResponse(new Request("http://localhost/api/japanese", {
		method: "POST", headers: { origin: "http://localhost", "x-learnharness-japanese": "1", "content-type": "application/json" },
		body: JSON.stringify(body),
	}));
	assert.equal(response.status, 200);
	return response.json();
}

function newSession(kind?: "practice") {
	const { id } = chatStore.createChat("Japanese fixture", kind);
	chatStore.saveSettings(id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	return id;
}

async function textTurn(chatId: string, text: string, reply = fauxAssistantMessage("始めましょう。")) {
	const faux = createFauxCore({});
	let sentPrompt = "";
	faux.setResponses([(context) => {
		sentPrompt = getCurrentSystemPrompt(context.messages);
		return reply;
	}]);
	const response = await handleChatRequest(new Request("http://localhost/api/chat", {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId, input: { type: "text", text } }),
	}), (options) => {
		const opts = { ...options, engine: { model: faux.getModel(), streamFn: faux.streamSimple } };
		return chatStore.getChat(chatId)!.kind === "practice"
			? createPracticeAgent({ chatId, chatStore }, opts)
			: createProberAgent({ chatId, chatStore, jobStore, deliver: () => {}, spawn: () => {} }, opts);
	});
	assert.equal(response.status, 200, await response.text());
	const turn = runningTurn(chatId);
	if (turn) await new Response(turn.subscribe()).text();
	else await settledTurnResponse(chatId).text();
	assert.ok(sentPrompt, "the model received a system prompt");
	return sentPrompt;
}

test("actual turn composition supplies current WaniKani context to the model and persists no token or snapshot", async () => {
	assert.equal((await japaneseCommand({ action: "connect", token })).wanikani.state, "ready");
	const chatId = newSession();
	const recall = fauxToolCall("recall", { question: "日本語で、今晩の予定を一文で教えてください。", correctAnswer: "Example: 買い物に行きます。Accept any natural statement of an evening plan." });
	const sentPrompt = await textTurn(chatId, "Start a short Japanese session", fauxAssistantMessage([recall], { stopReason: "toolUse" }));
	assert.match(sentPrompt, /寄る/);
	assert.match(sentPrompt, /natural alternative wording/);
	assert.match(sentPrompt, /## Evidence from saved sessions/);
	assert.doesNotMatch(sentPrompt, new RegExp(token));
	const saved = JSON.stringify(chatStore.getChat(chatId));
	assert.match(saved, /日本語で/);
	assert.doesNotMatch(saved, new RegExp(token));
	assert.doesNotMatch(saved, /WaniKani material preferences/);
});

test("only the opening turn of an enabled lesson or practice session receives past attempts alongside WaniKani", async () => {
	assert.equal((await japaneseCommand({ action: "connect", token })).wanikani.state, "ready");
	const prior = newSession();
	const question = "「寄る」を使って帰り道の予定を説明してください。";
	const answer = "帰りに本屋を寄ります。";
	const feedback = "寄る takes the destination particle に here.";
	const recall = fauxToolCall("recall", { question, correctAnswer: "Use a natural destination particle." });
	chatStore.saveMessages(prior, [
		newUserMessage("日本語の練習"),
		{ ...fauxAssistantMessage([recall], { stopReason: "toolUse" }), id: "past-question" },
		newAnswerResult(recall.id, recall.name, { kind: "explain", questionText: question, text: answer, answers: [], dontKnow: false, answeredAt: new Date().toISOString() }),
		{ ...fauxAssistantMessage(feedback), id: "past-feedback" },
	]);
	for (const kind of [undefined, "practice"] as const) {
		const chatId = newSession(kind);
		if (kind === "practice") chatStore.saveMessages(chatId, [newGraphContextMessage([{ id: "p1", name: "寄る", statement: "To stop by" }], [])]);
		const opened = await textTurn(chatId, "Practice making plans in Japanese.");
		assert.match(opened, /WaniKani material preferences/);
		assert.match(opened, /"possibleOverlapWithAttempts":\[1\]/);
		assert.ok(opened.includes(answer));
		assert.ok(opened.includes(feedback));
		const continued = await textTurn(chatId, "Let's keep going.");
		assert.match(continued, /WaniKani material preferences/);
		const saved = JSON.stringify(chatStore.getChat(chatId));
		for (const excerpt of [answer, feedback]) {
			assert.ok(!continued.includes(excerpt), "a follow-up omits the prior session excerpts");
			assert.ok(!saved.includes(excerpt), "automatic excerpts stay out of the new transcript");
		}
	}

	writeSettings({ agent: { tools: { query_sessions: false } } });
	const noHistory = await textTurn(newSession(), "Practice making plans in Japanese.");
	assert.match(noHistory, /WaniKani material preferences/);
	assert.doesNotMatch(noHistory, /query_sessions|possibleOverlapWithAttempts|Saved Japanese attempts/);
	assert.ok(!noHistory.includes(answer) && !noHistory.includes(feedback));

	writeSettings({ agent: { tools: { query_sessions: true } } });
	await japaneseCommand({ action: "settings", settings: { enabled: false, defaultMinutes: 20, interests: [] } });
	const noJapanese = await textTurn(newSession(), "Practice making plans in Japanese.");
	assert.match(noJapanese, /query_sessions/);
	assert.doesNotMatch(noJapanese, /personal Japanese tutor|WaniKani material preferences/);
	assert.ok(!noJapanese.includes(answer) && !noJapanese.includes(feedback));
});

test("unreadable Japanese preferences refuse before a turn starts and do not strand liveness", async () => {
	const record = chatStore.createChat("Corrupt preferences fixture");
	chatStore.saveSettings(record.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	fs.writeFileSync(path.join(directory, "data/japanese/settings.json"), "broken");
	const response = await handleChatRequest(new Request("http://localhost/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: record.id, input: { type: "text", text: "Start Japanese" } }) }));
	assert.equal(response.status, 503);
	assert.match(await response.text(), /Japanese preferences could not be loaded/);
	assert.equal(isTurnRunning(record.id), false);
	assert.equal(chatStore.getChat(record.id)!.messages.length, 0);
});
