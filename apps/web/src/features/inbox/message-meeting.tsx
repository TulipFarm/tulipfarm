import type { MessageItem } from '@tulipfarm/messages/contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';

const reasons = {
  full: 'No free time in your meeting hours fits this request, so the reply offers no times.',
  'not-connected': 'Connect Google Calendar with the same account to offer your free times in replies.',
  unavailable: 'Google Calendar could not be checked, so the reply offers no times.',
};

export function MessageMeeting({ meeting }: { meeting: NonNullable<MessageItem['meeting']> }) {
  const { state, times, timeZone, unconfirmed } = meeting;
  const format = (at: string) =>
    new Date(at).toLocaleString(undefined, {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  const taken = times.filter(time => time.taken).map(time => format(time.start));
  if (state !== 'free') return <p className="text-sm text-muted-foreground">{reasons[state]}</p>;
  return (
    <>
      <p className="text-sm text-muted-foreground">
        Checked your calendar on {format(meeting.checkedAt)} ({timeZone.replaceAll('_', ' ')}).
      </p>
      {taken.length > 0 && (
        <Alert variant="destructive">
          <AlertDescription>
            {new Intl.ListFormat(undefined, { type: 'conjunction' }).format(taken)} {taken.length > 1 ? 'are' : 'is'} no
            longer free. Change your reply if it still offers {taken.length > 1 ? 'these times' : 'this time'}, then
            approve again.
          </AlertDescription>
        </Alert>
      )}
      {unconfirmed && (
        <Alert>
          <AlertDescription>
            Your calendar could not be checked again. Make sure the times in your reply are still free, then approve
            again to send it.
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}
