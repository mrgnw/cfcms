import {
	BLOG_IMAGE_BASE_URL,
	R2_ACCESS_KEY_ID,
	R2_ACCOUNT_ID,
	R2_IMAGE_BUCKET,
	R2_MASTERS_BUCKET,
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
};

export type ObjectStoreLimits = {
	maxListPages: number;
	requestTimeoutMs: number;
	maxAttempts: number;
	backoffMs: number;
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
	BLOG_IMAGE_BASE_URL?: string;
};

const privateEnv: EnvSource = {
	R2_ACCOUNT_ID,
	R2_ACCESS_KEY_ID,
	R2_SECRET_ACCESS_KEY,
	R2_IMAGE_BUCKET,
	R2_MASTERS_BUCKET,
	BLOG_IMAGE_BASE_URL
};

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
	return {
		accountId,
		accessKeyId,
		secretAccessKey,
		imageBucket,
		mastersBucket,
		imageBaseUrl,
		endpoint: `https://${accountId}.r2.cloudflarestorage.com`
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
	const bucketUrl = `${config.endpoint}/${encodeURIComponent(bucket)}`;
	let tail: Promise<unknown> = Promise.resolve();

	function serial<T>(task: () => Promise<T>): Promise<T> {
		const result = tail.then(task);
		tail = result.catch(() => {});
		return result;
	}

	async function attempt(url: string, init: RequestInit, what: string): Promise<Response> {
		for (let n = 1; ; n++) {
			const failure = await tryOnce(url, init, what);
			if (failure.response) return failure.response;
			if (n >= limits.maxAttempts) throw new ObjectStoreError(`${failure.reason} after ${n} attempts`);
			await new Promise((resolve) => setTimeout(resolve, limits.backoffMs * n));
		}
	}

	async function tryOnce(
		url: string,
		init: RequestInit,
		what: string
	): Promise<{ response: Response; reason?: never } | { response?: never; reason: string }> {
		let response: Response;
		try {
			response = await client.fetch(url, { ...init, signal: AbortSignal.timeout(limits.requestTimeoutMs) });
		} catch (error) {
			return { reason: `${what} failed: ${describeNetworkError(error, limits.requestTimeoutMs)}` };
		}
		if (response.status < 500) return { response };
		const code = errorCode(await response.text().catch(() => ''));
		return { reason: `${what} failed: HTTP ${response.status}${code}` };
	}

	async function listPage(prefix: string, token: string | null): Promise<Response> {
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
			const response = await listPage(prefix, token);
			const body = await response.text();
			if (!response.ok) {
				throw new ObjectStoreError(`list ${bucket}/${prefix} failed: HTTP ${response.status}${errorCode(body)}`);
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
		const body = await response.text();
		if (response.status === 412) return 'exists';
		if (!response.ok) throw new ObjectStoreError(`put ${bucket}/${key} failed: HTTP ${response.status}${errorCode(body)}`);
		return 'created';
	}

	async function read(key: string): Promise<Uint8Array | null> {
		const url = `${bucketUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
		const response = await attempt(url, { method: 'GET' }, `get ${bucket}/${key}`);
		if (response.status === 404) return null;
		if (!response.ok) {
			throw new ObjectStoreError(`get ${bucket}/${key} failed: HTTP ${response.status}${errorCode(await response.text())}`);
		}
		return new Uint8Array(await response.arrayBuffer());
	}

	async function remove(key: string): Promise<void> {
		const url = `${bucketUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
		const response = await attempt(url, { method: 'DELETE' }, `delete ${bucket}/${key}`);
		const body = await response.text();
		if (response.ok || response.status === 404) return;
		throw new ObjectStoreError(`delete ${bucket}/${key} failed: HTTP ${response.status}${errorCode(body)}`);
	}

	return {
		get: (key) => serial(() => read(key)),
		list: (prefix) => serial(() => listAll(prefix)),
		putIfAbsent: (key, bytes, contentType) => serial(() => put(key, bytes, contentType)),
		delete: (key) => serial(() => remove(key))
	};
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
