import { extractPin, verifyPin } from "../tools/pin";

const PIN_ASK =
  /\b(?:(?:please\s+)?(?:read|say|tell|repeat|give|confirm)\b[\s\S]{0,48}\b(?:pin|(?:4|four)[- ]digits?)|(?:what(?:'s| is)|need|require)\b[\s\S]{0,24}\b(?:pin|(?:4|four)[- ]digit)|(?:4|four)[- ]digit(?:\s+\w+){0,4}\s+pin)\b/i;

const MUTATE_REQUEST =
  /\b(roll(?:\s+it|\s+that|\s+this)?\s*back|rollback|revert|undo (?:the )?(?:rollout|deploy|release)|scale(?:\s+\w+){0,4}\s+(?:to|up|down)|scale (?:the )?(?:deployment|service|replicas))\b/i;

export function isPinRequest(text: string | null | undefined): boolean {
  if (!text) return false;
  return PIN_ASK.test(text);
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

export function pinAskAllowed(options: {
  callerText: string | null | undefined;
  expectedPin: string;
}): boolean {
  return pinRepeatAllowed(options);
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

export function isPinFollowOn(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\b(read that back|read it back|say that again|those (?:four )?digits|that pin)\b/i.test(text);
}

export function stripPinRequests(text: string): string {
  const { complete, rest } = splitSpokenSentences(text);
  const kept: string[] = [];
  let dropFollowOn = false;
  for (const sentence of complete) {
    if (isPinRequest(sentence) || looksLikePinAskFragment(sentence)) {
      dropFollowOn = true;
      continue;
    }
    if (dropFollowOn && isPinFollowOn(sentence)) continue;
    dropFollowOn = false;
    kept.push(sentence);
  }
  if (rest && !isPinRequest(rest) && !(dropFollowOn && isPinFollowOn(rest))) kept.push(rest);
  return kept.join("").replace(/\s+/g, " ").trim();
}

export function looksLikePinAskFragment(text: string): boolean {
  return (
    isPinRequest(text) ||
    /\b(pin|(?:4|four)[- ]digit|read me|read back|need the|waiting on the)\b/i.test(text)
  );
}
