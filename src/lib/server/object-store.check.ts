import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
	createMemoryObjectStore,
	createR2ObjectStore,
	IMMUTABLE_CACHE_CONTROL,
	loadObjectStoreConfig,
	ObjectStoreError,
	type ObjectStoreConfig,
	type ObjectStoreLimits
} from './object-store.ts';

const SECRET = 'secret-key-that-must-never-leak';
const FAST: ObjectStoreLimits = { maxListPages: 20, requestTimeoutMs: 2000, maxAttempts: 3, backoffMs: 1 };

type Handler = (request: IncomingMessage, response: ServerResponse, body: Buffer) => void;

async function withFakeS3(
	handler: Handler,
	run: (config: ObjectStoreConfig, requests: IncomingMessage[]) => Promise<void>
): Promise<void> {
	const requests: IncomingMessage[] = [];
	const server: Server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			requests.push(request);
			handler(request, response, Buffer.concat(chunks));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	const config: ObjectStoreConfig = {
		accountId: 'account',
		accessKeyId: 'access-key',
		secretAccessKey: SECRET,
		imageBucket: 'images',
		mastersBucket: 'masters',
		imageBaseUrl: 'https://img.example.test',
		endpoint: `http://127.0.0.1:${port}`,
		mastersEndpoint: `http://127.0.0.1:${port}`
	};
	try {
		await run(config, requests);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

function listingXml(keys: string[], next: string | null): string {
	const contents = keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('');
	const tail = next ? `<IsTruncated>true</IsTruncated><NextContinuationToken>${next}</NextContinuationToken>` : '<IsTruncated>false</IsTruncated>';
	return `<?xml version="1.0"?><ListBucketResult><Prefix>r1/</Prefix>${contents}${tail}</ListBucketResult>`;
}

function errorXml(code: string): string {
	return `<?xml version="1.0"?><Error><Code>${code}</Code><Message>nope</Message></Error>`;
}

test('memory store lists by prefix and never overwrites', async () => {
	const store = createMemoryObjectStore();
	assert.equal(await store.putIfAbsent('r1/aa/560.avif', new Uint8Array([1]), 'image/avif'), 'created');
	assert.equal(await store.putIfAbsent('r1/aa/560.avif', new Uint8Array([2]), 'image/avif'), 'exists');
	await store.putIfAbsent('r2/bb/560.avif', new Uint8Array([3]), 'image/avif');
	assert.deepEqual(await store.list('r1/'), new Set(['r1/aa/560.avif']));
	assert.deepEqual(await store.list('r'), new Set(['r1/aa/560.avif', 'r2/bb/560.avif']));
	assert.deepEqual(await store.list('x/'), new Set());
	assert.deepEqual([...store.objects.get('r1/aa/560.avif')!.bytes], [1]);
});

test('config loads only when every variable is set', () => {
	const full = {
		R2_ACCOUNT_ID: 'acct',
		R2_ACCESS_KEY_ID: 'id',
		R2_SECRET_ACCESS_KEY: 'secret',
		R2_IMAGE_BUCKET: 'images',
		R2_MASTERS_BUCKET: 'masters',
		BLOG_IMAGE_BASE_URL: 'https://img.example.test/'
	};
	const config = loadObjectStoreConfig(full);
	assert.equal(config?.imageBaseUrl, 'https://img.example.test');
	assert.equal(config?.endpoint, 'https://acct.r2.cloudflarestorage.com');
	assert.equal(config?.mastersEndpoint, config?.endpoint);
	assert.equal(loadObjectStoreConfig({}), null);
	assert.equal(loadObjectStoreConfig({ ...full, R2_SECRET_ACCESS_KEY: '  ' }), null);
	assert.equal(loadObjectStoreConfig({ ...full, BLOG_IMAGE_BASE_URL: undefined }), null);
});

test('masters jurisdiction selects the masters endpoint and rejects unknown values', () => {
	const full = {
		R2_ACCOUNT_ID: 'acct',
		R2_ACCESS_KEY_ID: 'id',
		R2_SECRET_ACCESS_KEY: 'secret',
		R2_IMAGE_BUCKET: 'images',
		R2_MASTERS_BUCKET: 'masters',
		BLOG_IMAGE_BASE_URL: 'https://img.example.test'
	};
	const eu = loadObjectStoreConfig({ ...full, R2_MASTERS_JURISDICTION: 'eu' });
	assert.equal(eu?.mastersEndpoint, 'https://acct.eu.r2.cloudflarestorage.com');
	assert.equal(eu?.endpoint, 'https://acct.r2.cloudflarestorage.com');
	assert.equal(
		loadObjectStoreConfig({ ...full, R2_MASTERS_JURISDICTION: ' fedramp ' })?.mastersEndpoint,
		'https://acct.fedramp.r2.cloudflarestorage.com'
	);
	for (const blank of [undefined, '', '  ']) {
		const config = loadObjectStoreConfig({ ...full, R2_MASTERS_JURISDICTION: blank });
		assert.equal(config?.mastersEndpoint, config?.endpoint);
	}
	assert.equal(loadObjectStoreConfig({ ...full, R2_MASTERS_JURISDICTION: 'us' }), null);
	assert.equal(loadObjectStoreConfig({ ...full, R2_MASTERS_JURISDICTION: 'eu.evil.test/' }), null);
});

test('R2 store sends masters bucket requests to the masters endpoint and image bucket requests to the default endpoint', async () => {
	await withFakeS3(
		(_request, response) => response.end(listingXml(['r1/a/560.avif'], null)),
		async (defaultConfig, defaultRequests) => {
			await withFakeS3(
				(_request, response) => response.end(listingXml(['r1/m/orig.png'], null)),
				async (mastersConfig, mastersRequests) => {
					const config: ObjectStoreConfig = { ...defaultConfig, mastersEndpoint: mastersConfig.endpoint };
					const images = await createR2ObjectStore(config, config.imageBucket, FAST).list('r1/');
					const masters = await createR2ObjectStore(config, config.mastersBucket, FAST).list('r1/');
					assert.deepEqual(images, new Set(['r1/a/560.avif']));
					assert.deepEqual(masters, new Set(['r1/m/orig.png']));
					assert.deepEqual(defaultRequests.map((request) => new URL(request.url!, 'http://fake').pathname), ['/images']);
					assert.deepEqual(mastersRequests.map((request) => new URL(request.url!, 'http://fake').pathname), ['/masters']);
				}
			);
		}
	);
});

test('R2 list follows continuation tokens and decodes keys', async () => {
	const pages: Record<string, string> = {
		'': listingXml(['r1/a/560.avif', 'r1/a&amp;b/560.avif', 'r1/&#65;&#x42;'], 'tok one'),
		'tok one': listingXml(['r1/b/560.avif'], null)
	};
	await withFakeS3(
		(request, response) => {
			const url = new URL(request.url!, 'http://fake');
			assert.equal(url.pathname, '/images');
			assert.equal(url.searchParams.get('list-type'), '2');
			assert.equal(url.searchParams.get('prefix'), 'r1/');
			assert.match(request.headers.authorization ?? '', /^AWS4-HMAC-SHA256 /);
			response.end(pages[url.searchParams.get('continuation-token') ?? '']);
		},
		async (config, requests) => {
			const keys = await createR2ObjectStore(config, config.imageBucket, FAST).list('r1/');
			assert.deepEqual(keys, new Set(['r1/a/560.avif', 'r1/a&b/560.avif', 'r1/AB', 'r1/b/560.avif']));
			assert.equal(requests.length, 2);
		}
	);
});

test('R2 list fails with a reason beyond 20 pages', async () => {
	await withFakeS3(
		(_request, response) => response.end(listingXml(['r1/a/560.avif'], 'more')),
		async (config, requests) => {
			await assert.rejects(
				createR2ObjectStore(config, config.imageBucket, FAST).list('r1/'),
				(error: Error) => error instanceof ObjectStoreError && /exceeds 20 pages \(20000 objects\)/.test(error.message)
			);
			assert.equal(requests.length, 20);
		}
	);
});

test('R2 list accepts exactly 20 pages', async () => {
	let served = 0;
	await withFakeS3(
		(_request, response) => response.end(listingXml([`r1/${served}/560.avif`], ++served < 20 ? 'more' : null)),
		async (config) => {
			const keys = await createR2ObjectStore(config, config.imageBucket, FAST).list('r1/');
			assert.equal(keys.size, 20);
		}
	);
});

test('R2 putIfAbsent sends the immutable headers and maps 200 to created, 412 to exists', async () => {
	let status = 200;
	await withFakeS3(
		(request, response, body) => {
			assert.equal(request.method, 'PUT');
			assert.equal(request.url, '/images/r1/0123456789abcdef/560.avif');
			assert.equal(request.headers['if-none-match'], '*');
			assert.equal(request.headers['content-type'], 'image/avif');
			assert.equal(request.headers['cache-control'], IMMUTABLE_CACHE_CONTROL);
			assert.deepEqual([...body], [1, 2, 3]);
			response.statusCode = status;
			response.end(status === 412 ? errorXml('PreconditionFailed') : '');
		},
		async (config, requests) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			const put = () => store.putIfAbsent('r1/0123456789abcdef/560.avif', new Uint8Array([1, 2, 3]), 'image/avif');
			assert.equal(await put(), 'created');
			status = 412;
			assert.equal(await put(), 'exists');
			assert.equal(requests.length, 2);
		}
	);
});

test('R2 get returns the bytes, null on 404, and throws on 403', async () => {
	await withFakeS3(
		(request, response) => {
			assert.equal(request.method, 'GET');
			if (request.url === '/masters/masters/a.png') response.end(Buffer.from([4, 5, 6]));
			else {
				response.statusCode = request.url === '/masters/masters/gone.png' ? 404 : 403;
				response.end(errorXml('Nope'));
			}
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.mastersBucket, FAST);
			assert.deepEqual([...(await store.get('masters/a.png'))!], [4, 5, 6]);
			assert.equal(await store.get('masters/gone.png'), null);
			await assert.rejects(store.get('masters/denied.png'), /HTTP 403/);
		}
	);
});

test('R2 retries 503 then succeeds', async () => {
	let calls = 0;
	await withFakeS3(
		(_request, response) => {
			response.statusCode = ++calls < 3 ? 503 : 200;
			response.end(calls < 3 ? errorXml('ServiceUnavailable') : '');
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			assert.equal(await store.putIfAbsent('r1/a/560.avif', new Uint8Array([1]), 'image/avif'), 'created');
			assert.equal(calls, 3);
		}
	);
});

test('R2 gives up after 3 attempts on persistent 5xx', async () => {
	let calls = 0;
	await withFakeS3(
		(_request, response) => {
			calls++;
			response.statusCode = 500;
			response.end(errorXml('InternalError'));
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			await assert.rejects(
				store.putIfAbsent('r1/a/560.avif', new Uint8Array([1]), 'image/avif'),
				/HTTP 500 InternalError after 3 attempts/
			);
			assert.equal(calls, 3);
		}
	);
});

test('R2 does not retry a 403 and the error carries no credentials', async () => {
	let calls = 0;
	await withFakeS3(
		(_request, response) => {
			calls++;
			response.statusCode = 403;
			response.end(errorXml('AccessDenied'));
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			for (const operation of [
				() => store.putIfAbsent('r1/a/560.avif', new Uint8Array([1]), 'image/avif'),
				() => store.list('r1/')
			]) {
				await assert.rejects(operation(), (error: Error) => {
					assert.match(error.message, /HTTP 403 AccessDenied/);
					for (const secret of [SECRET, config.accessKeyId, 'AWS4-HMAC-SHA256', 'Signature']) {
						assert.ok(!error.message.includes(secret), `message leaks ${secret}`);
					}
					assert.ok(!error.message.includes('127.0.0.1'), 'message leaks the endpoint');
					return true;
				});
			}
			assert.equal(calls, 2);
		}
	);
});

test('R2 times out a stalled request and retries it', async () => {
	const timers: AbortController[] = [];
	const timeoutSignal = () => {
		const timer = new AbortController();
		timers.push(timer);
		return timer.signal;
	};
	let calls = 0;
	await withFakeS3(
		(_request, response) => {
			if (++calls < 3) return timers[calls - 1].abort();
			response.end('');
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, { ...FAST, timeoutSignal });
			assert.equal(await store.putIfAbsent('r1/a/560.avif', new Uint8Array([1]), 'image/avif'), 'created');
			assert.equal(calls, 3);
		}
	);
});

test('R2 timeout failure after all attempts names the timeout and leaks nothing', async () => {
	await withFakeS3(
		() => {},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, { ...FAST, requestTimeoutMs: 30 });
			await assert.rejects(store.list('r1/'), (error: Error) => {
				assert.match(error.message, /timed out after 30 ms after 3 attempts/);
				assert.ok(!error.message.includes(SECRET));
				return true;
			});
		}
	);
});

test('R2 retries a dropped connection', async () => {
	let calls = 0;
	await withFakeS3(
		(request, response) => {
			if (++calls < 2) return request.socket.destroy();
			response.end(listingXml(['r1/a/560.avif'], null));
		},
		async (config) => {
			const keys = await createR2ObjectStore(config, config.imageBucket, FAST).list('r1/');
			assert.deepEqual(keys, new Set(['r1/a/560.avif']));
			assert.equal(calls, 2);
		}
	);
});

function dropMidBody(request: IncomingMessage, response: ServerResponse, status: number): void {
	response.writeHead(status, { 'content-length': 10_000 });
	response.write('<?xml version="1.0"?>', () => request.socket.destroy());
}

test('R2 retries a connection dropped while reading a list body', async () => {
	let calls = 0;
	await withFakeS3(
		(request, response) => {
			if (++calls < 3) return dropMidBody(request, response, 200);
			response.end(listingXml(['r1/a/560.avif'], null));
		},
		async (config) => {
			const keys = await createR2ObjectStore(config, config.imageBucket, FAST).list('r1/');
			assert.deepEqual(keys, new Set(['r1/a/560.avif']));
			assert.equal(calls, 3);
		}
	);
});

test('R2 gives up after 3 attempts when every list body drops', async () => {
	let calls = 0;
	await withFakeS3(
		(request, response) => {
			calls++;
			dropMidBody(request, response, 200);
		},
		async (config) => {
			await assert.rejects(
				createR2ObjectStore(config, config.imageBucket, FAST).list('r1/'),
				(error: Error) => /network error UND_ERR_SOCKET after 3 attempts/.test(error.message) && !error.message.includes(SECRET)
			);
			assert.equal(calls, 3);
		}
	);
});

test('R2 does not retry a 403 whose body drops', async () => {
	let calls = 0;
	await withFakeS3(
		(request, response) => {
			calls++;
			dropMidBody(request, response, 403);
		},
		async (config) => {
			await assert.rejects(createR2ObjectStore(config, config.imageBucket, FAST).list('r1/'), /list images\/r1\/ failed: HTTP 403$/);
			assert.equal(calls, 1);
		}
	);
});

test('R2 retries a get whose body drops, and a 503 whose body drops', async () => {
	let calls = 0;
	await withFakeS3(
		(request, response) => {
			if (++calls === 1) return dropMidBody(request, response, 200);
			if (calls === 2) return dropMidBody(request, response, 503);
			response.end(Buffer.from([9]));
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.mastersBucket, FAST);
			assert.deepEqual([...(await store.get('masters/a.png'))!], [9]);
			assert.equal(calls, 3);
		}
	);
});

test('R2 sends one request at a time', async () => {
	let active = 0;
	let peak = 0;
	await withFakeS3(
		(_request, response) => {
			peak = Math.max(peak, ++active);
			setTimeout(() => {
				active--;
				response.end('');
			}, 20);
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			await Promise.all(
				['a', 'b', 'c'].map((name) => store.putIfAbsent(`r1/${name}/560.avif`, new Uint8Array([1]), 'image/avif'))
			);
			assert.equal(peak, 1);
		}
	);
});

test('memory store deletes one key and tolerates a missing one', async () => {
	const store = createMemoryObjectStore();
	await store.putIfAbsent('r1/aa/560.avif', new Uint8Array([1]), 'image/avif');
	await store.putIfAbsent('r1/aa/1120.avif', new Uint8Array([2]), 'image/avif');
	await store.delete('r1/aa/560.avif');
	await store.delete('r1/aa/560.avif');
	assert.deepEqual(await store.list('r1/'), new Set(['r1/aa/1120.avif']));
});

test('R2 delete sends DELETE for the encoded key and treats 204 and 404 as done', async () => {
	let status = 204;
	await withFakeS3(
		(request, response) => {
			assert.equal(request.method, 'DELETE');
			assert.equal(request.url, '/images/r1/0123456789abcdef/560.avif');
			response.statusCode = status;
			response.end(status === 404 ? errorXml('NoSuchKey') : '');
		},
		async (config, requests) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			await store.delete('r1/0123456789abcdef/560.avif');
			status = 404;
			await store.delete('r1/0123456789abcdef/560.avif');
			assert.equal(requests.length, 2);
		}
	);
});

test('R2 delete retries 503, fails on 403 without leaking credentials', async () => {
	let calls = 0;
	await withFakeS3(
		(_request, response) => {
			calls++;
			response.statusCode = calls < 3 ? 503 : 403;
			response.end(errorXml(calls < 3 ? 'ServiceUnavailable' : 'AccessDenied'));
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			await assert.rejects(store.delete('r1/a/560.avif'), (error: Error) => {
				assert.match(error.message, /delete images\/r1\/a\/560\.avif failed: HTTP 403 AccessDenied/);
				for (const secret of [SECRET, config.accessKeyId, 'AWS4-HMAC-SHA256', 'Signature']) {
					assert.ok(!error.message.includes(secret), `message leaks ${secret}`);
				}
				return true;
			});
			assert.equal(calls, 3);
		}
	);
});

test('R2 delete gives up after 3 attempts on persistent 5xx', async () => {
	let calls = 0;
	await withFakeS3(
		(_request, response) => {
			calls++;
			response.statusCode = 500;
			response.end(errorXml('InternalError'));
		},
		async (config) => {
			const store = createR2ObjectStore(config, config.imageBucket, FAST);
			await assert.rejects(store.delete('r1/a/560.avif'), /HTTP 500 InternalError after 3 attempts/);
			assert.equal(calls, 3);
		}
	);
});
