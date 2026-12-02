const assets = new URL('./vendor/tesseract/', import.meta.url);
const side = 24;
let engine;

function loadEngine() {
    if (!engine) {
        engine = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = new URL('tesseract.min.js', assets).href;
            script.onload = () => resolve(globalThis.Tesseract);
            script.onerror = () => { script.remove(); reject(new Error('Moteur OCR indisponible')); };
            document.head.append(script);
        }).catch(error => {
            engine = undefined;
            throw error;
        });
    }
    return engine;
}

export async function readCoverText(image, signal) {
    const tesseract = await loadEngine();
    signal.throwIfAborted();
    const startup = tesseract.createWorker(['eng', 'fra'], 1, {
        workerPath: new URL('worker.min.js', assets).href,
        corePath: new URL('tesseract-core-lstm.wasm.js', assets).href,
        langPath: assets.href.replace(/\/$/, ''),
        workerBlobURL: false,
        cachePath: 'dashboard-cover-tessdata-best-v1',
    });
    let worker;
    let abort;
    let timer;
    const cancelled = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => reject(new Error('Délai de lecture dépassé')), 30000);
    });
    try {
        worker = await Promise.race([startup, cancelled]);
        const recognition = (async () => {
            await worker.setParameters({ tessedit_pageseg_mode: tesseract.PSM.SPARSE_TEXT });
            return worker.recognize(await prepareImage(image));
        })();
        const { data } = await Promise.race([recognition, cancelled]);
        return data.text || '';
    } finally {
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        if (worker) void worker.terminate().catch(() => {});
        else void startup.then(result => result.terminate()).catch(() => {});
    }
}

async function prepareImage(image) {
    const bitmap = await createImageBitmap(image);
    try {
        const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
        if (scale === 1) return image;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        return new Promise((resolve, reject) => canvas.toBlob(blob => {
            if (blob) resolve(blob);
            else reject(new Error('Image non lisible'));
        }));
    } finally {
        bitmap.close();
    }
}

const textKey = value => String(value || '').normalize('NFD').replace(/\p{Mark}/gu, '')
    .toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, ' ').trim();

export function coverQueries(text, knownArtist) {
    const lines = [...new Set(text.split(/\r?\n/).map(line => line.trim().replace(/\s+/g, ' '))
        .filter(line => line.length <= 95 && !/https?:|www\.|©|℗/i.test(line) &&
            (line.match(/\p{Letter}/gu) || []).length >= 2))].slice(0, 5);
    const artistKey = textKey(knownArtist);
    const candidates = [];
    if (artistKey) {
        for (const line of lines) {
            const key = textKey(line);
            if (key === artistKey) continue;
            const title = key.startsWith(`${artistKey} `) ? key.slice(artistKey.length + 1) : line;
            candidates.push({ title, artist: knownArtist });
        }
        if (candidates.length) return [...candidates.slice(0, 2), { ...candidates[0], artist: '' }];
        return [];
    }
    if (lines.length > 1) {
        candidates.push({ title: lines[1], artist: lines[0] }, { title: lines[0], artist: lines[1] });
    }
    if (lines.length) candidates.push({ title: lines[lines.length > 1 ? 1 : 0], artist: '' });
    return candidates;
}

export async function coverFingerprint(image) {
    const bitmap = await createImageBitmap(image);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = side;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        const size = Math.min(bitmap.width, bitmap.height);
        if (!size || !context) throw new Error('Image non lisible');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, side, side);
        context.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, side, side);
        return context.getImageData(0, 0, side, side).data;
    } finally {
        bitmap.close();
    }
}

export function coverSimilarity(first, second) {
    let colors = 0;
    let gradients = 0;
    let edges = 0;
    const gray = (pixels, index) => (pixels[index] * 3 + pixels[index + 1] * 6 + pixels[index + 2]) / 10;
    for (let index = 0; index < first.length; index += 4) {
        for (let channel = 0; channel < 3; channel += 1) {
            colors += Math.abs(first[index + channel] - second[index + channel]);
        }
        if ((index / 4) % side === side - 1) continue;
        const a = gray(first, index) - gray(first, index + 4);
        const b = gray(second, index) - gray(second, index + 4);
        if (Math.max(Math.abs(a), Math.abs(b)) < 14) continue;
        edges += 1;
        gradients += Math.min(1, Math.abs(a - b) / 95);
    }
    const colorDistance = colors / (first.length / 4 * 3 * 255);
    return 1 - (colorDistance * 0.65 + (edges ? gradients / edges : 0) * 0.35);
}
