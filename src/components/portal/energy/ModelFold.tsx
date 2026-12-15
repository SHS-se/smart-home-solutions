import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

/** A part of the Model tab that is there when it is wanted: one line until it is opened. */
export function ModelFold({ title, summary, open = false, children }: { title: string; /** The answer in a few words, readable without opening. */ summary?: string | null; open?: boolean; children: ReactNode }) {
  return <details className="group border-b" open={open || undefined}>
    <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 py-2 [&::-webkit-details-marker]:hidden">
      <span className="font-medium">{title}</span>
      {summary && <span className="min-w-0 truncate text-muted-foreground">{summary}</span>}
      <ChevronDown aria-hidden className="ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
    </summary>
    <div className="max-w-3xl space-y-2 pb-4 text-muted-foreground">{children}</div>
  </details>;
}
