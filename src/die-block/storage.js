/**
 * Where the portal's files are kept: the shared R2 bucket under "die-block/",
 * or a local folder when R2_BUCKET is not set (a laptop, the tests).
 * Files are always served through the API, never by a public link.
 */

import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, dirname, extname, sep } from 'node:path';
import { r2, localFilesDir } from './config.js';

const PREFIX = 'die-block';

export function newKey(kind, filename) {
	const ext = extname(String(filename || '')).toLowerCase().slice(0, 10).replace(/[^.a-z0-9]/g, '');
	return `${PREFIX}/${kind}/${randomUUID().replace(/-/g, '')}${ext}`;
}

export class LocalStorage {
	constructor(root) {
		this.root = resolve(root);
	}

	path(key) {
		const p = resolve(this.root, key);
		if (!p.startsWith(this.root + sep)) throw new Error('bad storage key');
		return p;
	}

	async put(key, data) {
		const p = this.path(key);
		await mkdir(dirname(p), { recursive: true });
		await writeFile(p, data);
	}

	async get(key) {
		return readFile(this.path(key));
	}

	async delete(key) {
		await rm(this.path(key), { force: true });
	}
}

export class R2Storage {
	constructor({ bucket, endpoint, accessKeyId, secretAccessKey }) {
		this.bucket = bucket;
		this.client = new S3Client({
			region: 'auto',
			endpoint,
			credentials: { accessKeyId, secretAccessKey },
			requestChecksumCalculation: 'WHEN_REQUIRED',
		});
	}

	async put(key, data, contentType) {
		await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: contentType }));
	}

	async get(key) {
		const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
		return Buffer.from(await out.Body.transformToByteArray());
	}

	async delete(key) {
		await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
	}
}

let storage = null;

export function getStorage() {
	if (!storage) {
		const c = r2();
		storage = c.bucket ? new R2Storage(c) : new LocalStorage(localFilesDir());
	}
	return storage;
}

/** For tests. */
export function setStorage(s) {
	storage = s;
}
