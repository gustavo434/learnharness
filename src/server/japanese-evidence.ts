import type { JapaneseAttempt, JapaneseProfile } from "../core/japanese.ts";
import type { QuerySavedSessions } from "../core/session-evidence.ts";

// One static, read-only query. Only the submitted answer or final practice
// work is relevant here. Never fetch hidden solutions, private notes, side
// conversation text, session titles or arbitrary chat messages.
const recentPracticeSql = `
WITH attempts AS (
	SELECT a.session_id, a.message_index, a.part_index, a.at_ms,
		q.message_index AS posed, q.message_id AS pose_id, q.tool, q.question_type,
		concat_ws(char(10), q.text, q.context) AS task,
		coalesce(w.message_index, a.message_index) AS submitted,
		CASE WHEN a.kind = 'outcome' THEN w.text ELSE coalesce(a.text, a.other_text,
			(SELECT group_concat(json_extract(value, '$.label'), ', ') FROM json_each(a.choices_json)))
		END AS response,
		a.correct, a.dont_know, a.outcome, a.rung,
		CASE WHEN a.kind = 'outcome' THEN a.text ELSE (
			SELECT CASE WHEN next.kind = 'tutor_text' THEN next.text END FROM events next
			WHERE next.session_id = a.session_id AND next.message_index > a.message_index
			ORDER BY next.message_index, next.part_index LIMIT 1
		) END AS feedback
	FROM events a JOIN events q ON q.session_id = a.session_id
		AND q.message_index = a.pose_message_index AND q.part_index = a.pose_part_index
	LEFT JOIN events w ON a.kind = 'outcome' AND w.session_id = a.session_id AND w.kind = 'work'
		AND w.message_index = (
			SELECT max(work.message_index) FROM events work
			WHERE work.session_id = a.session_id AND work.kind = 'work'
				AND work.pose_message_index = q.message_index AND work.pose_part_index = q.part_index
				AND work.message_index BETWEEN q.message_index AND a.message_index
		)
	WHERE a.dismissed IS NOT 1 AND (
		(a.kind = 'answer' AND q.kind = 'question' AND q.tool IN ('recall','explain','probe','quiz'))
		OR (a.kind = 'outcome' AND q.kind = 'problem' AND q.tool = 'problem'
			AND a.outcome IN ('solved','solvedWithHints','surrendered'))
	)
)
SELECT session_id, date(at_ms / 1000, 'unixepoch'), tool, substr(task,1,160), substr(response,1,160),
	correct, dont_know, outcome, rung, substr(feedback,1,160),
	(SELECT substr(h.text,1,100) FROM events h WHERE h.session_id = a.session_id
		AND h.kind = 'tutor_text' AND h.message_index > a.posed AND h.message_index < a.submitted
		ORDER BY h.message_index DESC, h.part_index DESC LIMIT 1),
	question_type = 'check' OR EXISTS (
		SELECT 1 FROM side_messages s WHERE s.session_id = a.session_id AND s.role = 'assistant'
			AND s.at_ms <= a.at_ms
			AND s.anchor_message_id = a.pose_id
	)
FROM attempts a
WHERE (response IS NOT NULL OR dont_know = 1 OR correct IS NOT NULL OR outcome = 'surrendered')
	AND (task GLOB '*[ぁ-ゖァ-ヺ]*' OR response GLOB '*[ぁ-ゖァ-ヺ]*'
		OR task LIKE '%in Japanese%' OR task LIKE '%日本語%' OR task LIKE '%kanji%'
		OR ((task GLOB '*[一-龯]*' OR response GLOB '*[一-龯]*') AND EXISTS (
			SELECT 1 FROM events start WHERE start.session_id = a.session_id AND start.kind = 'learner_text'
				AND start.message_index < a.posed AND (start.text LIKE '%Japanese%' OR start.text LIKE '%日本語%' OR start.text GLOB '*[ぁ-ゖァ-ヺ]*')
		)))
ORDER BY at_ms DESC, session_id, message_index DESC, part_index DESC
LIMIT 7`;

const excerpt = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;

export async function recentJapanesePractice(chatId: string, query: QuerySavedSessions): Promise<JapaneseProfile["recentPractice"]> {
	try {
		const { rows, coverage, truncated } = await query(recentPracticeSql, AbortSignal.timeout(1500));
		const attempts: JapaneseAttempt[] = [];
		for (const [source, date, tool, task, response, correct, unknown, outcome, rung, feedback, hint, support] of rows) {
			if (source === chatId || typeof task !== "string" || typeof tool !== "string") continue;
			attempts.push({
				date: excerpt(date), tool, task, response: excerpt(response),
				correct: correct === 1 ? true : correct === 0 ? false : undefined,
				dontKnow: unknown === 1 || undefined, outcome: excerpt(outcome),
				hintRung: excerpt(rung), hint: excerpt(hint), feedback: excerpt(feedback),
				possibleSupport: support === 1 || undefined,
			});
		}
		if (!attempts.length) return;
		return { attempts: attempts.slice(0, 6), partial: !coverage.complete || Object.values(truncated).some(Boolean) || attempts.length > 6 };
	} catch {
		// A busy, slow or unavailable evidence worker must never block a lesson.
		return undefined;
	}
}
