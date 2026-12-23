import {
  GitHubChatUnsupported,
  InvestigationBoundaryDenied,
  McpEgressDenied,
  ProjectAudienceDenied,
  SourceLimitExceeded,
  TurnSuperseded,
  toolFailure,
} from '@tulipfarm/access';

const instructions = [
  [
    McpEgressDenied,
    'This step was not run. This reply includes data from a connected MCP integration, such as its tool descriptions or results, and TulipFarm does not pass that data to other tools or outside services. This is a data-protection rule, not missing access and not a fault. Tell the person plainly that this step is unavailable in this reply and that nothing changed. Do not mention permissions, roles or admins, and do not repeat this call in this reply. Answer with what you already have.',
  ],
  [
    InvestigationBoundaryDenied,
    'This step was not run because this chat is in read-only GitHub investigation mode, which blocks non-investigation tools (including tables, workflows, apps, and other integrations). This is not missing access and not a fault. Tell the person plainly that this chat is in read-only GitHub investigation mode and that they can click "End investigation and clear context" or start a new chat to use other tools. Do not mention permissions, roles or admins, and do not repeat this call in this reply.',
  ],
  [
    ProjectAudienceDenied,
    'The question was not shown. This reply uses information that at least one person in this project cannot see, so it stays out of the shared chat. This is not missing access for the requester and not a fault. Tell them to ask again in a private chat outside this project. Do not reveal or describe the information, mention permissions, roles or admins, or repeat this call in this reply.',
  ],
  [
    SourceLimitExceeded,
    'This step was not run because it depends on more sources than one reply can use. This is a size limit, not missing access and not a fault. Tell the person plainly that the request covers too much for one reply and that nothing changed, and suggest a smaller request or a new chat. Do not mention permissions, roles or admins, and do not repeat this call in this reply.',
  ],
  [
    TurnSuperseded,
    'This step was not run because the person sent a newer message while this reply was working, and that message is answered next. This is not missing access and not a fault. Finish now with what you already have and say which steps were not done. Do not mention permissions, roles or admins, and do not repeat this call in this reply.',
  ],
  [
    GitHubChatUnsupported,
    'This step was not run because personal GitHub accounts work only in private chats in TulipFarm on the web, not in Slack. This is not missing access and not a fault. Tell the person to ask again in a private chat in TulipFarm on the web. Do not mention permissions, roles or admins, and do not repeat this call in this reply.',
  ],
] as const;

export function explainedDenial(error: unknown) {
  for (const [denial, instruction] of instructions)
    if (error instanceof denial) return { ...toolFailure('Denied', error.code), error: error.code, instruction };
  return null;
}
