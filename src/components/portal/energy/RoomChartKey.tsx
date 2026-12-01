export function RoomChartKey({ items }: { items: { colour: string; label: string; marker: 'circle' | 'line'; dashed?: boolean }[] }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
    {items.map(item => <span key={item.label} className="inline-flex items-center gap-1.5">
      {item.marker === 'circle'
        ? <span aria-hidden className="inline-block size-3 shrink-0 rounded-full" style={{ backgroundColor: item.colour }} />
        : <span aria-hidden className="inline-block w-4 shrink-0 border-t-2" style={{ borderColor: item.colour, borderTopStyle: item.dashed ? 'dashed' : 'solid' }} />}{item.label}
    </span>)}
  </div>;
}
