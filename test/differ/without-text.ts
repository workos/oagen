import { diffSpecs } from '../../src/differ/diff.js';
import type { Change } from '../../src/differ/types.js';
import type { ApiSpec, Operation, Webhook } from '../../src/ir/types.js';

/** Takes the `description` off each node of a list. */
function undescribe(nodes: ReadonlyArray<{ description?: string }> | undefined): void {
  for (const node of nodes ?? []) delete node.description;
}

/** A webhook or a callback: its own text, that of its parameters, and its callbacks. */
function stripReceived(node: Webhook): void {
  delete node.summary;
  delete node.description;
  for (const params of [node.headerParams, node.queryParams, node.cookieParams]) undescribe(params);
  for (const callback of node.callbacks ?? []) stripReceived(callback);
}

/** An operation: its own text, and that of its parameters, response headers, list envelope fields and callbacks. */
function stripOperation(op: Operation): void {
  delete op.summary;
  delete op.description;
  for (const params of [op.pathParams, op.queryParams, op.headerParams, op.cookieParams]) undescribe(params);
  // A header of each response entry that `oagen diff` pairs.
  undescribe(op.responseHeaders);
  for (const entry of [...(op.successResponses ?? []), ...op.errors, ...(op.rangeResponses ?? [])]) {
    undescribe(entry.headers);
  }
  undescribe(op.defaultResponse?.headers);
  undescribe(op.pagination?.envelopeFields);
  for (const callback of op.callbacks ?? []) stripReceived(callback);
}

/**
 * A copy of `spec` with the text that `oagen diff` compares taken out:
 * the `summary` and the `description` of each service, operation,
 * parameter, response header, model, field, list envelope field, enum,
 * enum value, webhook and callback. The diff of two such copies is what
 * the two documents differ in, text aside.
 *
 * The text is taken off those nodes by name, and off nothing else. A key
 * that a document wrote stays where it is, whatever it is called: a
 * property named `description` in `dependentRequired`, a discriminator
 * value named `summary` in `mapping`. A node that is not in this list
 * keeps its text too, so a text that `oagen diff` starts to compare on
 * such a node shows in `contractChanges` and fails the test that reads it.
 */
export function withoutText(spec: ApiSpec): ApiSpec {
  const copy = structuredClone(spec);
  for (const model of copy.models) {
    delete model.description;
    undescribe(model.fields);
  }
  for (const entry of copy.enums) {
    delete entry.description;
    undescribe(entry.values);
  }
  for (const service of copy.services) {
    delete service.description;
    for (const op of service.operations) stripOperation(op);
  }
  for (const webhook of copy.webhooks ?? []) stripReceived(webhook);
  return copy;
}

/**
 * What `oagen diff` reports between two specs with their text put aside.
 * A test that reads two spellings of one contract compares them through
 * this: the spellings can put a description on different nodes, or one can
 * carry a description that the other does not, and each such difference is
 * an additive text change that the test makes no claim about.
 */
export function contractChanges(oldSpec: ApiSpec, newSpec: ApiSpec): Change[] {
  return diffSpecs(withoutText(oldSpec), withoutText(newSpec)).changes;
}

/**
 * The exit code `oagen diff` gives for two specs that have one contract
 * (`contractChanges` is empty): `1` when their text differs, which is then
 * all that the report holds, and `0` when it does not. Never `2`: a text
 * change is additive.
 */
export function textOnlyExit(oldSpec: ApiSpec, newSpec: ApiSpec): 0 | 1 {
  return diffSpecs(oldSpec, newSpec).changes.length > 0 ? 1 : 0;
}
