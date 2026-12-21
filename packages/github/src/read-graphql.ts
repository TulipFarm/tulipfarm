import { z } from 'zod';
import { GitHubReadError, type GitHubRead } from './read-contracts.ts';

const pageInfo = 'pageInfo { hasNextPage endCursor }';
const projectOwner = 'owner { __typename ... on User { id login } ... on Organization { id login } }';
const projectIdentity = `id number ${projectOwner}`;
const project = `${projectIdentity} title shortDescription readme url closed public`;
const category = 'id name description emoji isAnswerable';
const comment = 'id body url createdAt updatedAt author { login }';
const repositoryIdentity = 'id databaseId nameWithOwner owner { id login }';
const discussion = `id number title body url createdAt updatedAt locked repository { ${repositoryIdentity} } author { login } category { ${category} } answer { ${comment} }`;
const field = `__typename ... on ProjectV2FieldCommon { id name dataType }
  ... on ProjectV2SingleSelectField { options { id name color description } }
  ... on ProjectV2MultiSelectField { multiSelectOptions { id name color description } }
  ... on ProjectV2IterationField { configuration { duration startDay iterations { id title startDate duration } completedIterations { id title startDate duration } } }`;
const item = `id type isArchived updatedAt content { __typename
  ... on DraftIssue { id title body }
  ... on Issue { id number title body url repository { ${repositoryIdentity} } }
  ... on PullRequest { id number title body url repository { ${repositoryIdentity} } } }`;
const fieldValue = (paging: string) => `__typename
  ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldDateValue { date field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldSingleSelectValue { name optionId field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldMultiSelectValue { options { id name color description } field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldIterationValue { title iterationId startDate duration field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldRepositoryValue { repository { id nameWithOwner url } field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldMilestoneValue { milestone { id title } field { ... on ProjectV2FieldCommon { id name } } }
  ... on ProjectV2ItemFieldLabelValue { field { ... on ProjectV2FieldCommon { id name } } labels(${paging}) { nodes { id name } ${pageInfo} } }
  ... on ProjectV2ItemFieldUserValue { field { ... on ProjectV2FieldCommon { id name } } users(${paging}) { nodes { id login } ${pageInfo} } }
  ... on ProjectV2ItemFieldPullRequestValue { field { ... on ProjectV2FieldCommon { id name } } pullRequests(${paging}) { nodes { id number title url } ${pageInfo} } }
  ... on ProjectV2ItemFieldReviewerValue { field { ... on ProjectV2FieldCommon { id name } } reviewers(${paging}) { nodes { __typename ... on User { login } ... on Team { name slug } } ${pageInfo} } }`;
const fieldValues = `nodes { ${fieldValue('first: 10')} } ${pageInfo}`;

const ownerQueries = (declarations: string, selection: string) => ({
  user: `query($owner: String!${declarations}) { target: user(login: $owner) { ${selection} } }`,
  organization: `query($owner: String!${declarations}) { target: organization(login: $owner) { ${selection} } }`,
});
const repositoryQuery = (declarations: string, selection: string) =>
  `query($owner: String!, $repo: String!${declarations}) { target: repository(owner: $owner, name: $repo) { ${selection} } }`;
const paging = ', $perPage: Int!, $after: String';
const args = 'first: $perPage, after: $after';
const singleFieldValue = fieldValue(args);
const reviewComments = `nodes { id body viewerDidAuthor commit { oid } author { login } } ${pageInfo}`;

export const githubGraphqlQueries = {
  'pull.shipping': repositoryQuery(
    ', $number: Int!',
    `nameWithOwner pullRequest(number: $number) {
    fullDatabaseId repository { databaseId }
    number headRefOid headRefName baseRefName state merged mergedAt mergeCommit { oid }
    isDraft mergeable mergeStateStatus reviewDecision
    author { ... on Node { id } }
    reviewThreads(first: 30) {
      nodes { path line isResolved isOutdated comments(last: 1) {
        nodes { body viewerDidAuthor commit { oid } }
      } }
      pageInfo { hasNextPage }
    }
    latestOpinionatedReviews(first: 50) {
      nodes { author { ... on Node { id } } state commit { oid } body }
      pageInfo { hasNextPage }
    }
    commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first:100) {
      nodes { ... on CheckRun { conclusion detailsUrl checkSuite { app { slug } commit { oid } } } }
    } } } } }
  }`,
  ),
  'pull.thread-comments': `query($threadId: ID!${paging}) {
    target: node(id: $threadId) { ... on PullRequestReviewThread {
      id repository { nameWithOwner } pullRequest { number headRefOid }
      comments(${args}) { ${reviewComments} }
    } }
  }`,
  'pull.threads': repositoryQuery(
    `, $number: Int!${paging}`,
    `nameWithOwner pullRequest(number: $number) { number headRefOid reviewThreads(${args}) {
      nodes { id path line isResolved isOutdated viewerCanResolve viewerCanUnresolve
        comments(first: 10) { ${reviewComments} }
      } ${pageInfo}
    } }`,
  ),
  'project.list': ownerQueries(
    `${paging}, $query: String`,
    `id login __typename viewerCanCreateProjects result: projectsV2(${args}, query: $query) { nodes { ${project} } ${pageInfo} }`,
  ),
  'project.read': ownerQueries(', $number: Int!', `result: projectV2(number: $number) { ${project} }`),
  'project.fields': ownerQueries(
    `, $number: Int!${paging}`,
    `projectV2(number: $number) { ${projectIdentity} result: fields(${args}) { nodes { ${field} } ${pageInfo} } }`,
  ),
  'project.items': ownerQueries(
    `, $number: Int!${paging}`,
    `projectV2(number: $number) { ${projectIdentity} result: items(${args}) { nodes { ${item} } ${pageInfo} } }`,
  ),
  'project.item': `query($itemId: ID!${paging}) { target: node(id: $itemId) { ... on ProjectV2Item { ${item} project { ${projectIdentity} } fieldValues(${args}) { ${fieldValues} } } } }`,
  'project.item-field': `query($itemId: ID!, $fieldName: String!${paging}) { target: node(id: $itemId) { ... on ProjectV2Item { ${item} project { ${projectIdentity} } fieldValueByName(name: $fieldName) { ${singleFieldValue} } } } }`,
  'discussion.list': repositoryQuery(
    paging,
    `result: discussions(${args}, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ${discussion} } ${pageInfo} }`,
  ),
  'discussion.read': repositoryQuery(', $number: Int!', `result: discussion(number: $number) { ${discussion} }`),
  'discussion.categories': repositoryQuery(
    paging,
    `result: discussionCategories(${args}) { nodes { ${category} } ${pageInfo} }`,
  ),
  'discussion.comments': repositoryQuery(
    `, $number: Int!${paging}`,
    `discussion(number: $number) { id repository { ${repositoryIdentity} } result: comments(${args}) { nodes { ${comment} replyTo { id } replies(first: 1) { totalCount } } ${pageInfo} } }`,
  ),
  'discussion.replies': `query($commentId: ID!${paging}) { target: node(id: $commentId) { ... on DiscussionComment { id discussion { id number repository { name ${repositoryIdentity} } } result: replies(${args}) { nodes { ${comment} replyTo { id } } ${pageInfo} } } } }`,
  'discussion.search': `query($query: String!${paging}) { result: search(query: $query, type: DISCUSSION, ${args}) { discussionCount nodes { ... on Discussion { ${discussion} } } ${pageInfo} } }`,
};

const object = z.record(z.string(), z.json());
const connection = z
  .object({
    nodes: z.array(object).max(30),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  })
  .passthrough();
function checkProjectOwner(operation: Extract<GitHubRead, { ownerType: unknown }>, value: unknown) {
  const owner = z
    .object({ id: z.string(), login: z.string(), __typename: z.enum(['User', 'Organization']) })
    .parse(value);
  if (
    owner.login.toLowerCase() !== operation.owner.toLowerCase() ||
    owner.__typename.toLowerCase() !== operation.ownerType
  )
    throw new GitHubReadError('read-forbidden');
}
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const reviewActor = z.object({ id: z.string().min(1).optional() }).nullable();
export const shippingPull = z
  .object({
    fullDatabaseId: z.string().regex(/^[1-9]\d{0,19}$/),
    repository: z.object({ databaseId: z.number().int().positive() }),
    number: z.number().int().positive(),
    headRefOid: revision,
    headRefName: z.string().min(1),
    baseRefName: z.string().min(1),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
    merged: z.boolean(),
    mergedAt: z.iso.datetime().nullable(),
    mergeCommit: z.object({ oid: revision }).nullable(),
    isDraft: z.boolean(),
    mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
    mergeStateStatus: z.enum(['DIRTY', 'UNKNOWN', 'BLOCKED', 'BEHIND', 'UNSTABLE', 'HAS_HOOKS', 'CLEAN', 'DRAFT']),
    reviewDecision: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullable(),
    author: reviewActor,
    reviewThreads: z
      .object({
        nodes: z
          .array(
            z.object({
              path: z.string(),
              line: z.int().nullable(),
              isResolved: z.boolean(),
              isOutdated: z.boolean(),
              comments: z.object({
                nodes: z
                  .array(
                    z.object({
                      body: z.string(),
                      viewerDidAuthor: z.boolean(),
                      commit: z.object({ oid: revision }).nullable(),
                    }),
                  )
                  .max(1),
              }),
            }),
          )
          .max(30),
        pageInfo: z.object({ hasNextPage: z.boolean() }),
      })
      .optional(),
    latestOpinionatedReviews: z
      .object({
        nodes: z
          .array(
            z.object({
              author: reviewActor,
              body: z.string().nullish(),
              state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']),
              commit: z.object({ oid: revision }).nullable(),
            }),
          )
          .max(50),
        pageInfo: z.object({ hasNextPage: z.boolean() }),
      })
      .nullable(),
    commits: z.object({
      nodes: z.tuple([
        z.object({
          commit: z.object({
            oid: revision,
            statusCheckRollup: z
              .object({
                state: z.enum(['ERROR', 'EXPECTED', 'FAILURE', 'PENDING', 'SUCCESS']),
                contexts: z
                  .object({
                    nodes: z
                      .array(
                        z.object({
                          conclusion: z.string().nullish(),
                          detailsUrl: z.string().nullish(),
                          checkSuite: z
                            .object({
                              app: z.object({ slug: z.string().nullable() }).nullable(),
                              commit: z.object({ oid: revision }),
                            })
                            .nullish(),
                        }),
                      )
                      .max(100),
                  })
                  .optional(),
              })
              .nullable(),
          }),
        }),
      ]),
    }),
  })
  .refine(
    pull =>
      pull.headRefOid === pull.commits.nodes[0].commit.oid &&
      (pull.merged
        ? pull.state === 'MERGED' && pull.mergedAt !== null && pull.mergeCommit !== null
        : pull.state !== 'MERGED' && pull.mergedAt === null && pull.mergeCommit === null),
  );
const reviewPage = z
  .object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() })
  .refine(page => !page.hasNextPage || Boolean(page.endCursor));
const reviewThread = z.object({
  id: z.string().min(1),
  path: z.string(),
  line: z.number().int().positive().nullable(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  viewerCanResolve: z.boolean(),
  viewerCanUnresolve: z.boolean(),
  comments: z.object({
    nodes: z
      .array(
        z.object({
          id: z.string().min(1),
          body: z.string(),
          viewerDidAuthor: z.boolean(),
          commit: z.object({ oid: revision }).nullable(),
          author: z.object({ login: z.string() }).nullable(),
        }),
      )
      .max(10),
    pageInfo: reviewPage,
  }),
});
export function parseGraphqlRead(value: unknown, operation: GitHubRead) {
  const envelope = z
    .object({ data: object.nullable().optional(), errors: z.array(z.unknown()).optional() })
    .parse(value);
  if (envelope.errors?.some(error => z.object({ type: z.literal('RATE_LIMITED') }).safeParse(error).success))
    throw new GitHubReadError('read-rate-limited');
  if (envelope.errors?.length || !envelope.data) throw new GitHubReadError('read-forbidden');
  if (operation.kind === 'pull.shipping') {
    const { nameWithOwner, pullRequest } = z
      .object({ nameWithOwner: z.string(), pullRequest: shippingPull })
      .parse(envelope.data.target);
    if (
      nameWithOwner.toLowerCase() !== `${operation.owner}/${operation.repo}`.toLowerCase() ||
      pullRequest.number !== operation.number ||
      pullRequest.headRefOid !== operation.headSha
    )
      throw new GitHubReadError('read-forbidden');
    return pullRequest;
  }
  if (operation.kind === 'pull.thread-comments') {
    const target = z
      .object({
        id: z.literal(operation.threadId),
        repository: z.object({ nameWithOwner: z.string() }),
        pullRequest: z.object({ number: z.literal(operation.number), headRefOid: z.literal(operation.headSha) }),
        comments: reviewThread.shape.comments.extend({
          nodes: z.array(reviewThread.shape.comments.shape.nodes.element),
        }),
      })
      .parse(envelope.data.target);
    if (target.repository.nameWithOwner.toLowerCase() !== `${operation.owner}/${operation.repo}`.toLowerCase())
      throw new GitHubReadError('read-forbidden');
    if (target.comments.nodes.length > operation.perPage) throw new GitHubReadError('read-limit');
    return target;
  }
  if (operation.kind === 'pull.threads') {
    const target = z
      .object({
        nameWithOwner: z.string(),
        pullRequest: z.object({
          number: z.literal(operation.number),
          headRefOid: revision,
          reviewThreads: z.object({ nodes: z.array(reviewThread), pageInfo: reviewPage }),
        }),
      })
      .parse(envelope.data.target);
    if (target.nameWithOwner.toLowerCase() !== `${operation.owner}/${operation.repo}`.toLowerCase())
      throw new GitHubReadError('read-forbidden');
    if (target.pullRequest.reviewThreads.nodes.length > operation.perPage) throw new GitHubReadError('read-limit');
    return target.pullRequest;
  }
  let result: unknown;
  let sourceIdentity: unknown;
  let ownerIdentity: unknown;
  if (operation.kind === 'discussion.search') result = envelope.data.result;
  else {
    const target = object.parse(envelope.data.target);
    if (operation.kind === 'project.list') {
      ownerIdentity = z
        .object({
          id: z.string(),
          login: z.string(),
          __typename: z.enum(['User', 'Organization']),
          viewerCanCreateProjects: z.boolean(),
        })
        .parse(target);
      checkProjectOwner(operation, ownerIdentity);
    }
    if (operation.kind === 'project.item' || operation.kind === 'project.item-field') {
      const itemProject = z
        .object({
          number: z.number(),
          owner: z.object({ __typename: z.enum(['User', 'Organization']), login: z.string() }),
        })
        .parse(target.project);
      if (
        target.id !== operation.itemId ||
        itemProject.number !== operation.number ||
        itemProject.owner.login.toLowerCase() !== operation.owner.toLowerCase() ||
        itemProject.owner.__typename.toLowerCase() !== operation.ownerType
      )
        throw new GitHubReadError('read-forbidden');
      if (operation.kind === 'project.item') {
        if (connection.parse(target.fieldValues).nodes.length > operation.perPage)
          throw new GitHubReadError('read-limit');
      } else if (target.fieldValueByName !== null) {
        const value = object.parse(target.fieldValueByName);
        for (const key of ['labels', 'users', 'pullRequests', 'reviewers'])
          if (value[key] !== undefined && connection.parse(value[key]).nodes.length > operation.perPage)
            throw new GitHubReadError('read-limit');
      }
      return object.parse(target);
    }
    if (operation.kind === 'discussion.replies') {
      const parent = z
        .object({
          number: z.number(),
          repository: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
        })
        .parse(target.discussion);
      if (
        target.id !== operation.commentId ||
        parent.number !== operation.number ||
        parent.repository.name.toLowerCase() !== operation.repo.toLowerCase() ||
        parent.repository.owner.login.toLowerCase() !== operation.owner.toLowerCase()
      )
        throw new GitHubReadError('read-forbidden');
    }
    const nested =
      operation.kind === 'project.fields' || operation.kind === 'project.items'
        ? object.parse(target.projectV2)
        : operation.kind === 'discussion.comments'
          ? object.parse(target.discussion)
          : target;
    result = nested.result;
    if (
      operation.kind === 'project.read' ||
      operation.kind === 'project.fields' ||
      operation.kind === 'project.items'
    ) {
      const identity = z
        .object({ id: z.string(), number: z.literal(operation.number), owner: object })
        .parse(operation.kind === 'project.read' ? result : nested);
      checkProjectOwner(operation, identity.owner);
    }
    if (operation.kind === 'project.fields' || operation.kind === 'project.items')
      sourceIdentity = { id: nested.id, number: nested.number, owner: nested.owner };
    if (operation.kind === 'discussion.comments')
      sourceIdentity = { discussionId: nested.id, repository: nested.repository };
    if (operation.kind === 'discussion.replies') {
      const parent = object.parse(target.discussion);
      sourceIdentity = { discussionId: parent.id, repository: parent.repository };
    }
  }
  if (operation.kind === 'project.read' || operation.kind === 'discussion.read')
    return z.object({ id: z.string(), number: z.number(), title: z.string() }).passthrough().parse(result);
  const parsed = connection.parse(result);
  if ('perPage' in operation && parsed.nodes.length > operation.perPage) throw new GitHubReadError('read-limit');
  return sourceIdentity ? { ...parsed, sourceIdentity } : ownerIdentity ? { ...parsed, ownerIdentity } : parsed;
}
