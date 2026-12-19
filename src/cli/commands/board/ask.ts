import { Command, InvalidArgumentError } from 'commander';
import {
  AskQuestionError,
  QUESTION_BOUNDARIES,
  isQuestionBoundary,
  questionCard,
  type QuestionBoundaryV1,
  type QuestionChoiceV1,
} from '../../../core/board/attention-inbox/ask-question';
import { SEAT_REPOSITORY_ENV } from '../../../core/board/seats-dispatch/seat-reset';
import {
  mailboxClientAskQuestionPort,
  openAskQuestion,
  type AskQuestionMailboxPortV1,
  type OpenAskQuestionInputV1,
} from '../../../effects/board/attention-inbox/ask-question';
import { declareCommandEnvironment } from '../../installer/command-environment';

export interface AskCommandDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly mailbox?: AskQuestionMailboxPortV1;
  readonly openQuestion?: (input: OpenAskQuestionInputV1) => ReturnType<typeof openAskQuestion>;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

interface AskOptions {
  readonly choice?: readonly QuestionChoiceV1[];
  readonly boundary?: QuestionBoundaryV1;
  readonly issue?: string;
  readonly thread?: string;
  readonly repository?: string;
  readonly json?: boolean;
}

function parseChoice(value: string): QuestionChoiceV1 {
  const split = value.indexOf('=');
  if (split <= 0 || split === value.length - 1) {
    throw new InvalidArgumentError('choice must be id=label');
  }
  return Object.freeze({ id: value.slice(0, split), label: value.slice(split + 1) });
}

function parseIssue(value: string): number {
  if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidArgumentError('issue must be a positive integer');
  }
  return Number(value);
}

const BOUNDARY_VALUES = QUESTION_BOUNDARIES.join(', ');

function parseBoundary(value: string): QuestionBoundaryV1 {
  if (!isQuestionBoundary(value)) {
    throw new InvalidArgumentError(`boundary must be one of: ${BOUNDARY_VALUES}`);
  }
  return value;
}

function renderQuestionText(question: ReturnType<typeof openAskQuestion>): string {
  const card = questionCard(question);
  const choices = card.choices.length === 0
    ? '(no card choices)'
    : card.choices.map(choice => `${choice.id}=${choice.label}`).join(', ');
  return [
    `Question ID: ${question.question_id}`,
    `Question: ${question.question}`,
    `Boundary: ${question.boundary}`,
    `Choices: ${choices}`,
    'The orchestrator has the question. End this turn and wait for the owner answer.',
  ].join('\n');
}

export function buildAskCommand(deps: AskCommandDeps = {}): Command {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  return declareCommandEnvironment(new Command('ask'), 'local')
    .description('Record an open question, mail the orchestrator, and end the worker turn')
    .argument('<question>', 'question for the owner')
    .option('--choice <id=label>', 'card choice; repeat for more choices', (value: string, previous: QuestionChoiceV1[]) => [...previous, parseChoice(value)], [])
    .option('--boundary <kind>', `required; one of: ${BOUNDARY_VALUES}`, parseBoundary)
    .option('--issue <number>', 'issue number for the question', parseIssue)
    .option('--thread <thread_id>', 'orchestrator mailbox thread (default issue:<issue>)')
    .option('--repository <repository_id>', 'repository id (default REPO_HARNESS_SEAT_REPOSITORY)')
    .option('--json', 'Print the question and card as JSON')
    .action((questionText: string, options: AskOptions) => {
      try {
        if (options.boundary === undefined) {
          throw new AskQuestionError('ask_question_invalid', `--boundary is required; use one of: ${BOUNDARY_VALUES}`);
        }
        const repositoryId = options.repository ?? env[SEAT_REPOSITORY_ENV];
        if (repositoryId === undefined || repositoryId.trim() === '') {
          throw new AskQuestionError('ask_question_invalid', 'repository id is missing; set REPO_HARNESS_SEAT_REPOSITORY or pass --repository');
        }
        const threadId = options.thread ?? (options.issue === undefined ? undefined : `issue:${options.issue}`);
        if (threadId === undefined || threadId.trim() === '') {
          throw new AskQuestionError('ask_question_invalid', 'orchestrator thread is missing; pass --thread or --issue');
        }
        const mailbox = deps.mailbox ?? mailboxClientAskQuestionPort(env);
        const open = deps.openQuestion ?? openAskQuestion;
        const question = open({
          question: questionText,
          boundary: options.boundary,
          choices: options.choice ?? [],
          issue: options.issue === undefined ? null : Number(options.issue),
          repository_id: repositoryId,
          thread_id: threadId,
          env,
          mailbox,
        });
        stdout(options.json === true
          ? JSON.stringify({ question, card: questionCard(question) })
          : renderQuestionText(question));
      } catch (error) {
        if (error instanceof AskQuestionError) {
          stderr(`rh ask: ${error.code}: ${error.message}`);
          process.exitCode = 1;
          return;
        }
        throw error;
      }
    });
}
