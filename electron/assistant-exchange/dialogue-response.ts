import { MAX_TURN_BYTES } from './assistant-binding';

export interface AssistantObservation {
  text: string;
  sourceRef: string;
}

export interface AssistantAssumption {
  text: string;
}

export interface AssistantQuoteRef {
  start: number;
  end: number;
}

export interface AssistantMeasurement {
  kind: 'kr-measurement';
  krRef: string;
  quoteRef: AssistantQuoteRef;
  value: number;
}

export interface AssistantDialogueResponse {
  observations: AssistantObservation[];
  assumptions: AssistantAssumption[];
  proposals: AssistantMeasurement[];
}

export const hasOnlyFields = (
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));

export const isDialogueText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const parseList = <T>(
  value: unknown,
  parse: (item: unknown) => T | undefined,
): T[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parsed: T[] = [];
  for (const item of value) {
    const entry = parse(item);
    if (!entry) {
      return undefined;
    }
    parsed.push(entry);
  }
  return parsed;
};

const parseObservation = (
  item: unknown,
  krRef: string | undefined,
): AssistantObservation | undefined => {
  if (
    hasOnlyFields(item, ['text', 'sourceRef']) &&
    isDialogueText(item.text) &&
    typeof item.sourceRef === 'string' &&
    item.sourceRef === krRef
  ) {
    return { text: item.text, sourceRef: item.sourceRef };
  }
  return undefined;
};

const parseAssumption = (item: unknown): AssistantAssumption | undefined =>
  hasOnlyFields(item, ['text']) && isDialogueText(item.text)
    ? { text: item.text }
    : undefined;

const parseQuote = (item: unknown, input: string): AssistantQuoteRef | undefined => {
  if (
    hasOnlyFields(item, ['start', 'end']) &&
    typeof item.start === 'number' &&
    Number.isSafeInteger(item.start) &&
    typeof item.end === 'number' &&
    Number.isSafeInteger(item.end) &&
    item.start >= 0 &&
    item.start < item.end &&
    item.end <= input.length
  ) {
    return { start: item.start, end: item.end };
  }
  return undefined;
};

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

const decimalIdentity = (literal: string): string | undefined => {
  const match = DECIMAL.exec(literal);
  if (!match) {
    return undefined;
  }
  const [, sign, integer, fraction = '', exponent = '0'] = match;
  const digits = (integer + fraction).replace(/^0+/, '');
  if (!integer && !fraction) {
    return undefined;
  }
  if (!digits) {
    return '0';
  }
  const significant = digits.replace(/0+$/, '');
  const power = Number(exponent) - fraction.length + digits.length - significant.length;
  return `${sign === '-' ? '-' : ''}${significant}e${String(power)}`;
};

const exactMeasurement = (
  input: string,
  { start, end }: AssistantQuoteRef,
): number | undefined => {
  const excerpt = input.slice(start, end);
  // A range inside another numeric token cannot establish a separate measurement.
  if (
    /(?:[\d.eE+-]|\d,)$/.test(input.slice(0, start)) ||
    /^(?:\d|[.,]\d|[eE][+-]?\d)/.test(input.slice(end))
  ) {
    return undefined;
  }
  const value = Number(excerpt);
  // Compare decimal forms as well: conversion alone can round or underflow a quote.
  if (
    !Number.isFinite(value) ||
    (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
    decimalIdentity(excerpt) !== decimalIdentity(String(value))
  ) {
    return undefined;
  }
  return value;
};

const parseMeasurement = (
  item: unknown,
  input: string,
  krRef: string | undefined,
): AssistantMeasurement | undefined => {
  if (
    !krRef ||
    !hasOnlyFields(item, ['kind', 'krRef', 'quoteRef', 'value']) ||
    item.kind !== 'kr-measurement' ||
    item.krRef !== krRef ||
    typeof item.value !== 'number'
  ) {
    return undefined;
  }
  const quoteRef = parseQuote(item.quoteRef, input);
  const value = quoteRef && exactMeasurement(input, quoteRef);
  if (!quoteRef || value === undefined || value !== item.value) {
    return undefined;
  }
  return { kind: 'kr-measurement', krRef, quoteRef, value };
};

const parseDialogueResponse = (
  bytes: unknown,
  input: string,
  krRef: string | undefined,
  ownerInput: boolean,
): AssistantDialogueResponse | undefined => {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_TURN_BYTES) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    );
    if (!hasOnlyFields(value, ['observations', 'assumptions', 'proposals'])) {
      return undefined;
    }
    const observations = parseList(value.observations, (item) =>
      parseObservation(item, krRef),
    );
    const assumptions = parseList(value.assumptions, parseAssumption);
    const proposals = parseList(value.proposals, (item) =>
      parseMeasurement(item, input, ownerInput ? krRef : undefined),
    );
    if (!observations || !assumptions || !proposals) {
      return undefined;
    }
    const unique = new Map(
      proposals.map((proposal) => [
        `${String(proposal.quoteRef.start)}:${String(proposal.quoteRef.end)}`,
        proposal,
      ]),
    );
    return { observations, assumptions, proposals: [...unique.values()] };
  } catch {
    return undefined;
  }
};

export type DialogueResponseFailure = {
  status: 'failed';
  reason: 'redirect' | 'provider-error' | 'invalid-response' | 'incomplete-response';
};

type DialogueReply =
  | { response: AssistantDialogueResponse }
  | { failure: DialogueResponseFailure };

export const readDialogueReply = (
  raw: unknown,
  input: string,
  krRef: string | undefined,
  ownerInput: boolean,
): DialogueReply => {
  if (hasOnlyFields(raw, ['status']) && raw.status === 'incomplete') {
    return { failure: { status: 'failed', reason: 'incomplete-response' } };
  }
  if (
    !hasOnlyFields(raw, ['status', 'body']) ||
    typeof raw.status !== 'number' ||
    !Number.isInteger(raw.status)
  ) {
    return { failure: { status: 'failed', reason: 'invalid-response' } };
  }
  if (raw.status < 200 || raw.status >= 300) {
    return {
      failure: {
        status: 'failed',
        reason: raw.status >= 300 && raw.status < 400 ? 'redirect' : 'provider-error',
      },
    };
  }
  const response = parseDialogueResponse(raw.body, input, krRef, ownerInput);
  return response
    ? { response }
    : { failure: { status: 'failed', reason: 'invalid-response' } };
};
