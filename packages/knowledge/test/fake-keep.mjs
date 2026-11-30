import { randomUUID } from 'node:crypto';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { createKnowledgeSearch } from '../dist/index.js';

export function createChunkSearchIndex(runtime) {
  return {
    configured: () => true,
    async held(_tx, publications) {
      return new Set(publications.map(publication => publication.documentId));
    },
    async search(workspaceId, query, documentIds) {
      if (!documentIds.length) return [];
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const docs = qualified(tx.schema, 'tf_knowledge_documents');
        const pubs = qualified(tx.schema, 'tf_knowledge_publications');
        const chunks = qualified(tx.schema, 'tf_knowledge_chunks');
        const { rows } = await tx.client.query(
          `SELECT d.id AS document_id, p.id AS publication_id, c.ordinal, c.content
             FROM ${docs} d
             JOIN ${pubs} p ON p.id = d.current_publication_id
             JOIN ${chunks} c ON c.publication_id = p.id
            WHERE d.id = ANY($1::uuid[])`,
          [documentIds],
        );
        const hits = [];
        for (const row of rows) {
          const text = String(row.content ?? '').toLowerCase();
          const score = words.filter(word => text.includes(word)).length;
          if (!score) continue;
          hits.push({
            documentId: row.document_id,
            publicationId: row.publication_id,
            ordinal: Number(row.ordinal),
            score,
          });
        }
        return hits.sort((a, b) => b.score - a.score);
      });
    },
  };
}

export function keepBackedSearch({ runtime, ...options }) {
  const index = createChunkSearchIndex(runtime);
  const search = createKnowledgeSearch({ runtime, ...options, index });
  return {
    index,
    search,
    deliver: async () => {},
    query: (workspaceId, userId, query, filters) =>
      search.search(workspaceId, userId, {
        kind: 'submitted',
        commandId: randomUUID(),
        query,
        ...(filters ? { filters } : {}),
      }),
  };
}
