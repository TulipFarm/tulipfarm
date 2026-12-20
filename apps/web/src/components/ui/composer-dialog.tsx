import type { ComponentProps, ReactNode } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import { DialogContent } from '@tulipfarm/sprout/dialog';

export function ComposerDialogContent({
  expanded,
  children,
  ...props
}: Omit<ComponentProps<typeof DialogContent>, 'className' | 'size' | 'placement' | 'showCloseButton'> & {
  expanded: boolean;
}) {
  return (
    <DialogContent
      {...props}
      size="split"
      placement="top"
      showCloseButton={false}
      className={`gap-0 ${expanded ? 'sm:max-w-4xl' : 'sm:max-w-2xl'}`}
    >
      {children}
    </DialogContent>
  );
}

export function CompactButton(props: Omit<ComponentProps<typeof Button>, 'className' | 'size'>) {
  return <Button {...props} size="sm" className="h-8 px-3 text-[13px]" />;
}

export function KeyTag({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-5 items-center rounded border border-border/80 bg-muted/60 px-1.5 text-[11px] font-medium text-muted-foreground">
      {children}
    </span>
  );
}
