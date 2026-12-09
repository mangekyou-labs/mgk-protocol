const VIEW_LABEL = { chart: 'Chart', book: 'Book', auction: 'Auction' } as const;

export type TradeView = keyof typeof VIEW_LABEL;

/** Pressed-button group that switches the centre pane between the given views. */
export function ViewToggle<V extends TradeView>({
  label, views, value, onChange,
}: {
  label: string;
  views: readonly V[];
  value: V;
  onChange: (view: V) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex shrink-0 gap-1 border-b border-border bg-surface-1 p-1">
      {views.map((view) => (
        <button
          key={view}
          type="button"
          aria-pressed={value === view}
          onClick={() => onChange(view)}
          className={`rounded px-3 py-1 text-xs ${value === view ? 'bg-surface-3 text-text' : 'text-text-muted hover:text-text'}`}
        >
          {VIEW_LABEL[view]}
        </button>
      ))}
    </div>
  );
}
