import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { newAnswerResult, newThinkingMessage, newUserMessage, type LhMessage } from "../src/core/native-messages.ts";
import { recentJapanesePractice } from "../src/server/japanese-evidence.ts";
import { assistedPractice, legacyRecall } from "./helpers/session-query-fixtures.ts";

const data = await mkdtemp(path.join(tmpdir(), "lh-japanese-evidence-"));
process.env.LH_DATA_DIR = data;
const { querySavedSessions } = await import("../src/server/session-query/evidence.ts");
const chats = path.join(data, "chats");
await mkdir(chats);
test.after(() => rm(data, { recursive: true, force: true }));
const file = (id: string) => path.join(chats, id + ".json");

function saveQuestion(id: string, question: string, answer: object, quiz = false) {
	const call = fauxToolCall(quiz ? "quiz" : "recall", {
		question, correctAnswer: "private rubric",
		...(quiz ? { type: "check", nodeId: "meaning", options: ["school", "station"] } : {}),
	});
	const messages = [
		newUserMessage("Japanese vocabulary practice"),
		{ ...fauxAssistantMessage([call], { stopReason: "toolUse" }), id: "question" },
		newAnswerResult(call.id, call.name, {
			kind: quiz ? "quiz" : "explain", questionText: question, questionType: quiz ? "check" : undefined,
			answers: [], dontKnow: false, note: "private note", committed: "private rubric", ...answer,
		}),
		{ ...fauxAssistantMessage("Check the reading."), id: "feedback" },
	];
	return writeFile(file(id), JSON.stringify({ ...legacyRecall, id, messages }));
}

test("recovers native answers without scoring free text, leaking notes or retaining deleted sessions", async () => {
	await saveQuestion("free", "「橋」を読んでください。", { text: "はし" });
	await saveQuestion("quiz", "What does 学校 mean?", { answers: [{ index: 2, label: "station" }], correct: false }, true);
	await saveQuestion("skip", "これは何？", { dismissed: true });
	await writeFile(file(legacyRecall.id), JSON.stringify({ ...legacyRecall, title: "Japanese" }));
	const result = await recentJapanesePractice("new", querySavedSessions);
	assert.equal(result?.partial, false);
	assert.equal(result.attempts.length, 2);
	const quiz = result.attempts.find(a => a.tool === "quiz");
	assert.equal(quiz?.task, "What does 学校 mean?");
	assert.equal(quiz.response, "station");
	assert.equal(quiz.correct, false);
	assert.equal(quiz.possibleSupport, true);
	const free = result.attempts.find(a => a.tool === "recall");
	assert.equal(free?.response, "はし");
	assert.equal(free.correct, undefined);
	assert.equal(free.feedback, "Check the reading.");
	assert.doesNotMatch(JSON.stringify(result), /derivative|private|fixture|これは何/i);

	await unlink(file("free"));
	assert.equal(await recentJapanesePractice("quiz", querySavedSessions), undefined);
	await unlink(file("quiz"));
	assert.equal(await recentJapanesePractice("new", querySavedSessions), undefined);
});

test("practice pairs the final work with its preceding hint and the verdict", async () => {
	const practice = structuredClone(assistedPractice);
	const problem = fauxToolCall("problem", { statement: "「駅」を使ってください。", mode: "composition", modelSolution: "private" });
	const conclude = fauxToolCall("conclude", { outcome: "solvedWithHints", rung: "R1", verdict: "Natural after a cue." });
	const say = (text: string, id: string) => ({ ...fauxAssistantMessage(text), id });
	const ack = (call: typeof problem): LhMessage => ({
		role: "toolResult", id: call.name + "-ack", timestamp: Date.now(),
		toolCallId: call.id, toolName: call.name, content: [], details: null, isError: false,
	});
	practice.messages = [
		{ ...fauxAssistantMessage([problem], { stopReason: "toolUse" }), id: "pose" }, ack(problem),
		newThinkingMessage(problem.id, "A hint please"), say("Try a destination particle.", "hint"),
		newThinkingMessage(problem.id, "駅に行きます。"), say("Correct!", "after-work"),
		{ ...fauxAssistantMessage([conclude], { stopReason: "toolUse" }), id: "verdict" }, ack(conclude),
	];
	await writeFile(file(practice.id), JSON.stringify(practice));
	const result = await recentJapanesePractice("new", querySavedSessions);
	const problemAttempt = result?.attempts.find(a => a.tool === "problem");
	assert.equal(problemAttempt?.outcome, "solvedWithHints");
	assert.equal(problemAttempt.response, "駅に行きます。");
	assert.equal(problemAttempt.hintRung, "R1");
	assert.equal(problemAttempt.hint, "Try a destination particle.");
	assert.equal(problemAttempt.feedback, "Natural after a cue.");
	assert.doesNotMatch(JSON.stringify(result), /private|Correct!|hint please/);
	await unlink(file(practice.id));
});

test("bounds prior attempts and marks incomplete coverage without scoring an explicit unknown", async () => {
	for (let i = 0; i < 8; i++) await saveQuestion("unknown_" + i, "「山」の読み方は？" + "あ".repeat(300), { dontKnow: true });
	const result = await recentJapanesePractice("new", querySavedSessions);
	assert.equal(result?.partial, true);
	assert.equal(result.attempts.length, 6);
	for (const attempt of result.attempts) {
		assert.equal(attempt.task.length, 160);
		assert.equal(attempt.dontKnow, true);
		assert.equal(attempt.correct, undefined);
		assert.equal(attempt.response, undefined);
	}
});

test("uses one bounded lookup and falls back gracefully when the worker is unavailable", async () => {
	let calls = 0;
	const result = await recentJapanesePractice("new", async (_sql, signal) => {
		if (signal) calls++;
		throw new Error("Another session query is already running");
	});
	assert.equal(calls, 1);
	assert.equal(result, undefined);
});
