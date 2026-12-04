/**
 * PDF work runs in a worker thread: MuPDF works synchronously, and a large
 * keyline or bill scan can take a second or more. On the shared backend that
 * would hold up every other tool's requests; in a worker it does not.
 *
 *   measureInWorker(toolType, pdf)  -> { measurement, png }
 *   pagesInWorker(pdf, dpi, max)    -> [png, ...]   (one picture per page)
 */

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const TIMEOUT_MS = 60_000;

if (!isMainThread && workerData?.dieBlockJob) {
	try {
		const data = Buffer.from(workerData.data);
		if (workerData.dieBlockJob === 'measure') {
			const { measurePdfBytes } = await import('./index.js');
			const { measurement, png } = measurePdfBytes(workerData.toolType, data);
			parentPort.postMessage({ ok: true, result: { measurement, png } });
		} else if (workerData.dieBlockJob === 'pages') {
			const mupdf = await import('mupdf');
			const doc = mupdf.Document.openDocument(data, 'application/pdf');
			const pages = [];
			const zoom = workerData.dpi / 72;
			for (let i = 0; i < Math.min(doc.countPages(), workerData.max); i++) {
				const pix = doc.loadPage(i).toPixmap(mupdf.Matrix.scale(zoom, zoom), mupdf.ColorSpace.DeviceRGB, false, true);
				pages.push(pix.asPNG());
			}
			parentPort.postMessage({ ok: true, result: pages });
		}
	} catch (e) {
		parentPort.postMessage({ ok: false, error: e?.message || String(e) });
	}
}

function run(job, extra, data) {
	return new Promise((resolve, reject) => {
		const bytes = new Uint8Array(data); // a copy, handed over to the worker
		const worker = new Worker(new URL(import.meta.url), {
			workerData: { dieBlockJob: job, ...extra, data: bytes },
			transferList: [bytes.buffer],
		});
		const timer = setTimeout(() => {
			worker.terminate();
			reject(new Error('the PDF took longer than a minute'));
		}, TIMEOUT_MS);
		worker.once('message', (m) => {
			clearTimeout(timer);
			worker.terminate();
			if (m.ok) resolve(m.result);
			else reject(new Error(m.error));
		});
		worker.once('error', (e) => {
			clearTimeout(timer);
			reject(e);
		});
	});
}

/** -> { measurement, png }; rejects with the reason when the PDF cannot be read. */
export async function measureInWorker(toolType, data) {
	const r = await run('measure', { toolType }, data);
	return { measurement: r.measurement, png: Buffer.from(r.png) };
}

/** Pictures of a PDF's first pages. */
export async function pagesInWorker(data, dpi = 110, max = 6) {
	const pages = await run('pages', { dpi, max }, data);
	return pages.map((p) => Buffer.from(p));
}
