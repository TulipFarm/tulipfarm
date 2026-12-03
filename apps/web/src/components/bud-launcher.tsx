import { Button, type ButtonProps } from '@tulipfarm/sprout/button';

export function BudLauncher({ docked, ...props }: Omit<ButtonProps, 'size' | 'className'> & { docked: boolean }) {
  if (docked) return <Button {...props} size="md" />;
  return (
    <Button
      {...props}
      size="lg"
      className="h-12 cursor-grab touch-none gap-2 rounded-full ps-2 pe-4 active:cursor-grabbing"
    />
  );
}
