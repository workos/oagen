import type { Service } from '../ir/types.js';
import type { Change, ServiceRemoved } from './types.js';
import { WHOLE, classified } from './breaking-parts.js';
import { descriptionShift } from './classify.js';
import { diffOperations, type DocumentServers } from './operations.js';
import type { DocumentSecurity } from './security.js';
import type { DocumentShapes } from './shapes.js';

/**
 * `documentServers` — the two documents' `servers` — lets `diffOperations`
 * resolve what each operation is actually served from, `documentSecurity` —
 * their `security` — what its requests must carry, and `shapes` — their
 * named types — whether two paired bodies are one shape whatever their
 * names; `diffSpecs` passes all three, a direct caller may leave any out.
 */
export function diffServices(
  oldServices: Service[],
  newServices: Service[],
  documentServers?: DocumentServers,
  documentSecurity?: DocumentSecurity,
  shapes?: DocumentShapes,
): Change[] {
  const changes: Change[] = [];
  const oldByName = new Map(oldServices.map((s) => [s.name, s]));
  const newByName = new Map(newServices.map((s) => [s.name, s]));

  for (const [name] of newByName) {
    if (!oldByName.has(name)) {
      changes.push({ kind: 'service-added', name, classification: 'additive' });
    }
  }

  for (const [name] of oldByName) {
    if (!newByName.has(name)) {
      changes.push(classified<ServiceRemoved>({ kind: 'service-removed', name }, WHOLE));
    }
  }

  for (const [name, newService] of newByName) {
    const oldService = oldByName.get(name);
    if (!oldService) continue;

    // The service's own description — its tag's — before its operations:
    // the text an emitter writes beside the service. Additive always.
    const description = descriptionShift(oldService, newService);
    if (description) {
      changes.push({
        kind: 'service-modified',
        name,
        descriptionChanged: true,
        ...description,
        classification: 'additive',
      });
    }

    changes.push(
      ...diffOperations(name, oldService.operations, newService.operations, documentServers, documentSecurity, shapes),
    );
  }

  return changes;
}
