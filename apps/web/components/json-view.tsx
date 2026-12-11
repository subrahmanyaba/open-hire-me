import { cn } from '@/lib/utils';

export function JsonView({ value, className, maxHeight = 'max-h-80' }: { value: unknown; className?: string; maxHeight?: string }) {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return (
    <pre
      tabIndex={0}
      className={cn(
        'overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-3 font-mono text-xs leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        maxHeight,
        className,
      )}
    >
      {text ?? 'null'}
    </pre>
  );
}
