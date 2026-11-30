import Sortable from 'sortablejs';
import { useEffect, useRef } from 'preact/hooks';

interface Props<T extends string> {
  /** Selected items in priority order. */
  value: T[];
  /** All possible items (unselected ones can be added). */
  all: readonly T[];
  onChange: (next: T[]) => void;
  disabled?: boolean;
  /** Minimum number of selected items (remove buttons hidden below). */
  min?: number;
  label?: string;
}

/** Drag & drop ordered list (SortableJS) with add/remove; first = highest priority. */
export function OrderedPicker<T extends string>({ value, all, onChange, disabled, min = 1, label }: Props<T>) {
  const listRef = useRef<HTMLOListElement>(null);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };

  useEffect(() => {
    if (!listRef.current || disabled) return;
    const sortable = Sortable.create(listRef.current, {
      animation: 150,
      handle: '.drag',
      onEnd: (evt) => {
        const { oldIndex, newIndex, item, from } = evt;
        if (oldIndex === undefined || newIndex === undefined || oldIndex === newIndex) return;
        // Undo SortableJS's DOM move; Preact re-renders from state.
        from.removeChild(item);
        from.insertBefore(item, from.children[oldIndex] ?? null);
        const next = [...latest.current.value];
        const [moved] = next.splice(oldIndex, 1);
        if (moved !== undefined) next.splice(newIndex, 0, moved);
        latest.current.onChange(next);
      },
    });
    return () => sortable.destroy();
  }, [disabled]);

  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= value.length) return;
    const next = [...value];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next);
  };

  const rest = all.filter((x) => !value.includes(x));
  return (
    <div class={'picker' + (disabled ? ' is-disabled' : '')} aria-label={label}>
      <ol ref={listRef} class="picker-list">
        {value.map((item, i) => (
          <li key={item} class="picker-item">
            <span class="drag" title="Ziehen zum Sortieren" aria-hidden="true">
              ⠿
            </span>
            <span class="picker-rank">{i + 1}.</span>
            <span class="picker-name">{item}</span>
            {!disabled && (
              <span class="picker-actions">
                <button type="button" class="icon" title="nach oben" disabled={i === 0} onClick={() => move(i, -1)}>
                  ↑
                </button>
                <button type="button" class="icon" title="nach unten" disabled={i === value.length - 1} onClick={() => move(i, 1)}>
                  ↓
                </button>
                {value.length > min && (
                  <button type="button" class="icon" title="entfernen" onClick={() => onChange(value.filter((x) => x !== item))}>
                    ×
                  </button>
                )}
              </span>
            )}
          </li>
        ))}
      </ol>
      {!disabled && rest.length > 0 && (
        <div class="picker-add">
          {rest.map((item) => (
            <button type="button" class="chip" key={item} onClick={() => onChange([...value, item])}>
              + {item}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
