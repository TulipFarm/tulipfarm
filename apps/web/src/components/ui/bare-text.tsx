import type { ComponentProps } from 'react';

export function BareText({
  look = 'body',
  ...props
}: Omit<ComponentProps<'textarea'>, 'className' | 'style'> & { look?: 'title' | 'body' }) {
  return (
    <textarea
      rows={1}
      {...props}
      className={
        look === 'title'
          ? 'field-sizing-content block w-full resize-none border-0 bg-transparent p-0 text-xl font-semibold leading-snug outline-none placeholder:text-muted-foreground disabled:opacity-100'
          : 'field-sizing-content block min-h-16 w-full resize-none border-0 bg-transparent p-0 text-sm leading-relaxed outline-none placeholder:text-muted-foreground disabled:opacity-100'
      }
    />
  );
}
