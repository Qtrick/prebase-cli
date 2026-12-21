import { useId } from 'react';
import { RevisionSelect, type RevisionSelectOption } from './RevisionSelect';

/** Shared product option picker: selection semantics, never an action menu. */
export interface ProductSelectProps {
  id?: string;
  ariaLabel: string;
  value: string;
  options: RevisionSelectOption[];
  onChange: (value: string) => void;
  prefixLabel?: string;
  className?: string;
  disabled?: boolean;
  searchable?: boolean;
}

export function ProductSelect({ id, className = '', ...props }: ProductSelectProps) {
  const generatedId = useId();
  return <RevisionSelect {...props} id={id ?? generatedId}
    className={`product-select ${className}`} searchPlaceholder="Find an option…"
    emptyMessage="No matching options." />;
}
