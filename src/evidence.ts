import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import type { Store } from './store.ts';

export type EvidenceKind = 'web_search' | 'web_fetch' | 'file_read' | 'native_search' | 'finding';

export type EvidenceRow = {
  id: string;
  project_id: string;
  run_id: string;
  code: string;
  kind: EvidenceKind;
  dedupe_key: string;
  title: string;
  source_url: string | null;
  summary: string;
  excerpt: string;
  discovered_by: string | null;
  hit_count: number;
  created_at: string;
  access_key: string;
  access_target: string | null;
  origin_id: string | null;
};

type EvidenceSource = {
  title: string;
  sourceUrl?: string;
  summary?: string;
  excerpt: string;
  accessTarget?: string;
};
type EvidenceKey = { kind: EvidenceKind; key: string; access?: string };
type EvidenceRequest = { projectId: string; runId: string; memberId: string };

export const evidenceCodePattern = /^#E[1-9]\d*$/;

export function summarizeEvidence(text: string, limit = 600): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  const prefix = clean.slice(0, limit - 1);
  const sentenceEnd = Math.max(prefix.lastIndexOf('。'), prefix.lastIndexOf('！'), prefix.lastIndexOf('？'), prefix.lastIndexOf('. '));
  return (sentenceEnd > limit / 2 ? prefix.slice(0, sentenceEnd + 1) : prefix.trimEnd() + '…');
}

export function normalizeEvidenceQuery(query: string): string {
  return query.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function canonicalEvidenceUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(key) || /^(fbclid|gclid|msclkid)$/i.test(key)) url.searchParams.delete(key);
  }
  return url.href;
}

export function fileEvidenceKey(path: string, range: string): { key: string; path: string } {
  const absolute = realpathSync(path);
  const info = statSync(absolute, { bigint: true });
  const normalized = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  return { key: JSON.stringify([normalized, info.ino.toString(), info.size.toString(), info.mtimeNs.toString(), info.ctimeNs.toString(), range]), path: absolute };
}

export function publicWebCacheKey(publicOnly?: boolean, allowedHosts?: string[]): string {
  // v0.7.0 also used its public cache key for requests without public-host verification.
  return JSON.stringify([publicOnly === true ? 'verified-public' : false, [...new Set(allowedHosts ?? [])].sort()]);
}

export function extractNativeSources(answer: string) {
  const links = new Map<string, { url: string; text: string }>();
  for (const match of answer.matchAll(/https?:\/\/[^\s<>"'`()\[\]，。；、]+/gi)) {
    try {
      const url = new URL(match[0].replace(/[.,;!?]+$/, ''));
      const host = url.hostname.replace(/\.$/, '');
      if (url.username || url.password || url.port || !host.includes('.') || isIP(host) ||
          /(?:^|\.)(?:localhost|local|internal|test|example|invalid|onion)$/.test(host) ||
          [...url.searchParams.keys()].some(key => /token|signature|api.?key|credential|session|password|auth/i.test(key))) continue;
      const key = canonicalEvidenceUrl(url.href);
      if (links.has(key)) continue;
      const lineStart = answer.lastIndexOf('\n', match.index) + 1;
      const lineEnd = answer.indexOf('\n', match.index);
      const text = answer.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
      links.set(key, { url: key, text: summarizeEvidence(text) });
      if (links.size === 12) break;
    } catch {}
  }
  return [...links.values()];
}

export class EvidenceStore {
  readonly store: Store;
  private readonly inFlight = new Map<string, Promise<EvidenceRow>>();

  constructor(store: Store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_evidence (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        code TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('web_search','web_fetch','file_read','native_search','finding')),
        dedupe_key TEXT NOT NULL,
        title TEXT NOT NULL,
        source_url TEXT,
        summary TEXT NOT NULL CHECK(length(summary) <= 600),
        excerpt TEXT NOT NULL CHECK(length(excerpt) <= 4000),
        discovered_by TEXT,
        hit_count INTEGER NOT NULL DEFAULT 0,
        run_hit_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        access_key TEXT NOT NULL DEFAULT '',
        access_target TEXT,
        origin_id TEXT REFERENCES studio_evidence(id) ON DELETE SET NULL,
        UNIQUE (run_id, seq),
        UNIQUE (run_id, kind, dedupe_key, access_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS studio_evidence_project_cache ON studio_evidence(project_id, kind, dedupe_key, access_key);
      CREATE INDEX IF NOT EXISTS studio_evidence_project_run ON studio_evidence(project_id, run_id, seq);
    `);
  }

  private find(request: EvidenceRequest, query: EvidenceKey) {
    return this.store.db.prepare(`
      SELECT * FROM studio_evidence WHERE project_id=? AND kind=? AND access_key=?
        AND (dedupe_key=? OR (kind='web_fetch' AND source_url=?))
      ORDER BY (run_id=?) DESC, rowid DESC LIMIT 1
    `).get(request.projectId, query.kind, query.access ?? '', query.key, query.key, request.runId) as EvidenceRow | undefined;
  }

  private insert(request: EvidenceRequest, query: EvidenceKey, source: EvidenceSource, original?: EvidenceRow) {
    const db = this.store.db;
    const seq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0)+1 AS next FROM studio_evidence WHERE run_id=?').get(request.runId)?.next);
    const rowId = randomUUID();
    db.prepare(`
      INSERT INTO studio_evidence (id,project_id,run_id,seq,code,kind,dedupe_key,title,source_url,summary,excerpt,discovered_by,
        hit_count,created_at,access_key,access_target,origin_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)
    `).run(rowId, request.projectId, request.runId, seq, '#E' + seq, query.kind, query.key,
      summarizeEvidence(source.title, 240), source.sourceUrl ?? null, summarizeEvidence(source.summary || source.excerpt),
      source.excerpt.slice(0, 4000), original?.discovered_by ?? request.memberId, new Date().toISOString(),
      query.access ?? '', source.accessTarget ?? null, original ? original.origin_id ?? original.id : null);
    return this.detail(request.projectId, rowId)!;
  }

  private reuse(request: EvidenceRequest, query: EvidenceKey, found: EvidenceRow) {
    const db = this.store.db;
    db.prepare('UPDATE studio_evidence SET hit_count=hit_count+1 WHERE id=?').run(found.origin_id ?? found.id);
    const current = found.run_id === request.runId ? found : this.insert(request, query, {
      title: found.title, sourceUrl: found.source_url ?? undefined, summary: found.summary,
      excerpt: found.excerpt, accessTarget: found.access_target ?? undefined,
    }, found);
    db.prepare('UPDATE studio_evidence SET run_hit_count=run_hit_count+1 WHERE id=?').run(current.id);
    return this.detail(request.projectId, current.id)!;
  }

  async collect(request: EvidenceRequest, query: EvidenceKey, fetchSource: () => Promise<EvidenceSource> | EvidenceSource) {
    const cacheKey = JSON.stringify([request.projectId, query.kind, query.key, query.access ?? '']);
    const cacheHit = this.store.atomic(() => {
      const found = this.find(request, query);
      return found ? this.reuse(request, query, found) : null;
    });
    if (cacheHit) return { row: cacheHit, cached: true };
    const pending = this.inFlight.get(cacheKey);
    if (pending) {
      const found = await pending;
      const row = this.store.atomic(() => this.reuse(request, query, this.find(request, query) ?? found));
      return { row, cached: true };
    }
    const operation = Promise.resolve().then(fetchSource).then(source =>
      this.store.atomic(() => this.insert(request, query, source)));
    this.inFlight.set(cacheKey, operation);
    try {
      return { row: await operation, cached: false };
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  detail(projectId: string, evidenceId: string): EvidenceRow | undefined {
    return this.store.db.prepare(`
      SELECT e.*, COALESCE(o.hit_count,e.hit_count) AS hit_count FROM studio_evidence e
      LEFT JOIN studio_evidence o ON o.id=e.origin_id WHERE e.project_id=? AND e.id=?
    `).get(projectId, evidenceId) as EvidenceRow | undefined;
  }

  byCode(projectId: string, runId: string, code: string): EvidenceRow | undefined {
    return this.store.db.prepare('SELECT * FROM studio_evidence WHERE project_id=? AND run_id=? AND code=?')
      .get(projectId, runId, code) as EvidenceRow | undefined;
  }

  list(projectId: string, runId?: string, limit = 50, offset = 0) {
    const bindings = runId === undefined ? [projectId] : [projectId, runId];
    return this.store.db.prepare(`
      SELECT e.*, COALESCE(o.hit_count,e.hit_count) AS hit_count FROM studio_evidence e
      LEFT JOIN studio_evidence o ON o.id=e.origin_id
      WHERE e.project_id=? ${runId === undefined ? '' : 'AND e.run_id=?'} ORDER BY e.rowid DESC LIMIT ? OFFSET ?
    `).all(...bindings, limit, offset) as EvidenceRow[];
  }

  runView(projectId: string, runId: string, limit: number, offset: number) {
    const stats = this.store.db.prepare(`
      SELECT count(*) AS total, COALESCE(SUM(run_hit_count),0) AS cacheHits,
        COALESCE(SUM(run_hit_count * max(0,length(excerpt)-min(180,length(summary)))),0) AS estimatedSavedChars
      FROM studio_evidence WHERE project_id=? AND run_id=?
    `).get(projectId, runId)! as { total: number; cacheHits: number; estimatedSavedChars: number };
    const items = this.list(projectId, runId, limit, offset).map(row => ({
      id: row.id, code: row.code, kind: row.kind, title: row.title, sourceUrl: row.source_url,
      summary: row.summary, excerpt: row.excerpt, discoveredBy: row.discovered_by,
      hitCount: row.hit_count, createdAt: row.created_at,
    }));
    return { projectId, runId, items, stats, nextOffset: offset + limit < stats.total ? offset + limit : null };
  }
}
