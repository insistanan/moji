import { useState, useEffect } from 'react';
import type { Catalog, CatalogEntry, DocumentHandle, Matches } from '@shared/documents.ts';
import { describe, request } from '../api/index.ts';

type Directory = Catalog & { selected?: CatalogEntry; next?: number; failed: number };

type Report = (error: string) => void;

export function useDocumentCatalog(
  doc: DocumentHandle,
  path: string | undefined,
  choose: (path: string) => void,
  report: Report
) {
  const [catalog, setCatalog] = useState<Directory>();
  const [filter, setFilter] = useState('');
  const [fileStart, setFileStart] = useState(0);
  const [revision, refresh] = useState(0);
  const filename = filter.trim();
  useEffect(() => {
    const job = new AbortController();
    let timer: number;
    async function load() {
      try {
        const data = await request<Directory>(
          'documents/view',
          { ...doc, path, filename: filename || undefined, offset: fileStart },
          job.signal
        );
        if (job.signal.aborted) return;
        setCatalog(data);
        if (!path && data.entries.length) choose(data.entries[0].path);
        if (data.pending) timer = window.setTimeout(load, 3000);
      } catch (e) {
        if (!job.signal.aborted) report(describe(e));
      }
    }
    timer = window.setTimeout(load, filename ? 200 : 0);
    return () => {
      job.abort();
      clearTimeout(timer);
    };
  }, [doc.id, path, filename, fileStart, revision]);
  return { catalog, filter, setFilter, fileStart, setFileStart, refresh };
}

export function useDocumentSearch(doc: DocumentHandle, pending: Catalog['pending'] | undefined, report: Report) {
  const [query, search] = useState('');
  const [start, more] = useState(0);
  const [hits, show] = useState<Matches>();
  const key = query.trim();
  useEffect(() => {
    if (!key) return;
    const job = new AbortController();
    show(undefined);
    report('');
    const timer = window.setTimeout(
      () =>
        void request<Matches>('documents/search', { ...doc, query: key, offset: start }, job.signal).then(
          (data) => {
            if (!job.signal.aborted) show(data);
          },
          (e) => {
            if (!job.signal.aborted) report(describe(e));
          }
        ),
      250
    );
    return () => {
      clearTimeout(timer);
      job.abort();
    };
  }, [doc.id, key, start, pending]);
  function setQuery(value: string) {
    search(value);
    more(0);
  }
  return { query, key, setQuery, start, more, hits };
}

export function useDocumentOutline(
  doc: DocumentHandle,
  path: string | undefined,
  entry: CatalogEntry | undefined,
  report: Report
) {
  const problem = entry?.problem;
  const [outline, setOutline] = useState<string[]>([]);
  useEffect(() => {
    setOutline([]);
    if (!path || !/\.(pdf|md|markdown)$/i.test(path) || problem) return;
    const job = new AbortController();
    request<{ outline: string }>('documents/page', { ...doc, path, page: 1, view: 'outline' }, job.signal).then(
      (data) => {
        if (!job.signal.aborted) setOutline(data.outline.split('\n').filter(Boolean));
      },
      (e) => {
        if (!job.signal.aborted) report(describe(e));
      }
    );
    return () => job.abort();
  }, [doc.id, path, problem, entry?.state]);
  return outline;
}
