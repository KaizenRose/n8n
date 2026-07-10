import { Service } from '@n8n/di';
import type express from 'express';
import { parseHitlCallbackReference, verifyHitlCallbackReference } from 'n8n-core';
import { jsonParse } from 'n8n-workflow';

import { WaitingWebhooks } from './waiting-webhooks';
import type { IWebhookResponseCallbackData, WaitingWebhookRequest } from './webhook.types';

interface TelegramCallbackUpdate {
	callback_query?: {
		data?: string;
	};
}

/**
 * Receives Telegram callback-button taps (one fixed URL, registered directly
 * by the Telegram node when the bot's webhook is free) and resumes the
 * matching Send and Wait execution. The reference travels in `callback_query.data`
 * and is verified here via HMAC; it carries no Telegram credential, so the
 * `X-Telegram-Bot-Api-Secret-Token` header is verified downstream by the
 * Telegram node's own webhook handler, which holds the bot credential.
 */
@Service()
export class TelegramInteractionWebhooks extends WaitingWebhooks {
	async executeWebhook(
		req: WaitingWebhookRequest,
		res: express.Response,
	): Promise<IWebhookResponseCallbackData> {
		if (req.method !== 'POST') {
			res.status(404).send('');
			return { noWebhookResponse: true };
		}

		await req.readRawBody();
		const update = jsonParse<TelegramCallbackUpdate>(req.rawBody?.toString() ?? '', {
			fallbackValue: {},
		});

		const parsed = parseHitlCallbackReference(update.callback_query?.data ?? '');
		if (!parsed) {
			res.status(400).send('');
			return { noWebhookResponse: true };
		}

		if (!verifyHitlCallbackReference(parsed, this.instanceSettings.hmacSignatureSecret)) {
			// Don't reveal whether the execution id exists.
			res.status(404).send('');
			return { noWebhookResponse: true };
		}

		const execution = await this.getExecution(parsed.executionId);
		if (!execution) {
			res.status(404).send('');
			return { noWebhookResponse: true };
		}

		if (execution.status === 'running' || execution.finished || execution.data?.resultData?.error) {
			// Replayed or late tap: nothing left to resume.
			res.status(409).send('');
			return { noWebhookResponse: true };
		}

		const lastNodeExecuted = execution.data.resultData.lastNodeExecuted as string;
		const workflow = this.createWorkflow(execution.workflowData);
		const nodeId = workflow.getNode(lastNodeExecuted)?.id;
		if (!nodeId) {
			res.status(404).send('');
			return { noWebhookResponse: true };
		}

		return await this.getWebhookExecutionData({
			execution,
			req,
			res,
			lastNodeExecuted,
			executionId: parsed.executionId,
			suffix: nodeId,
		});
	}
}
