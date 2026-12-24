'use client';

import { useEffect, useState } from 'react';
import { Icon } from '@/components/icons';
import { Highlighted } from '@/components/tender-bits';
import { Badge, Button, Dialog, ErrorState, Skeleton } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export interface EvidenceTarget { documentId: string; page: number; quote: string | null; label: string; fileName: string | null; }

interface PageText { page: number; pages: number | null; fileName: string; format: string | null; text: string; method: string; label: string | null; confidence: number | null; }

/** Clicking a fact opens the document at that page with the quoted sentence highlighted. */
export function EvidenceViewer({ target, onClose }: { target: EvidenceTarget | null; onClose: () => void }) {
  const [page, setPage] = useState(target?.page ?? 1);
  useEffect(() => { if (target) setPage(target.page); }, [target]);
  const data = useApi<PageText>(target ? `/documents/${target.documentId}/pages/${page}` : null);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    if (data.data && page === target?.page) document.getElementById('evidence-mark')?.scrollIntoView({ block: 'center' });
  }, [data.data, page, target?.page]);

  const openPdf = async () => {
    if (!target) return;
    setOpening(true);
    try {
      const { url } = await api<{ url: string }>(`/documents/${target.documentId}/link`);
      window.open(`${url}#page=${page}`, '_blank', 'noopener');
    } finally {
      setOpening(false);
    }
  };

  return (
    <Dialog
      open={!!target}
      onClose={onClose}
      size="lg"
      title={target?.label ?? ''}
      description={target ? <span className="inline-flex flex-wrap items-center gap-2">{data.data?.fileName ?? target.fileName} <Badge>Page {page}{data.data?.pages ? ` of ${data.data.pages}` : ''}</Badge>{data.data?.label && <Badge>{data.data.label}</Badge>}{data.data?.method === 'ocr' && <Badge tone="warn">Read by OCR{data.data.confidence !== null ? ` · ${Math.round(data.data.confidence * 100)}%` : ''}</Badge>}</span> : undefined}
      footer={
        <>
          <div className="mr-auto flex gap-1">
            <Button size="sm" icon="chevronLeft" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} aria-label="Previous page" />
            <Button size="sm" icon="chevronRight" disabled={!!data.data?.pages && page >= data.data.pages} onClick={() => setPage((p) => p + 1)} aria-label="Next page" />
          </div>
          <Button icon="external" onClick={openPdf} loading={opening}>{!data.data?.format || data.data.format === 'pdf' ? 'Open PDF at this page' : 'Download the original file'}</Button>
          <Button variant="primary" onClick={onClose}>Done</Button>
        </>
      }
    >
      {target?.quote && page === target.page && (
        <div className="mb-3 flex gap-2 rounded-lg border border-[#f0d97a] bg-[#fffbea] px-3 py-2 text-[13px] text-ink-2">
          <Icon name="quote" size={14} className="mt-0.5 shrink-0 text-warn" />
          <span>“{target.quote}”</span>
        </div>
      )}
      {data.loading && <div className="space-y-2">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className={i % 3 === 2 ? 'w-2/3' : 'w-full'} />)}</div>}
      {data.error && <ErrorState error={data.error} onRetry={data.reload} compact />}
      {data.data && (
        <div className="scrollbar-thin max-h-[52vh] overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-canvas p-4 font-mono text-[12.5px] leading-relaxed text-ink-2">
          {page === target?.page ? <Highlighted text={data.data.text} quote={target.quote} /> : data.data.text}
        </div>
      )}
      <p className="mt-3 text-[12px] text-muted">
        {data.data?.method === 'ocr' ? 'Text read from a scan by OCR. Key amounts and dates read this way are marked “Needs checking”. ' : 'Extracted text of the page. '}
        Portal pages are never shown raw; open the original for its layout.
      </p>
    </Dialog>
  );
}
