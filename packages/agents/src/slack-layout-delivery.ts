import { z } from 'zod';
import { log } from '@tulipfarm/observability';
import { layoutSchema } from '@tulipfarm/conversations/layout-contracts';
import { createSlackCanvas, slackReplyMessage } from '@tulipfarm/slack';
import { parseSlackSurface, type SlackMessage } from '@tulipfarm/slack-presentation';

export const followUpSchema = z.strictObject({
  parentEventId: z.uuid(),
  text: z.string().min(1).max(40000),
});
export type FollowUp = z.infer<typeof followUpSchema>;

const reportLimit = 11500;

export function reportText(report: string): string {
  if (report.length <= reportLimit) return report;
  const cut = report.lastIndexOf('\n\n', reportLimit);
  return `${report.slice(0, cut > reportLimit / 2 ? cut : reportLimit).trimEnd()}\n\n_The report is cut here because it is too long for one Slack message._`;
}

export async function slackLayoutPresentation(input: {
  layout: unknown;
  token: string;
  canvas: boolean;
  audience: { channel: string } | { user: string };
  echo?: string | undefined;
  feedback?: boolean;
  reserve?: number;
  fetcher?: typeof fetch | undefined;
}): Promise<SlackMessage | undefined> {
  const parsed = layoutSchema.safeParse(input.layout);
  if (!parsed.success || !parsed.data.slack) return undefined;
  const { title, summary, slack } = parsed.data;
  const canvas =
    slack.report && input.canvas
      ? await createSlackCanvas({
          token: input.token,
          title,
          markdown: slack.report,
          audience: input.audience,
          ...(input.fetcher ? { fetcher: input.fetcher } : {}),
        })
      : undefined;
  const room = 50 - (input.reserve ?? 0);
  const blocks = slack.report && !canvas ? [{ type: 'markdown', text: reportText(slack.report) }] : slack.blocks;
  const build = (echo: boolean, feedback: boolean) =>
    slackReplyMessage({
      summary,
      blocks: [
        ...(echo && input.echo ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: input.echo }] }] : []),
        ...blocks,
      ],
      links: { canvas },
      feedback,
    });
  const feedback = input.feedback ?? true;
  for (const message of [build(true, feedback), build(false, feedback), build(false, false)]) {
    if (message.blocks.length > room) continue;
    try {
      return parseSlackSurface(message) as SlackMessage;
    } catch {
      break;
    }
  }
  log('warn', 'activity', 'call_failed', { operation: 'slack.layout.deliver', 'error.type': 'slack-layout-invalid' });
  return undefined;
}
