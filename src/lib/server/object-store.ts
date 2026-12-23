import {
	BLOG_IMAGE_BASE_URL,
	R2_ACCESS_KEY_ID,
	R2_ACCOUNT_ID,
	R2_IMAGE_BUCKET,
	R2_MASTERS_BUCKET,
	R2_MASTERS_JURISDICTION,
	R2_SECRET_ACCESS_KEY
} from '$app/env/private';
import { AwsClient } from 'aws4fetch';

export interface ObjectStore {
	list(prefix: string): Promise<Set<string>>;
	putIfAbsent(key: string, bytes: Uint8Array, contentType: string): Promise<'created' | 'exists'>;
	delete(key: string): Promise<void>;
}

export interface ReadableObjectStore extends ObjectStore {
	get(key: string): Promise<Uint8Array | null>;
}

export type ObjectStoreConfig = {
	accountId: string;
	accessKeyId: string;
	secretAccessKey: string;
	imageBucket: string;
	mastersBucket: string;
	imageBaseUrl: string;
	endpoint: string;
	mastersEndpoint: string;
};

export type ObjectStoreLimits = {
	maxListPages: number;
	requestTimeoutMs: number;
	maxAttempts: number;
	backoffMs: number;
	timeoutSignal?: (ms: number) => AbortSignal;
};

export const DEFAULT_LIMITS: ObjectStoreLimits = {
	maxListPages: 20,
	requestTimeoutMs: 30_000,
	maxAttempts: 3,
	backoffMs: 250
};

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export class ObjectStoreError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ObjectStoreError';
	}
}

type EnvSource = {
	R2_ACCOUNT_ID?: string;
	R2_ACCESS_KEY_ID?: string;
	R2_SECRET_ACCESS_KEY?: string;
	R2_IMAGE_BUCKET?: string;
	R2_MASTERS_BUCKET?: string;
	R2_MASTERS_JURISDICTION?: string;
	BLOG_IMAGE_BASE_URL?: string;
};

const privateEnv: EnvSource = {
	R2_ACCOUNT_ID,
	R2_ACCESS_KEY_ID,
	R2_SECRET_ACCESS_KEY,
	R2_IMAGE_BUCKET,
	R2_MASTERS_BUCKET,
	R2_MASTERS_JURISDICTION,
	BLOG_IMAGE_BASE_URL
};

const JURISDICTIONS: ReadonlySet<string> = new Set(['eu', 'fedramp']);

export function loadObjectStoreConfig(source: EnvSource = privateEnv): ObjectStoreConfig | null {
	const accountId = source.R2_ACCOUNT_ID?.trim();
	const accessKeyId = source.R2_ACCESS_KEY_ID?.trim();
	const secretAccessKey = source.R2_SECRET_ACCESS_KEY?.trim();
	const imageBucket = source.R2_IMAGE_BUCKET?.trim();
	const mastersBucket = source.R2_MASTERS_BUCKET?.trim();
	const imageBaseUrl = source.BLOG_IMAGE_BASE_URL?.trim().replace(/\/+$/, '');
	if (!accountId || !accessKeyId || !secretAccessKey || !imageBucket || !mastersBucket || !imageBaseUrl) {
		return null;
	}
	const jurisdiction = source.R2_MASTERS_JURISDICTION?.trim() ?? '';
	if (jurisdiction && !JURISDICTIONS.has(jurisdiction)) return null;
	const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
	return {
		accountId,
		accessKeyId,
		secretAccessKey,
		imageBucket,
		mastersBucket,
		imageBaseUrl,
		endpoint,
		mastersEndpoint: jurisdiction ? `https://${accountId}.${jurisdiction}.r2.cloudflarestorage.com` : endpoint
	};
}

export function createMemoryObjectStore(): ReadableObjectStore & {
	objects: Map<string, { bytes: Uint8Array; contentType: string }>;
} {
	const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
	return {
		objects,
		async list(prefix) {
			return new Set([...objects.keys()].filter((key) => key.startsWith(prefix)));
		},
		async get(key) {
			return objects.get(key)?.bytes.slice() ?? null;
		},
		async putIfAbsent(key, bytes, contentType) {
			if (objects.has(key)) return 'exists';
			objects.set(key, { bytes: bytes.slice(), contentType });
			return 'created';
		},
		async delete(key) {
			objects.delete(key);
		}
	};
}

export function createR2ObjectStore(
	config: ObjectStoreConfig,
	bucket: string,
	limits: ObjectStoreLimits = DEFAULT_LIMITS
): ReadableObjectStore {
	const client = new AwsClient({
		accessKeyId: config.accessKeyId,
		secretAccessKey: config.secretAccessKey,
		service: 's3',
		region: 'auto',
		retries: 0
	});
	const endpoint = bucket === config.mastersBucket ? config.mastersEndpoint : config.endpoint;
	const bucketUrl = `${endpoint}/${encodeURIComponent(bucket)}`;
	let tail: Promise<unknown> = Promise.resolve();

	function serial<T>(task: () => Promise<T>): Promise<T> {
		const result = tail.then(task);
		tail = result.catch(() => {});
		return result;
	}

	function requestSignal(): AbortSignal {
		return limits.timeoutSignal ? limits.timeoutSignal(limits.requestTimeoutMs) : AbortSignal.timeout(limits.requestTimeoutMs);
	}

	async function attempt(url: string, init: RequestInit, what: string): Promise<Reply> {
		for (let n = 1; ; n++) {
			const failure = await tryOnce(url, init, what);
			if (failure.reply) return failure.reply;
			if (n >= limits.maxAttempts) throw new ObjectStoreError(`${failure.reason} after ${n} attempts`);
			await new Promise((resolve) => setTimeout(resolve, limits.backoffMs * n));
		}
	}

	async function tryOnce(
		url: string,
		init: RequestInit,
		what: string
	): Promise<{ reply: Reply; reason?: never } | { reply?: never; reason: string }> {
		let reply: Reply;
		try {
			const response = await client.fetch(url, { ...init, signal: requestSignal() });
			reply = { status: response.status, bytes: await readBody(response) };
		} catch (error) {
			return { reason: `${what} failed: ${describeNetworkError(error, limits.requestTimeoutMs)}` };
		}
		if (reply.status < 500) return { reply };
		return { reason: `${what} failed: HTTP ${reply.status}${errorCode(replyText(reply))}` };
	}

	async function listPage(prefix: string, token: string | null): Promise<Reply> {
		const url = new URL(bucketUrl);
		url.searchParams.set('list-type', '2');
		url.searchParams.set('prefix', prefix);
		if (token) url.searchParams.set('continuation-token', token);
		return attempt(url.href, { method: 'GET' }, `list ${bucket}/${prefix}`);
	}

	async function listAll(prefix: string): Promise<Set<string>> {
		const keys = new Set<string>();
		let token: string | null = null;
		for (let page = 1; page <= limits.maxListPages; page++) {
			const reply = await listPage(prefix, token);
			const body = replyText(reply);
			if (!isOk(reply)) {
				throw new ObjectStoreError(`list ${bucket}/${prefix} failed: HTTP ${reply.status}${errorCode(body)}`);
			}
			for (const match of body.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.add(decodeXml(match[1]));
			const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(body);
			if (!/<IsTruncated>true<\/IsTruncated>/.test(body)) return keys;
			if (!next) throw new ObjectStoreError(`list ${bucket}/${prefix} failed: truncated without a continuation token`);
			token = decodeXml(next[1]);
		}
		throw new ObjectStoreError(
			`list ${bucket}/${prefix} exceeds ${limits.maxListPages} pages (${limits.maxListPages * 1000} objects)`
		);
	}

	async function put(key: string, bytes: Uint8Array, contentType: string): Promise<'created' | 'exists'> {
		const url = `${bucketUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
		const response = await attempt(
			url,
			{
				method: 'PUT',
				body: bytes as BodyInit,
				headers: {
					'Content-Type': contentType,
					'Cache-Control': IMMUTABLE_CACHE_CONTROL,
					'If-None-Match': '*'
				}
			},
			`put ${bucket}/${key}`
		);
		if (response.status === 412) return 'exists';
		if (!isOk(response)) {
			throw new ObjectStoreError(`put ${bucket}/${key} failed: HTTP ${response.status}${errorCode(replyText(response))}`);
		}
		return 'created';
	}

	async function read(key: string): Promise<Uint8Array | null> {
		const url = `${bucketUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
		const response = await attempt(url, { method: 'GET' }, `get ${bucket}/${key}`);
		if (response.status === 404) return null;
		if (!isOk(response)) {
			throw new ObjectStoreError(`get ${bucket}/${key} failed: HTTP ${response.status}${errorCode(replyText(response))}`);
		}
		return response.bytes;
	}

	async function remove(key: string): Promise<void> {
		const url = `${bucketUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
		const response = await attempt(url, { method: 'DELETE' }, `delete ${bucket}/${key}`);
		if (isOk(response) || response.status === 404) return;
		throw new ObjectStoreError(`delete ${bucket}/${key} failed: HTTP ${response.status}${errorCode(replyText(response))}`);
	}

	return {
		get: (key) => serial(() => read(key)),
		list: (prefix) => serial(() => listAll(prefix)),
		putIfAbsent: (key, bytes, contentType) => serial(() => put(key, bytes, contentType)),
		delete: (key) => serial(() => remove(key))
	};
}

type Reply = { status: number; bytes: Uint8Array };

function isOk(reply: Reply): boolean {
	return reply.status >= 200 && reply.status < 300;
}

function replyText(reply: Reply): string {
	return new TextDecoder().decode(reply.bytes);
}

async function readBody(response: Response): Promise<Uint8Array> {
	try {
		return new Uint8Array(await response.arrayBuffer());
	} catch (error) {
		if (response.status >= 400 && response.status < 500) return new Uint8Array();
		throw error;
	}
}

function describeNetworkError(error: unknown, timeoutMs: number): string {
	if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
		return `timed out after ${timeoutMs} ms`;
	}
	const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
	return typeof cause?.code === 'string' ? `network error ${cause.code}` : 'network error';
}

function errorCode(body: string): string {
	const code = /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(body);
	return code ? ` ${code[1]}` : '';
}

function decodeXml(text: string): string {
	return text
		.replace(/&#(x[0-9a-fA-F]+|[0-9]+);/g, (entity, value: string) => {
			const code = value[0] === 'x' ? Number.parseInt(value.slice(1), 16) : Number.parseInt(value, 10);
			return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
		})
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, '&');
}
