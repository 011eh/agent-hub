import type { ApprovalQuestion, QuestionResponse } from "./index.ts";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function decoded(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}
function answerText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(answerText).filter(Boolean).join(", ");
  const answers = object(value).answers;
  return Array.isArray(answers) ? answerText(answers) : "";
}

export function questionTool(name: string): boolean {
  return /(?:^|[./])(?:AskUserQuestion|request_user_input(?:_async)?)$/.test(name);
}

export function approvalQuestions(input: unknown): ApprovalQuestion[] | undefined {
  const list = object(decoded(input)).questions;
  if (!Array.isArray(list)) return;
  const questions = list.map(object).flatMap(value => {
    const question = typeof value.question === "string" ? value.question : value.title;
    if (typeof question !== "string" || !question.trim()) return [];
    return [{
      question,
      ...(typeof value.id === "string" ? { id: value.id } : {}),
      ...(typeof value.header === "string" && value.header ? { header: value.header } : {}),
      ...(value.multiSelect === true ? { multiSelect: true } : {}),
      options: (Array.isArray(value.options) ? value.options : []).map(option => typeof option === "string" ? { label: option } : object(option)).filter(option => typeof option.label === "string" && option.label).map(option => ({
        label: option.label as string, ...(typeof option.description === "string" && option.description ? { description: option.description } : {}),
      })),
    }];
  });
  return questions.length ? questions : undefined;
}

/** Keeps structured answers intact, including notes that are absent from the tool's display text. */
export function questionResponse(value: unknown, failed = false): QuestionResponse {
  const result = object(decoded(value));
  const notes = Object.fromEntries(Object.entries(object(result.annotations)).flatMap(([key, annotation]) => {
    const note = typeof annotation === "string" ? annotation : object(annotation).notes;
    return typeof note === "string" && note ? [[key, note]] : [];
  }));
  const answers = Object.fromEntries(Object.entries(object(result.answers)).map(([key, answer]) => {
    const values = object(answer).answers;
    if (!Array.isArray(values)) return [key, answerText(answer)];
    const note = values.filter((value): value is string => typeof value === "string" && value.startsWith("user_note:")).map(value => value.slice("user_note:".length).trim()).join("\n");
    if (note) notes[key] = note;
    return [key, answerText(values.filter(value => typeof value !== "string" || !value.startsWith("user_note:")))];
  }));
  const display = typeof value === "string" ? value : "";
  // Older Claude indexes retained only the textual result. Both CLI phrasings use quoted question/answer pairs.
  if (!Object.keys(answers).length && /^(?:User has answered your questions|Your questions have been answered|The user answered):/.test(display)) {
    for (const match of display.matchAll(/"((?:\\.|[^"\\])*)"\s*=\s*"((?:\\.|[^"\\])*)"/g)) {
      const unquote = (text: string) => { try { return JSON.parse(`"${text}"`) as string; } catch { return text; } };
      answers[unquote(match[1]!)] = unquote(match[2]!);
    }
  }
  const status = String(result.status ?? "");
  const decision = Object.values(answers).some(Boolean) || Object.values(notes).some(Boolean) ? "accept"
    : /cancel|interrupt|abort/i.test(status) || /^(?:\[Request interrupted|Cancel(?:led|ed) by user|User (?:cancelled|canceled|aborted)|request_user_input was cancel(?:led|ed) before)/i.test(display) ? "cancel"
    : failed || /declin|reject/i.test(status) || /^(?:Declined by user|User declined|The user doesn't want to proceed)/i.test(display) ? "decline"
    : Object.hasOwn(result, "answers") ? "decline" : undefined;
  return { ...(decision ? { decision } : {}), ...(Object.keys(answers).length ? { answers } : {}), ...(Object.keys(notes).length ? { notes } : {}) };
}

export function answersByQuestion(response: QuestionResponse, questions: ApprovalQuestion[]): QuestionResponse {
  const keyFor = (key: string) => questions.find(question => question.id === key)?.question ?? key;
  return { ...response,
    ...(response.answers ? { answers: Object.fromEntries(Object.entries(response.answers).map(([key, value]) => [keyFor(key), value])) } : {}),
    ...(response.notes ? { notes: Object.fromEntries(Object.entries(response.notes).map(([key, value]) => [keyFor(key), value])) } : {}),
  };
}
