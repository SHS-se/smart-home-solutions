export function RoomChartKey({ items }: { items: { colour: string; label: string; dashed?: boolean }[] }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
    {items.map(item => <span key={item.label} className="inline-flex items-center gap-1.5">
      <span aria-hidden className="inline-block w-4 border-t-2" style={{ borderColor: item.colour, borderTopStyle: item.dashed ? 'dashed' : 'solid' }} />{item.label}
    </span>)}
  </div>;
}
