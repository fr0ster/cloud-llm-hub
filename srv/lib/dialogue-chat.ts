import { randomUUID } from 'node:crypto';
import type {
  AgentCallOptions,
  LlmStreamChunk,
  Message,
  OrchestratorError,
  PlannerMessageUsage,
  RagCaller,
  Result,
  SmartAgentResponse,
  ToolCallRecord,
} from '@mcp-abap-adt/llm-agent';
import cds from '@sap/cds';
import type { Request, Response } from 'express';
import { setSessionDestination } from '../agent-manager';
import { dialogueAttachments } from './dialogue-attachments';
import {
  type FollowItem,
  followDialogue,
  supersedeFollow,
} from './dialogue-follow';
import type { Delivery } from './dialogue-outbox';
import {
  type DialogueEvent,
  type DialogueHandle,
  dialogueFor,
  type PlannerCounts,
} from './dialogue-sessions';
import {
  clientTurnId,
  clientTurnMessages,
  turnSource,
  validatedClientTurnId,
} from './dialogue-turn-source';
import {
  failureMessage,
  runErrorCode,
  safeContextExceeded,
} from './llm-failure';
import type { LongSession } from './long-session';
import { NoMessageFilter, stripNoMessage } from './no-message';
import { callOptionsFor } from './rag-caller';
import { userTextOf } from './rag-context-marker';
import { requestStart } from './request-start';
import { resolveRequestSystem } from './request-system-context';
import { extractText } from './session-turns';
import { hasUnansweredSapWrite } from './tool-journal';
import { responseMeasurement } from './usage/request-records';
import { type DialogueUsage, sumPlannerUsage } from './usage-wire';

function plannerObservers(handle: DialogueHandle) {
  let counts: PlannerCounts = {};
  handle.plannerCounts(counts);
  return {
    onToolCallCount(count: number, max?: number) {
      counts = { ...counts, toolCalls: count, maxToolCalls: max };
      handle.plannerCounts(counts);
    },
    onToolsSelected(selected: number, available: number) {
      counts = {
        ...counts,
        toolsSelected: selected,
        toolsAvailable: available,
      };
      handle.plannerCounts(counts);
    },
  };
}

export type DialogueStreamChunk = LlmStreamChunk & {
  clhUsage?: PlannerMessageUsage;
  clhMessageId?: string;
  clhMessageEnd?: string;
  clhTurnEnd?: true;
  clhActivity?: Extract<DialogueEvent, { kind: 'activity' | 'turn' }>;
  clhToolResult?: ToolCallRecord;
  clhToolResultWritten?: () => void;
};

const failedResponses = new WeakSet<Response>();
const failedResponseUsage = new WeakMap<OrchestratorError, DialogueUsage>();

export function failedDialogueUsage(
  error: OrchestratorError,
): DialogueUsage | undefined {
  return failedResponseUsage.get(error);
}

/** SSE failures keep HTTP 200 but do not confirm an outbox delivery. */
export function failDialogueResponse(response: Response): void {
  failedResponses.add(response);
}

/** Adapt planner turns to the existing chat response/error and history paths. */
export function dialogueChat(
  req: Request,
  userId: string,
  session: LongSession,
  destination: string,
  response: Response,
  attachmentRequest: Pick<Request, 'headers' | 'body'> = req,
  model?: string,
): {
  process(
    messages: Message[],
    opts?: AgentCallOptions,
  ): Promise<
    Result<SmartAgentResponse & { usage?: DialogueUsage }, OrchestratorError>
  >;
  streamProcess(
    messages: Message[],
    opts?: AgentCallOptions,
  ): AsyncIterable<Result<DialogueStreamChunk, OrchestratorError>>;
  follow(signal: AbortSignal): AsyncIterable<FollowItem> | undefined;
  hasFollow(): boolean;
  hasUnansweredSapWrite(): boolean;
} {
  const requestStartedAt = requestStart(req);
  let followHandle: Awaited<ReturnType<typeof dialogueFor>> | undefined;
  let dialogueHandle: DialogueHandle | undefined;
  let delivery: Delivery;
  let since: number;
  let resolveResponseEnded!: () => void;
  const responseEnded = new Promise<void>((resolve) => {
    resolveResponseEnded = resolve;
  });
  let stopToolResults = () => {};
  let disconnected = response.destroyed && !response.writableFinished;
  response.on('close', () => {
    stopToolResults();
    if (!response.writableFinished) disconnected = true;
    resolveResponseEnded();
  });
  const open = async (caller?: RagCaller, messages: Message[] = []) => {
    const handle = await dialogueFor(
      userId,
      session.key,
      destination,
      model,
      caller,
    );
    dialogueHandle = handle;
    await supersedeFollow(handle);
    const ack = req.headers['x-clh-ack'];
    if (typeof ack === 'string') {
      await handle.outbox.enterAckMode();
      if (ack !== 'none') await handle.outbox.confirmUpTo(ack);
    } else await handle.outbox.confirmByArrival();
    since = handle.state().settledSeq;
    delivery = handle.outbox.beginDelivery();
    const pending = handle.outbox.pending();
    await handle.factory.refresh(
      { headers: req.headers, user: cds.context?.user },
      destination,
    );
    setSessionDestination(userId, session.key, destination);
    await handle.drainPending();
    let successful = false;
    response.on('finish', () => {
      if (
        successful &&
        !disconnected &&
        !failedResponses.has(response) &&
        response.statusCode < 400
      )
        delivery.ended();
      resolveResponseEnded();
    });
    const originalSend = handle.session.send.bind(handle.session);
    const { abapGitRemote } = resolveRequestSystem(req.headers);
    const send: typeof originalSend = (text, options) =>
      handle.factory.withAbapGitRemote(abapGitRemote, () =>
        turnSource.run(
          req.headers['x-clh-client'] === 'webui' ? 'webui' : 'api',
          () =>
            clientTurnId.run(
              validatedClientTurnId(req.headers['x-clh-turn-id']),
              () =>
                clientTurnMessages.run(messages, () =>
                  originalSend(text, options),
                ),
            ),
        ),
      );
    return {
      send,
      handle,
      pending,
      complete: () => {
        successful = true;
      },
    };
  };

  return {
    hasFollow: () => followHandle !== undefined,
    hasUnansweredSapWrite: () =>
      hasUnansweredSapWrite(dialogueHandle?.toolJournal().values() ?? []),
    follow(signal) {
      return followHandle
        ? followDialogue(followHandle, {
            delivery,
            responseEnded,
            since,
            signal,
          })
        : undefined;
    },
    async process(messages: Message[], opts: AgentCallOptions | undefined) {
      let readFailedUsage: (() => PlannerMessageUsage | undefined) | undefined;
      try {
        const { handle, pending, complete, send } = await open(
          opts?.caller,
          messages,
        );
        const message = messages.filter((m) => m.role === 'user').at(-1);
        const trace = {
          ...opts?.trace,
          traceId: opts?.trace?.traceId ?? randomUUID(),
        };
        const context = await dialogueAttachments(
          attachmentRequest,
          userId,
          session.key,
          () => handle.coordinatorResolver(),
        );
        if (context) handle.attachments.set(trace, context);
        const replyId = randomUUID();
        const createdAt = Date.now();
        handle.replies.set(trace, { id: replyId, createdAt });
        readFailedUsage = () =>
          handle.state().lastFailedSeq > since
            ? handle.failedUsage?.()
            : undefined;
        const answer = await send(userText(message), {
          ...plannerObservers(handle),
          ...(handle.usage
            ? {
                usage: handle.usage.with({
                  requestId: trace.traceId,
                  traceId: trace.traceId,
                }),
              }
            : {}),
          ...(opts?.caller ? callOptionsFor(opts.caller) : {}),
          signal: opts?.signal,
          trace,
        })
          .finally(() => {
            handle.attachments.delete(trace);
            handle.replies.delete(trace);
          })
          .finally(() => handle.drainPending());
        const text = stripNoMessage(answer.text);
        const carried = [...pending];
        if (text.trim()) {
          const reply = {
            id: replyId,
            text,
            createdAt,
            trigger: 'user' as const,
            usage: answer.usage,
          };
          await handle.outbox.upsert([reply]);
          carried.push(reply);
        }
        responseMeasurement(response)?.expectMessages(carried.length);
        for (const message of carried) delivery.carried(message.id);
        const lastId = carried.at(-1)?.id;
        if (lastId) response.setHeader('x-clh-last-message', lastId);
        complete();
        return {
          ok: true,
          value: {
            content: carried.map((m) => m.text).join('\n\n'),
            usage: sumPlannerUsage(
              [...pending.map((m) => m.usage), answer.usage],
              { durationMs: Date.now() - requestStartedAt },
            ),
            stopReason: 'stop',
            iterations: 0,
            toolCallCount: 0,
          },
        };
      } catch (error) {
        const failure = plannerError(error);
        const usage = sumPlannerUsage([readFailedUsage?.()], {
          durationMs: Date.now() - requestStartedAt,
        });
        if (usage) failedResponseUsage.set(failure, usage);
        return { ok: false, error: failure };
      }
    },
    async *streamProcess(messages, opts) {
      const { handle, pending, complete, send } = await open(
        opts?.caller,
        messages,
      );
      let hasContent = false;
      let replyUsage: PlannerMessageUsage | undefined;
      for (const message of pending) {
        if (!message.text.trim()) continue;
        if (hasContent) yield { ok: true, value: { content: '\n\n' } };
        hasContent = true;
        yield { ok: true, value: { content: '', clhMessageId: message.id } };
        yield { ok: true, value: { content: message.text } };
        delivery.carried(message.id);
        yield {
          ok: true,
          value: {
            content: '',
            clhMessageEnd: message.id,
            clhUsage: message.usage,
          },
        };
      }
      const replyId = randomUUID();
      const createdAt = Date.now();
      let text = '';
      let replyStarted = false;
      // Callback deltas must reach the socket while send is still running.
      const queue: Array<Result<DialogueStreamChunk, OrchestratorError>> = [];
      let wake: (() => void) | undefined;
      let finished = false;
      let receivedPartial = false;
      const filter = new NoMessageFilter();
      let failure: OrchestratorError | undefined;
      const push = (chunk: Result<DialogueStreamChunk, OrchestratorError>) => {
        queue.push(chunk);
        wake?.();
      };
      const message = messages.filter((m) => m.role === 'user').at(-1);
      const trace = {
        ...opts?.trace,
        traceId: opts?.trace?.traceId ?? randomUUID(),
      };
      const context = await dialogueAttachments(
        attachmentRequest,
        userId,
        session.key,
        () => handle.coordinatorResolver(),
      );
      if (context) handle.attachments.set(trace, context);
      handle.replies.set(trace, { id: replyId, createdAt });
      const unsubscribe = handle.subscribe(
        (event) => {
          if (event.kind === 'activity' || event.kind === 'turn')
            push({ ok: true, value: { content: '', clhActivity: event } });
          if (event.kind === 'tool-result')
            push({
              ok: true,
              value: {
                content: '',
                clhToolResult: event.record,
                clhToolResultWritten: event.written,
              },
            });
        },
        undefined,
        true,
      );
      stopToolResults = unsubscribe;
      if (disconnected || response.writableFinished) unsubscribe();
      const sending = send(userText(message), {
        ...plannerObservers(handle),
        ...(handle.usage
          ? {
              usage: handle.usage.with({
                requestId: trace.traceId,
                traceId: trace.traceId,
              }),
            }
          : {}),
        ...(opts?.caller ? callOptionsFor(opts.caller) : {}),
        signal: opts?.signal,
        trace,
        onPartial(chunk) {
          if (chunk.kind === 'content') {
            if (!chunk.delta) return;
            receivedPartial = true;
            const content = filter.push(chunk.delta);
            if (content) push({ ok: true, value: { content } });
          }
        },
      })
        .finally(() => {
          handle.attachments.delete(trace);
          handle.replies.delete(trace);
        })
        .then(
          (answer) => {
            replyUsage = answer.usage;
            const content = receivedPartial
              ? filter.finish()
              : stripNoMessage(answer.text);
            if (content) push({ ok: true, value: { content } });
          },
          (error) => {
            failure = plannerError(error);
          },
        )
        .finally(() => {
          unsubscribe();
          stopToolResults = () => {};
          finished = true;
          wake?.();
        });
      while (!finished || queue.length) {
        if (queue.length) {
          const chunk = queue.shift();
          if (chunk) {
            if (chunk.ok && chunk.value.content) {
              text += chunk.value.content;
              if (!replyStarted) {
                if (!text.trim()) continue;
                replyStarted = true;
                if (hasContent) yield { ok: true, value: { content: '\n\n' } };
                yield {
                  ok: true,
                  value: { content: '', clhMessageId: replyId },
                };
                chunk.value.content = text;
              }
            }
            yield chunk;
          }
        } else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
      await sending;
      await handle.drainPending();
      if (failure) {
        yield {
          ok: true,
          value: { content: '', clhUsage: handle.failedUsage?.() },
        };
        throw (
          safeContextExceeded(failure) ??
          Object.assign(
            new Error(`Planner turn failed: ${failureMessage(failure)}`),
            {
              code: failure.code,
            },
          )
        );
      }
      if (text.trim()) {
        await handle.outbox.upsert([
          { id: replyId, text, createdAt, trigger: 'user', usage: replyUsage },
        ]);
        delivery.carried(replyId);
      }
      if (replyStarted)
        yield {
          ok: true,
          value: { content: '', clhMessageEnd: replyId, clhUsage: replyUsage },
        };
      else if (replyUsage)
        yield { ok: true, value: { content: '', clhUsage: replyUsage } };
      yield { ok: true, value: { content: '', clhTurnEnd: true } };
      if (handle.state().status) followHandle = handle;
      complete();
      yield { ok: true, value: { content: '', finishReason: 'stop' } };
    },
  };
}

function plannerError<T>(error: T): OrchestratorError {
  const overflow = safeContextExceeded(error);
  if (overflow) return overflow;
  const cause = error instanceof Error ? error : new Error(String(error));
  return Object.assign(cause, {
    code: runErrorCode(error) ?? 'PLANNER_ERROR',
  });
}

function userText(message: Message | undefined): string {
  if (!message) return '';
  return typeof message.content === 'string' || message.content === null
    ? userTextOf(message as { content: string | null })
    : extractText(message.content);
}
