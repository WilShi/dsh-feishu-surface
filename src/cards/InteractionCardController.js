/**
 * InteractionCardController: the approval/question card flows.
 *
 * The surface's answerers (`handleApprovalRequest`, `askQuestions`) post a
 * card, wait for the card callback (or timeout / abort), and settle exactly
 * once — through the {@link InteractionRegistry}. This controller owns those
 * flows plus the multi-select / free-text question state and the
 * approval/question card actions, behind the {@link InteractionCardHost}
 * seam. The Bridge keeps only the message routing that feeds it (a free-text
 * answer arrives as the next chat message).
 *
 * @module @dsh-feishu/dsh-feishu/cards/InteractionCardController
 */
import { InteractionRegistry } from './interactions.js';
import { buildApprovalCard, buildApprovalDecidedCard, buildQuestionAnsweredCard, buildQuestionCard, } from './render.js';
/** The interaction card controller. One instance per bridge. */
export class InteractionCardController {
    host;
    interactions = new InteractionRegistry();
    /** Multi-select question state per request id (toggle + submit). */
    questionState = new Map();
    /** Chats awaiting free-text answers (FIFO request ids per chat). */
    awaitingQuestionAnswers = new Map();
    /** Monotonic approval request counter (card callback correlation ids). */
    approvalSeq = 0;
    /** Monotonic question request counter (caller-provided ids are not unique). */
    questionSeq = 0;
    constructor(host) {
        this.host = host;
    }
    /** Detach every pending interaction (bridge disposal). */
    dispose() {
        this.interactions.dispose();
    }
    /**
     * Handle one `approval/request` (the surface's answerer): map the agent to
     * its chat, post an approval card, and wait for the card callback (or
     * timeout/abort → `'cancelled'`). Fail-closed `'unavailable'` when the
     * chat is unknown or the card cannot be posted.
     * @param request - the approval request.
     * @returns the settlement outcome.
     */
    async handleApprovalRequest(request) {
        const chatId = this.host.sessionMap.chatFor(String(request.agent.session.id));
        if (chatId === undefined) {
            this.host.logger.warn(`approval request for session ${String(request.agent.session.id)} has no chat; failing closed`);
            return 'unavailable';
        }
        this.approvalSeq += 1;
        const requestId = `approval-${this.approvalSeq}`;
        const ownerOpenId = this.host.requesterOpenIdFor?.(chatId);
        this.host.logger.debug(`approval request ${requestId} for session ${String(request.agent.session.id)} -> chat ${chatId} (tool ${request.toolName})`);
        let messageId;
        try {
            const sent = await this.host.transport.sendCard(chatId, buildApprovalCard(request.toolName, request.reason, requestId, this.host.cardMentionFor(chatId)));
            messageId = sent.messageId;
        }
        catch (error) {
            this.host.logger.warn(`approval card send failed: ${String(error)}`);
            return 'unavailable';
        }
        return new Promise((resolve) => {
            this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
                this.host.logger.debug(`approval ${requestId} settled: ${String(outcome)}`);
                // Turn the card into its static decided state, deferred out of the
                // card-callback ACK (botmux rule), then re-assert the streaming card.
                const settled = outcome;
                setTimeout(() => {
                    void this.host.transport
                        .updateCard(messageId, buildApprovalDecidedCard(settled))
                        .catch((error) => {
                        this.host.logger.warn(`approval card settle update failed: ${String(error)}`);
                    });
                }, 0);
                this.host.syncCard(chatId);
                resolve(settled);
            }, this.host.interactionTimeoutMs);
            if (request.signal !== undefined) {
                request.signal.addEventListener('abort', () => {
                    this.interactions.abort(requestId, 'cancelled');
                });
            }
        });
    }
    /**
     * Answer one `AskUserQuestionRequest` as the surface's userQuestions
     * provider: post a question card per item and collect the answers through
     * card callbacks (or the next chat message for free-text questions).
     * @param request - the questions to ask.
     * @returns the structured answers.
     */
    async askQuestions(request) {
        const agent = request.agent;
        const chatId = agent === undefined ? undefined : this.host.sessionMap.chatFor(String(agent.session.id));
        if (chatId === undefined) {
            this.host.logger.warn('user question has no chat to render into; answering cancelled');
            return {
                answers: request.questions.map((question) => ({ id: question.id, selected: [] })),
            };
        }
        if (request.questions.length === 0)
            return { answers: [] };
        const ownerOpenId = this.host.requesterOpenIdFor?.(chatId);
        this.host.logger.debug(`question request: ${request.questions.length} item(s) -> chat ${chatId}`);
        const answers = new Map();
        let resolveAllPromise;
        const allDone = new Promise((resolve) => {
            resolveAllPromise = resolve;
        });
        let pendingCount = request.questions.length;
        let settled = false;
        const resolveAll = () => {
            if (settled)
                return;
            settled = true;
            resolveAllPromise();
        };
        const settleOne = (answer) => {
            if (answers.has(answer.id))
                return;
            this.host.logger.debug(`question ${answer.id} settled: ${answer.selected.join(', ') || answer.custom || '(empty)'}`);
            answers.set(answer.id, answer);
            pendingCount -= 1;
            if (pendingCount <= 0)
                resolveAll();
        };
        const viewOf = (question, requestId) => ({
            id: requestId,
            question: question.question,
            detail: question.detail,
            header: question.header,
            options: question.options ?? [],
            multiSelect: question.multiSelect ?? false,
            intent: question.intent,
        });
        const requestIds = [];
        for (const question of request.questions) {
            this.questionSeq += 1;
            const requestId = `question-${this.questionSeq}`;
            requestIds.push(requestId);
            const view = viewOf(question, requestId);
            let sent;
            try {
                sent = await this.host.transport.sendCard(chatId, buildQuestionCard(view, [], this.host.cardMentionFor(chatId)));
            }
            catch (error) {
                this.host.logger.warn(`question card send failed: ${String(error)}`);
                settleOne({ id: question.id, selected: [] });
                continue;
            }
            const messageId = sent.messageId;
            // Once answered, the card becomes a static confirmation (no buttons —
            // further taps do nothing, user report). Deferred out of the card
            // callback ACK. The target is the LATEST card the interaction points
            // at (a multi-select re-post retargets it), not the initial post.
            const finalizeCard = (targetMessageId, answerText) => {
                setTimeout(() => {
                    void this.host.transport
                        .updateCard(targetMessageId, buildQuestionAnsweredCard(question.question, answerText))
                        .catch((error) => {
                        this.host.logger.warn(`question card settle update failed: ${String(error)}`);
                    });
                }, 0);
            };
            if (view.options.length === 0) {
                // Free-text: await the next message in this chat.
                const queue = this.awaitingQuestionAnswers.get(chatId) ?? [];
                queue.push({ requestId });
                this.awaitingQuestionAnswers.set(chatId, queue);
                this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
                    this.removeFreeTextRequest(chatId, requestId);
                    const cancelled = outcome === 'cancelled';
                    const text = cancelled ? '' : outcome;
                    finalizeCard(messageId, cancelled ? 'cancelled' : outcome);
                    settleOne({ id: question.id, selected: [], ...(text === '' ? {} : { custom: text }) });
                }, this.host.interactionTimeoutMs);
                continue;
            }
            if (view.multiSelect) {
                this.questionState.set(requestId, { chatId, view, selection: [], messageId });
                this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
                    const state = this.questionState.get(requestId);
                    this.questionState.delete(requestId);
                    const selected = outcome === 'cancelled' ? [] : (state?.selection ?? []);
                    finalizeCard(state?.messageId ?? messageId, selected.length === 0 ? 'cancelled' : selected.join(', '));
                    settleOne({ id: question.id, selected });
                }, this.host.interactionTimeoutMs);
                continue;
            }
            // Single-select: the chosen option label is the outcome.
            this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
                const cancelled = outcome === 'cancelled';
                finalizeCard(messageId, cancelled ? 'cancelled' : outcome);
                settleOne({ id: question.id, selected: cancelled ? [] : [outcome] });
            }, this.host.interactionTimeoutMs);
        }
        let abortRequest;
        if (request.signal !== undefined) {
            abortRequest = () => {
                for (const [index, question] of request.questions.entries()) {
                    const requestId = requestIds[index];
                    if (requestId === undefined)
                        continue;
                    this.removeFreeTextRequest(chatId, requestId);
                    if (!answers.has(question.id))
                        settleOne({ id: question.id, selected: [] });
                    this.interactions.abort(requestId, 'cancelled');
                }
                resolveAll();
            };
            request.signal.addEventListener('abort', abortRequest, { once: true });
            if (request.signal.aborted)
                abortRequest();
        }
        await allDone;
        if (request.signal !== undefined && abortRequest !== undefined)
            request.signal.removeEventListener('abort', abortRequest);
        return {
            answers: request.questions.map((question) => answers.get(question.id) ?? { id: question.id, selected: [] }),
        };
    }
    /**
     * A free-text question answer arrives as the next chat message. Returns
     * whether the message was consumed as an answer (the caller must NOT turn
     * it into a turn).
     * @param chatId - the chat.
     * @param text - the message text (the answer).
     * @returns whether a question was awaiting and answered.
     */
    answerFreeText(chatId, text, senderOpenId) {
        const queue = this.awaitingQuestionAnswers.get(chatId);
        if (queue === undefined)
            return false;
        while (queue.length > 0) {
            const awaiting = queue.shift();
            if (queue.length === 0)
                this.awaitingQuestionAnswers.delete(chatId);
            if (awaiting !== undefined && this.interactions.resolveDirect(awaiting.requestId, chatId, senderOpenId, text))
                return true;
        }
        this.awaitingQuestionAnswers.delete(chatId);
        return false;
    }
    /** Remove one free-text request without disturbing the rest of the queue. */
    removeFreeTextRequest(chatId, requestId) {
        const queue = this.awaitingQuestionAnswers.get(chatId);
        if (queue === undefined)
            return;
        const remaining = queue.filter((entry) => entry.requestId !== requestId);
        if (remaining.length === 0)
            this.awaitingQuestionAnswers.delete(chatId);
        else
            this.awaitingQuestionAnswers.set(chatId, remaining);
    }
    /**
     * Handle one interaction card action (approval / question /
     * question-toggle / question-submit / question-cancel). These settle
     * pending interactions; other kinds are ignored (the Bridge routes them).
     * @param action - the normalized card callback.
     */
    async handleCardAction(action) {
        switch (action.value.kind) {
            case 'approval': {
                const id = action.value.id;
                const decision = action.value.decision;
                if (id === undefined || (decision !== 'allow' && decision !== 'reject'))
                    return;
                this.interactions.resolveOnce(id, action.chatId, action.messageId, action.operatorOpenId, decision === 'allow' ? 'allowed-once' : 'rejected');
                return;
            }
            case 'question': {
                // Single-select: the chosen option label is the answer.
                const id = action.value.id;
                const answer = action.value.answer;
                if (id === undefined || answer === undefined)
                    return;
                this.interactions.resolveOnce(this.questionRequestId(id), action.chatId, action.messageId, action.operatorOpenId, answer);
                return;
            }
            case 'question-toggle': {
                // Multi-select: flip one option and re-post the card with
                // checkmarks; the newest card becomes the interaction target.
                const id = this.questionRequestId(action.value.id ?? '');
                const option = action.value.option;
                const state = this.questionState.get(id);
                if (state === undefined || option === undefined)
                    return;
                if (!this.interactions.accepts(id, action.chatId, action.messageId, action.operatorOpenId))
                    return;
                state.selection = state.selection.includes(option)
                    ? state.selection.filter((entry) => entry !== option)
                    : [...state.selection, option];
                try {
                    const sent = await this.host.transport.sendCard(state.chatId, buildQuestionCard(state.view, state.selection));
                    this.interactions.retarget(id, sent.messageId);
                    state.messageId = sent.messageId;
                }
                catch (error) {
                    this.host.logger.warn(`question toggle re-post failed: ${String(error)}`);
                }
                return;
            }
            case 'question-submit': {
                const id = this.questionRequestId(action.value.id ?? '');
                this.interactions.resolveOnce(id, action.chatId, action.messageId, action.operatorOpenId, 'submit');
                return;
            }
            case 'question-cancel': {
                const id = this.questionRequestId(action.value.id ?? '');
                this.removeFreeTextRequest(action.chatId, id);
                this.interactions.resolveOnce(id, action.chatId, action.messageId, action.operatorOpenId, 'cancelled');
                return;
            }
            default:
                // Not an interaction action (streaming/panel) — ignore.
                return;
        }
    }
    /** Accept ht.4 opaque ids while tolerating callbacks from older cards. */
    questionRequestId(value) {
        return value.startsWith('question-') ? value : `question-${value}`;
    }
}
