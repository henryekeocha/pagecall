import { extractPin, verifyPin } from "../tools/pin";

const PIN_REQUEST =
  /\b(?:pin|confirmation(?:\s+pin|\s+code)?|(?:4|four)[- ]digit|read(?:\s+\w+){0,4}\s+back)\b/i;

const MUTATE_REQUEST =
  /\b(roll\s*backs?|rollback|revert|undo (?:the )?(?:rollout|deploy|release)|scale(?:\s+\w+){0,4}\s+(?:to|up|down)|scale (?:the )?(?:deployment|service|replicas))\b/i;

export function isPinRequest(text: string | null | undefined): boolean {
  if (!text) return false;
  return PIN_REQUEST.test(text);
}

export function callerAskedToMutate(text: string | null | undefined): boolean {
  if (!text) return false;
  return MUTATE_REQUEST.test(text);
}

export function callerGaveWrongPin(
  text: string | null | undefined,
  expectedPin: string,
): boolean {
  const spoken = extractPin(text);
  if (!spoken) return false;
  return !verifyPin(spoken, expectedPin).ok;
}

export function pinRepeatAllowed(options: {
  callerText: string | null | undefined;
  expectedPin: string;
}): boolean {
  return callerAskedToMutate(options.callerText) || callerGaveWrongPin(options.callerText, options.expectedPin);
}

export function splitSpokenSentences(text: string): { complete: string[]; rest: string } {
  const complete: string[] = [];
  let rest = text;
  const boundary = /[.!?](?:\s+|$)/;
  while (rest) {
    const match = boundary.exec(rest);
    if (!match || match.index === undefined) break;
    const end = match.index + match[0].length;
    complete.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return { complete, rest };
}

export function stripPinRequests(text: string): string {
  const { complete, rest } = splitSpokenSentences(text);
  const kept = complete.filter((sentence) => !isPinRequest(sentence));
  if (rest && !isPinRequest(rest)) kept.push(rest);
  return kept.join("").replace(/\s+/g, " ").trim();
}

export function mightBePinRequest(text: string): boolean {
  return /\b(pin|digit|confirm|confirmation|read back|four)\b/i.test(text);
}
