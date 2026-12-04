(() => {
    'use strict';

    const audioExtensions = /\.(mp[123a]|mpga|m4[abrp]|mp4|aac|adts|wav|wave|flac|ogg|opus|og[ax]|spx|aif|aiff|aifc|wma|asf|web[am]|mka|amr|awb|ape|wv|alac|caf|ac3|eac3|a52|3ga|mpc|mp\+|mpp|dsf|dff|tta|tak)$/i;
    const audioMime = /^(?:audio\/|application\/(?:ogg|x-ogg|x-flac)(?:;|$))/i;
    const genericMime = /^(?:application\/(?:octet-stream|x-unknown))?$/i;
    const acceptsAudio = file => audioMime.test(file.type) || audioExtensions.test(file.name);
    const trackId = (file, sourceKey) => JSON.stringify(sourceKey
        ? [file.name, file.size, file.lastModified, sourceKey] : [file.name, file.size, file.lastModified]);
    const discNumber = name => Number(/^(?:cd|disc|disk|disque)[\s_.-]*0*([1-9]\d{0,2})$/i.exec(name || '')?.[1]) || 0;
    function folderMetadata(path) {
        const folders = path.map(name => name.trim()).filter(Boolean);
        const disc = discNumber(folders[folders.length - 1]);
        if (disc) folders.pop();
        const [artist, album] = folders.slice(-2);
        if (!album || /^(?:music|musique|audio|albums?|downloads?|téléchargements?)$/i.test(artist)) return null;
        return { artist, album, ...(disc && { disc }) };
    }
    const timeLabel = seconds => Number.isFinite(seconds)
        ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
        : '—';
    const byMostPlayed = (left, right) => right.plays - left.plays || right.lastPlayed - left.lastPlayed;

    function formatReleaseDate(value) {
        const parts = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value || '');
        if (!parts) return '';
        const [, year, month, day] = parts;
        if (!month) return year;
        const iso = `${year}-${month}-${day || '01'}`;
        const date = new Date(`${iso}T00:00:00Z`);
        if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(iso)) return '';
        return new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', year: 'numeric', month: 'long', ...(day && { day: 'numeric' }) }).format(date);
    }

    function sourceAlbum(folders, folderKey) {
        const parts = folders.map(part => part.trim()).filter(Boolean);
        const disc = parts.length > 1 ? discNumber(parts[parts.length - 1]) : 0;
        if (disc) {
            parts.pop();
            const separator = folderKey?.lastIndexOf('/') ?? -1;
            if (separator >= 0 && discNumber(folderKey.slice(separator + 1)) === disc) {
                folderKey = folderKey.slice(0, separator);
            } else if (folderKey) {
                const provider = folderKey.split(':', 1)[0];
                folderKey = `${provider}:/${parts.join('/')}`;
            }
        }
        const title = parts[parts.length - 1];
        if (!title) return null;
        const parent = parts[parts.length - 2];
        const artist = folderMetadata(parts)?.artist || (parent && !/^(?:music|musique|audio|albums?|downloads?)$/i.test(parent) ? parent : '');
        return { key: JSON.stringify(['folder', folderKey || parts.join('/')]), title, artist, ...(disc && { disc }) };
    }

    function albumOf(track) {
        if (track.sourceAlbum && (track.sourceAlbum.disc || !discNumber(track.sourceAlbum.title))) return track.sourceAlbum;
        const path = track.sourceKey;
        if (path?.includes('/') && (!path.includes(':') || path.startsWith('com.android.externalstorage.documents:'))) {
            const parent = path.slice(0, path.lastIndexOf('/'));
            const folders = parent.replace(/^com\.android\.externalstorage\.documents:[^:]+:/, '').split('/');
            return sourceAlbum(folders, parent) || { key: JSON.stringify(['folder', parent]), title: 'Musique', artist: '' };
        }
        if (track.folder?.album) {
            const { album, artist, disc } = track.folder;
            return { key: JSON.stringify(['ancien dossier', artist, album, 0]), title: album, artist, ...(disc && { disc }) };
        }
        if (track.sourceAlbum) return track.sourceAlbum;
        const title = track.album?.trim() || '';
        const artist = title ? track.artist?.trim() || '' : '';
        const normalize = value => value.normalize('NFC').replace(/\s+/g, ' ').toLocaleLowerCase('fr');
        return { key: JSON.stringify(title ? [normalize(title), normalize(artist)] : []), title, artist };
    }

    function groupAlbums(tracks, editions = new Map()) {
        const albums = new Map();
        for (const track of tracks) {
            const { key, title, artist, disc } = albumOf(track);
            const edition = editions.get(key);
            if (!albums.has(key)) albums.set(key, { key, folderTitle: title, title: edition?.title || title || 'Sans album',
                artist: edition?.artist || artist || track.artist || '', year: Infinity, tracks: [], discs: new Set(), coverTrack: track, edition });
            const album = albums.get(key);
            album.tracks.push(track);
            if (disc) album.discs.add(disc);
            const year = /^(\d{4})(?:-|$)/.exec(edition?.date || track.releaseDate)?.[1] || /^(\d{4})$/.exec(track.year)?.[1];
            if (Number(year)) album.year = Math.min(album.year, Number(year));
            if (!album.coverTrack.cover && track.cover) album.coverTrack = track;
        }
        for (const album of albums.values()) {
            if (!album.discs.size) continue;
            album.tracks.sort((a, b) => (albumOf(a).disc || 0) - (albumOf(b).disc || 0)
                || (a.file?.name || '').localeCompare(b.file?.name || '', 'fr', { numeric: true })
                || a.order - b.order);
        }
        return [...albums.values()].sort((left, right) => {
            if (left.key === '[]' || right.key === '[]') return Number(left.key === '[]') - Number(right.key === '[]');
            return Number(!left.artist) - Number(!right.artist)
                || left.artist.localeCompare(right.artist, 'fr', { sensitivity: 'base' })
                || left.year - right.year
                || left.title.localeCompare(right.title, 'fr');
        });
    }

    function syncSafe(bytes) {
        return bytes.reduce((value, byte) => value * 128 + (byte & 127), 0);
    }

    function textFrame(bytes) {
        const encoding = ['windows-1252', 'utf-16', 'utf-16be', 'utf-8'][bytes[0]];
        if (!encoding) return '';
        const utf16BigEndian = bytes[0] === 1 && bytes[1] === 0xfe && bytes[2] === 0xff;
        return new TextDecoder(utf16BigEndian ? 'utf-16be' : encoding).decode(bytes.subarray(1)).split('\0')[0].trim();
    }

    function pictureFrame(bytes) {
        const mimeEnd = bytes.indexOf(0, 1);
        if (mimeEnd < 0 || mimeEnd + 2 >= bytes.length) return null;
        const mime = new TextDecoder().decode(bytes.subarray(1, mimeEnd)).toLowerCase();
        if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime)) return null;
        const width = bytes[0] === 1 || bytes[0] === 2 ? 2 : 1;
        let offset = mimeEnd + 2;
        while (offset + width <= bytes.length) {
            const terminator = bytes[offset] === 0 && (width === 1 || bytes[offset + 1] === 0);
            offset += width;
            if (terminator && offset < bytes.length) {
                return { front: bytes[mimeEnd + 1] === 3, blob: new Blob([bytes.subarray(offset)], { type: mime }) };
            }
        }
        return null;
    }

    const tagsVersion = 1;
    const defaultTrackInfo = file => ({ title: file.name.replace(/\.[^.]+$/, '') || file.name, artist: '', album: '', cover: null });
    const referencedFileUrl = file => new URL(`./__audio_file/${encodeURIComponent(file.nativeToken)}`, location.href).href;
    const trackFileUrl = file => file.nativeToken ? referencedFileUrl(file) : URL.createObjectURL(file);
    const releaseFileUrl = url => { if (url?.startsWith('blob:')) URL.revokeObjectURL(url); };

    function referencedFileReader(file) {
        let cachedStart = 0;
        let cached = new Uint8Array();
        let downloaded = 0;
        return {
            ...file,
            slice(start = 0, end = file.size) {
                return { async arrayBuffer() {
                    if (end < 0) end = Math.max(0, file.size + end);
                    if (start < 0) start = Math.max(0, file.size + start);
                    end = Math.min(file.size, end);
                    if (end <= start) return new ArrayBuffer(0);
                    if (start < cachedStart || end > cachedStart + cached.length) {
                        const rangeEnd = Math.min(file.size, Math.max(end, start + 128 * 1024));
                        const length = rangeEnd - start;
                        if (length > 16 * 1024 * 1024 || downloaded + length > 24 * 1024 * 1024) {
                            throw new Error('Lecture des tags trop volumineuse');
                        }
                        const response = await fetch(referencedFileUrl(file), {
                            cache: 'no-store', headers: { Range: `bytes=${start}-${rangeEnd - 1}` },
                        });
                        if (response.status !== 206) {
                            void response.body?.cancel().catch(() => {});
                            throw new Error('Fichier original inaccessible');
                        }
                        const contents = new Uint8Array(await response.arrayBuffer());
                        if (contents.length !== length) throw new Error('Lecture incomplète du fichier original');
                        cached = contents;
                        cachedStart = start;
                        downloaded += length;
                    }
                    return cached.slice(start - cachedStart, end - cachedStart).buffer;
                } };
            },
        };
    }
    const tagsUrl = typeof document === 'undefined' || !document.currentScript?.src
        ? './vendor/music-metadata.js' : new URL('vendor/music-metadata.js?v=13.0.3', document.currentScript.src).href;
    const coverSearchUrl = typeof document === 'undefined' || !document.currentScript?.src
        ? './local-audio-cover-search.js' : new URL('local-audio-cover-search.js?v=1', document.currentScript.src).href;
    let tagReader;
    async function readLegacyTags(file) {
        const info = {};
        const header = new Uint8Array(await file.slice(0, 10).arrayBuffer());
        const version = header[3];
        if (header.length < 10 || String.fromCharCode(...header.subarray(0, 3)) !== 'ID3' || ![3, 4].includes(version)) return info;
        const length = syncSafe(header.subarray(6, 10));
        if (length > 16 * 1024 * 1024 || length > file.size - 10 || (header[5] & 128)) return info;
        const bytes = new Uint8Array(await file.slice(10, 10 + length).arrayBuffer());
        const sizes = new DataView(bytes.buffer);
        if ((header[5] & 64) && bytes.length < 4) return info;
        let offset = !(header[5] & 64) ? 0 : version === 4 ? syncSafe(bytes.subarray(0, 4)) : 4 + sizes.getUint32(0);
        let frontCover = false;
        while (offset + 10 <= bytes.length) {
            const frame = String.fromCharCode(...bytes.subarray(offset, offset + 4));
            const size = version === 4 ? syncSafe(bytes.subarray(offset + 4, offset + 8)) : sizes.getUint32(offset + 4);
            const flags = bytes[offset + 9];
            offset += 10;
            if (!size || offset + size > bytes.length) break;
            const data = bytes.subarray(offset, offset + size);
            offset += size;
            if (flags || !/^[A-Z0-9]{4}$/.test(frame)) continue;
            if (frame === 'TIT2') info.title = textFrame(data);
            if (frame === 'TPE1') info.artist = textFrame(data);
            if (frame === 'TALB') info.album = textFrame(data);
            if (frame === 'TDRL') {
                const date = textFrame(data).slice(0, 10);
                if (formatReleaseDate(date)) info.releaseDate = date;
            }
            if (frame === 'APIC' && !frontCover) {
                const picture = pictureFrame(data);
                if (picture && (picture.front || !info.cover)) {
                    info.cover = picture.blob;
                    frontCover = picture.front;
                }
            }
        }
        return info;
    }

    async function readTrackInfo(file) {
        const base = defaultTrackInfo(file);
        let reader;
        try {
            reader = await (tagReader ||= import(tagsUrl));
        } catch {
            tagReader = null;
        }
        let tags;
        let duration;
        let hasAudio = false;
        try {
            const { common, format } = await reader.parseBlob(file);
            const releaseDate = [common.releasedate, common.date, common.originaldate]
                .map(date => typeof date === 'string' ? date.trim().slice(0, 10) : '').find(formatReleaseDate);
            const year = releaseDate?.slice(0, 4) || String(common.year || common.originalyear || '');
            const picture = reader.selectCover(common.picture);
            tags = {
                title: common.title?.trim(), artist: common.artist?.trim() || common.albumartist?.trim(),
                album: common.album?.trim(), releaseDate, year: /^\d{4}$/.test(year) ? year : '',
                cover: /^image\/(?:jpeg|jpg|png|webp|gif|avif|bmp)$/i.test(picture?.format || '') && picture.data?.byteLength
                    ? new Blob([picture.data], { type: picture.format }) : null,
            };
            duration = Number.isFinite(format.duration) && format.duration > 0 ? format.duration : undefined;
            hasAudio = Boolean(format.numberOfChannels || format.sampleRate
                || format.trackInfo?.some(track => track.type === 2 || track.audio));
        } catch {
            tags = await readLegacyTags(file).catch(() => ({}));
        }
        const fields = Object.keys(tags).filter(key => tags[key]);
        return {
            ...base, ...Object.fromEntries(fields.map(key => [key, tags[key]])), duration, hasAudio,
            embeddedFields: fields, embeddedTagsVersion: reader ? tagsVersion : undefined,
        };
    }

    if (typeof document === 'undefined') {
        if (typeof module !== 'undefined') module.exports = { acceptsAudio, trackId, folderMetadata, sourceAlbum,
            timeLabel, byMostPlayed, readTrackInfo, referencedFileReader, groupAlbums, formatReleaseDate };
        return;
    }

    const get = id => document.getElementById(`local-audio-${id}`);
    const dialog = get('dialog');
    if (!dialog) return;
    const widget = document.getElementById('widget-local-audio');
    const media = get('media');
    const seek = get('seek');
    const widgetProgress = get('widget-progress');
    const volume = get('volume');
    const coverWaveToggle = get('settings-cover-wave');
    const albumLayoutSelect = get('settings-album-layout');
    const albumGrid = get('albums');
    const volumeToggle = get('volume-toggle');
    const panel = get('volume-panel');
    const current = dialog.querySelector('.la-current');
    const layout = dialog.querySelector('.la-layout');
    const leftPanel = dialog.querySelector('.la-left');
    const library = new Map();
    const albumEditions = new Map();
    const editionCoverUrls = new Map();
    const coverUrls = new Map();
    const coverTones = new WeakMap();
    const shelfSlides = new Map();
    const pendingReleaseDates = new Map();
    const removals = new Set();
    const identification = globalThis.LocalAudioIdentification;
    const recognition = identification?.createService();
    const views = { home: 'Accueil', library: 'Pistes', albums: 'Albums', favorites: 'Favoris', settings: 'Paramètres' };
    const homeViews = ['library', 'albums', 'favorites'];
    const fallbackArt = ['sky', 'rose', 'gold', 'night'];
    const fallbackTones = { sky: '#497d9b', rose: '#a95882', gold: '#a47a46', night: '#57508a' };
    const formatIcons = {
        wave: '<path d="M3 9v6m4-9v12m5-15v18m5-15v12m4-9v6"/>',
        arrow: '<path d="M9 6l6 6-6 6"/>',
        back: '<path d="m15 6-6 6 6 6"/>',
        close: '<path d="m6 6 12 12M18 6 6 18"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6m-3-3h6"/>',
        identify: '<path d="M4 9V5a1 1 0 0 1 1-1h4m6 0h4a1 1 0 0 1 1 1v4m0 6v4a1 1 0 0 1-1 1h-4m-6 0H5a1 1 0 0 1-1-1v-4M8 11v2m4-5v8m4-5v2"/>',
        pencil: '<path d="m13.5 6.5 4 4M4 20l4.8-1 11-11a1.4 1.4 0 0 0 0-2l-1.8-1.8a1.4 1.4 0 0 0-2 0L5 15.2 4 20Z"/>',
        settings: '<path d="M10 3h4l.6 2.4 1.7 1 2.4-.7 2 3.5-1.8 1.7v2.1l1.8 1.7-2 3.5-2.4-.7-1.7 1L14 21h-4l-.6-2.5-1.7-1-2.4.7-2-3.5 1.8-1.7v-2.1L3.3 9.2l2-3.5 2.4.7 1.7-1z"/><circle cx="12" cy="12" r="3"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
        heart: '<path d="M20.8 8.8c0 4-8.8 9.4-8.8 9.4S3.2 12.8 3.2 8.8a4.5 4.5 0 0 1 8.8-1.3 4.5 4.5 0 0 1 8.8 1.3z"/>',
        play: '<path fill="currentColor" stroke="none" d="m7 4 14 8-14 8z"/>',
        pause: '<path stroke-width="4" d="M9 5v14m6-14v14"/>',
        previous: '<path fill="currentColor" stroke="none" d="m19 4-13 8 13 8zM3 4h2v16H3z"/>',
        next: '<path fill="currentColor" stroke="none" d="m5 4 13 8-13 8zM19 4h2v16h-2z"/>',
        shuffle: '<path d="M3 7h3c4 0 6 10 10 10h5m-4-4 4 4-4 4M3 17h3c1.5 0 2.5-1.4 3.5-3m5-6.5C15 7.2 15.5 7 16 7h5m-4-4 4 4-4 4"/>',
        volume: '<path d="M3 9v6h4l5 4V5L7 9zM16 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"/>',
        muted: '<path d="M3 9v6h4l5 4V5L7 9zM16 9l5 6m0-6-5 6"/>',
    };
    let database;
    let view = 'home';
    let homeIndex = 0;
    const contentView = () => view === 'home' ? homeViews[homeIndex] : view;
    let selectedAlbum = null;
    let active = null;
    let sourceUrl;
    let sourceRequest = 0;
    let failedSource = 0;
    let counted = false;
    let shuffle = false;
    let shuffleQueue = [];
    let history = [];
    let importSequence = 0;
    let scan;
    let clearState;
    const coverWaveSetting = 'dashboard-local-audio-cover-wave';
    try { coverWaveToggle.checked = localStorage.getItem(coverWaveSetting) !== 'off'; } catch {}
    const coverWave = globalThis.createLocalAudioCoverWave?.(media, get('covers'), () => coverWaveToggle.checked && dialog.open && view === 'home');
    coverWaveToggle.addEventListener('change', () => {
        try { localStorage.setItem(coverWaveSetting, coverWaveToggle.checked ? 'on' : 'off'); } catch {}
        coverWave?.sync();
    });
    const albumLayoutSetting = 'dashboard-local-audio-album-layout';
    try {
        const saved = localStorage.getItem(albumLayoutSetting);
        if ([...albumLayoutSelect.options].some(option => option.value === saved)) albumLayoutSelect.value = saved;
    } catch {}
    albumGrid.dataset.layout = albumLayoutSelect.value;
    albumLayoutSelect.addEventListener('change', () => {
        albumGrid.dataset.layout = albumLayoutSelect.value;
        albumGrid.scrollTop = 0;
        try { localStorage.setItem(albumLayoutSetting, albumLayoutSelect.value); } catch {}
    });
    const spineShelf = () => albumLayoutSelect.value === 'spines';
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    function icon(element, name) {
        if (element.dataset.renderedIcon === name) return;
        element.dataset.renderedIcon = name;
        element.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${formatIcons[name]}</svg>`;
    }

    for (const element of document.querySelectorAll('#widget-local-audio [data-audio-icon], #local-audio-dialog [data-audio-icon]')) {
        icon(element, element.dataset.audioIcon);
    }

    function create(tag, className, text) {
        const element = document.createElement(tag);
        element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
    }

    function button(className, label, symbol) {
        const element = create('button', className);
        element.type = 'button';
        element.setAttribute('aria-label', label);
        if (symbol) icon(element, symbol);
        return element;
    }

    const tracksTab = dialog.querySelector('[data-audio-view="library"]');
    tracksTab.textContent = views.library;
    const homeNext = button('la-icon la-home-next', 'Afficher Albums dans l’Accueil', 'arrow');
    homeNext.setAttribute('aria-controls', 'local-audio-library-panel');
    homeNext.hidden = true;
    get('list-title').after(homeNext);
    homeNext.addEventListener('click', () => {
        homeIndex = (homeIndex + 1) % homeViews.length;
        selectedAlbum = null;
        get('list').scrollTop = 0;
        renderList();
    });

    function message(text) {
        const status = get('status');
        status.textContent = text;
        status.hidden = !text;
    }

    const importDetails = create('details', 'la-import-details');
    importDetails.hidden = true;
    get('status').after(importDetails);

    function openDatabase() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('dashboard-local-audio', 3);
            request.onupgradeneeded = event => {
                if (event.oldVersion < 1) request.result.createObjectStore('tracks', { keyPath: 'id' });
                if (event.oldVersion < 3) request.result.createObjectStore('album-editions', { keyPath: 'key' });
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
            request.onblocked = () => reject(new Error('Stockage indisponible'));
        });
    }

    function store(mode, operation, name = 'tracks') {
        return new Promise((resolve, reject) => {
            const transaction = database.transaction(name, mode);
            const request = operation(transaction.objectStore(name));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = () => reject(transaction.error || request.error);
        });
    }

    async function persist(track) {
        if (clearState === 'clearing' || library.get(track.id) !== track || removals.has(track.id)) return true;
        if (!database) return false;
        try {
            await store('readwrite', records => records.put(track));
            return true;
        } catch {
            return false;
        }
    }

    function artworkUrl(track) {
        const key = track && albumOf(track).key;
        const edition = albumEditions.get(key);
        if (edition?.cover) {
            if (!editionCoverUrls.has(key)) editionCoverUrls.set(key, URL.createObjectURL(edition.cover));
            return editionCoverUrls.get(key);
        }
        if (!track?.cover) return null;
        if (!coverUrls.has(track.id)) coverUrls.set(track.id, URL.createObjectURL(track.cover));
        return coverUrls.get(track.id);
    }

    function applyArt(element, track, fallback) {
        const url = artworkUrl(track);
        if (!url) {
            if (fallback) element.style.setProperty('--la-cover', `var(--la-${fallback})`);
            else element.style.removeProperty('--la-cover');
            return;
        }
        element.style.setProperty('--la-cover', `url("${url}")`);
    }

    function defaultArt(track) {
        return fallbackArt[track.order % fallbackArt.length];
    }

    async function sampleCoverTone(cover) {
        const bitmap = await createImageBitmap(cover, { resizeWidth: 12, resizeHeight: 12 });
        try {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 12;
            const context = canvas.getContext('2d');
            context.drawImage(bitmap, 0, 0, 12, 12);
            const pixels = context.getImageData(0, 0, 12, 12).data;
            let red = 0, green = 0, blue = 0, total = 0;
            for (let i = 0; i < pixels.length; i += 4) {
                const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
                const saturation = Math.max(r, g, b) - Math.min(r, g, b);
                const weight = pixels[i + 3] * (1 + saturation / 64);
                red += r * weight;
                green += g * weight;
                blue += b * weight;
                total += weight;
            }
            return total ? `rgb(${Math.round(red / total)} ${Math.round(green / total)} ${Math.round(blue / total)})` : null;
        } finally {
            bitmap.close();
        }
    }

    function renderCovers() {
        const container = get('covers');
        const focused = container.contains(document.activeElement) ? document.activeElement.dataset.audioTrack : null;
        const top = [...library.values()].filter(track => track.plays > 0).sort(byMostPlayed).slice(0, 3);
        const covers = top.map(track => {
            const cover = button('la-cover', `Écouter ${track.title}`);
            cover.dataset.audioTrack = track.id;
            const play = create('span', 'la-cover-play');
            icon(play, 'play');
            const copy = create('span', 'la-cover-copy');
            copy.append(create('strong', '', track.title));
            if (track.artist) copy.append(create('small', '', track.artist));
            cover.append(copy, play);
            applyArt(cover, track);
            return cover;
        });
        while (covers.length < 3) {
            const placeholder = create('div', 'la-cover la-cover-empty');
            placeholder.setAttribute('aria-hidden', 'true');
            covers.push(placeholder);
        }
        container.replaceChildren(...covers);
        if (focused) {
            const replacement = covers.find(cover => cover.dataset.audioTrack === focused);
            (replacement || get('add-files')).focus();
        }
    }

    function updateCurrentRow() {
        for (const row of dialog.querySelectorAll('.la-row-main, .la-spine-track')) {
            row.setAttribute('aria-current', String(row.dataset.audioTrack === active?.id));
        }
    }

    function showSpineTracks(slot, album) {
        slot.querySelector('.la-spine-tracks')?.remove();
        if (!album) return;
        const titles = create('ul', 'la-spine-tracks');
        titles.setAttribute('aria-label', `Pistes de ${album.title}`);
        let lastDisc = null;
        for (const track of album.tracks) {
            if (album.discs.size) {
                const disc = albumOf(track).disc || 0;
                if (disc !== lastDisc) {
                    titles.append(create('li', 'la-spine-disc', disc ? `CD ${disc}` : 'Pistes de l’album'));
                    lastDisc = disc;
                }
            }
            const item = create('li');
            const select = button('la-spine-track', `Écouter ${track.title}`);
            select.dataset.audioTrack = track.id;
            select.textContent = track.title;
            select.title = track.title;
            item.append(select);
            titles.append(item);
        }
        slot.append(titles);
    }

    function fillTrackCopy(select, track) {
        const copy = select.querySelector('.la-row-copy');
        const details = [track.artist, track.album].filter(Boolean).join(' · ');
        copy.replaceChildren(create('strong', '', track.title));
        if (details) copy.append(create('small', '', details));
        select.title = [track.title, details].filter(Boolean).join(' — ');
        select.setAttribute('aria-label', `Écouter ${track.title}`);
        applyArt(select.querySelector('.la-thumb'), track, defaultArt(track));
    }

    function spineCard(album, label) {
        const card = button('la-spine-card', label);
        card.dataset.audioAlbum = album.key;
        card.title = label;
        card.setAttribute('aria-pressed', String(album.key === selectedAlbum));
        const pivot = create('span', 'la-spine-pivot');
        pivot.setAttribute('aria-hidden', 'true');
        const side = create('span', 'la-spine-side');
        side.append(create('span', 'la-spine-thumb'), create('span', 'la-spine-title', album.title));
        pivot.append(side, create('span', 'la-spine-front'));
        const track = album.coverTrack;
        const fallback = defaultArt(track);
        applyArt(pivot, track, fallback);
        if (fallbackTones[fallback]) side.style.setProperty('--la-spine-tone', fallbackTones[fallback]);
        const cover = album.edition?.cover || track.cover;
        if (cover) {
            if (!coverTones.has(cover)) coverTones.set(cover, sampleCoverTone(cover).catch(() => null));
            void coverTones.get(cover).then(tone => {
                if (tone) side.style.setProperty('--la-spine-tone', tone);
            });
        }
        card.append(pivot);
        const slot = create('div', 'la-spine-slot la-album-slot');
        slot.dataset.facing = String(album.key === selectedAlbum);
        slot.append(card);
        addAlbumPencil(slot, album);
        if (album.key === selectedAlbum) showSpineTracks(slot, album);
        return slot;
    }

    function addAlbumPencil(slot, album) {
        if (view === 'home' || !recognition?.albumEditions) return;
        const edit = button('la-icon la-album-edit', `Modifier les métadonnées · ${album.title}`, 'pencil');
        edit.title = 'Modifier les métadonnées de l’album';
        edit.dataset.audioAlbumEdit = album.key;
        slot.append(edit);
    }

    function renderAlbums(albums) {
        const scroll = albumGrid.scrollTop;
        const shelfScroll = albumGrid.querySelector('.la-spine-row')?.scrollLeft || 0;
        const openedTracks = albumGrid.querySelector('.la-spine-tracks');
        const openedKey = openedTracks?.parentElement.querySelector('[data-audio-album]')?.dataset.audioAlbum;
        const trackScroll = openedTracks?.scrollTop || 0;
        const focusData = albumGrid.contains(document.activeElement) ? document.activeElement.dataset : {};
        shelfSlides.forEach(animation => animation.cancel());
        shelfSlides.clear();
        const shelf = spineShelf() && albums.length ? create('li', 'la-spine-shelf') : null;
        const row = shelf ? create('div', 'la-spine-row') : null;
        if (row) shelf.append(row);
        const items = shelf ? [shelf] : [];
        for (const album of albums) {
            const tracks = `${album.tracks.length} ${album.tracks.length === 1 ? 'piste' : 'pistes'}`;
            const count = album.discs.size > 1 ? `${album.discs.size} CD · ${tracks}` : tracks;
            const label = [album.title, album.artist, count].filter(Boolean).join(' · ');
            if (row) {
                row.append(spineCard(album, label));
                continue;
            }
            const card = button('la-album', label);
            card.dataset.audioAlbum = album.key;
            const art = create('span', 'la-album-art');
            applyArt(art, album.coverTrack, defaultArt(album.coverTrack));
            const copy = create('span', 'la-album-copy');
            copy.append(create('strong', '', album.title), create('small', '', [album.artist, count].filter(Boolean).join(' · ')));
            card.append(art, copy);
            const item = create('li', 'la-album-slot');
            item.append(card);
            addAlbumPencil(item, album);
            items.push(item);
        }
        albumGrid.replaceChildren(...items);
        albumGrid.scrollTop = scroll;
        if (row) row.scrollLeft = shelfScroll;
        const newTracks = albumGrid.querySelector('.la-spine-tracks');
        if (newTracks && openedKey === selectedAlbum) {
            newTracks.scrollTop = trackScroll;
            if (focusData.audioTrack !== undefined) {
                [...newTracks.querySelectorAll('[data-audio-track]')]
                    .find(track => track.dataset.audioTrack === focusData.audioTrack)?.focus({ preventScroll: true });
            }
        }
        if (focusData.audioAlbum !== undefined) albumButton(focusData.audioAlbum)?.focus({ preventScroll: true });
        if (focusData.audioAlbumEdit !== undefined) albumEditButton(focusData.audioAlbumEdit)?.focus({ preventScroll: true });
    }

    function albumButton(key) {
        return [...albumGrid.querySelectorAll('[data-audio-album]')].find(card => card.dataset.audioAlbum === key);
    }

    function albumEditButton(key) {
        return [...albumGrid.querySelectorAll('[data-audio-album-edit]')].find(card => card.dataset.audioAlbumEdit === key);
    }

    function pivotAlbum(key) {
        const previous = selectedAlbum === null ? null : albumButton(selectedAlbum);
        const next = key === null ? null : albumButton(key);
        const nextSlot = next?.parentElement;
        const previousSlot = previous?.parentElement;
        const row = (nextSlot || previousSlot)?.parentElement;
        const viewport = row?.getBoundingClientRect();
        const moving = viewport && !reducedMotion.matches && typeof (next || previous).animate === 'function';
        const cards = moving ? [...row.children].filter(card => {
            const left = card.offsetLeft - row.scrollLeft + viewport.left;
            return left + card.offsetWidth >= viewport.left - 164 && left <= viewport.right + 164;
        }) : [];
        const center = card => {
            const box = card.getBoundingClientRect();
            return box.left + box.width / 2;
        };
        const before = cards.map(center);
        shelfSlides.forEach(animation => animation.cancel());
        shelfSlides.clear();
        selectedAlbum = key;
        previous?.setAttribute('aria-pressed', 'false');
        next?.setAttribute('aria-pressed', 'true');
        if (previousSlot) {
            previousSlot.dataset.facing = 'false';
            showSpineTracks(previousSlot);
        }
        if (nextSlot) {
            nextSlot.dataset.facing = 'true';
            const album = groupAlbums(library.values(), albumEditions).find(item => item.key === key);
            showSpineTracks(nextSlot, album);
        }
        if (next && viewport) {
            const bounds = next.getBoundingClientRect();
            if (bounds.right > viewport.right - 4) row.scrollLeft += bounds.right - viewport.right + 4;
            else if (bounds.left < viewport.left + 4) row.scrollLeft -= viewport.left - bounds.left + 4;
        }
        const slides = cards.map((card, index) => [card, before[index] - center(card)]);
        for (const [card, travel] of slides) {
            if (Math.abs(travel) < 1) continue;
            const animation = card.animate([{ transform: `translateX(${travel}px)` }, { transform: 'translateX(0)' }],
                { duration: 560, easing: 'cubic-bezier(.4,0,.2,1)' });
            shelfSlides.set(card, animation);
            animation.onfinish = () => shelfSlides.delete(card);
        }
        renderList(false);
    }

    function renderList(rebuildAlbums = true) {
        updateClearButton();
        const list = get('list');
        const scroll = list.scrollTop;
        dialog.dataset.view = view;
        const content = contentView();
        dialog.dataset.contentView = content;
        const showSettings = content === 'settings';
        get('settings').hidden = !showSettings;
        get('library-panel').hidden = showSettings;
        const albums = content === 'albums' ? groupAlbums(library.values(), albumEditions) : [];
        const album = albums.find(item => item.key === selectedAlbum);
        if (!album) selectedAlbum = null;
        const showAlbums = content === 'albums' && (!album || spineShelf());
        const visible = showAlbums || showSettings ? [] : album?.tracks
            || [...library.values()].filter(track => content !== 'favorites' || track.favorite);
        get('top').hidden = view !== 'home';
        const showIdentification = view === 'albums' && !!recognition?.albumEditions;
        get('scan').hidden = get('identification').hidden = !showIdentification;
        get('list-title').textContent = album?.title || views[content];
        homeNext.hidden = view !== 'home';
        homeNext.setAttribute('aria-label', `Afficher ${views[homeViews[(homeIndex + 1) % homeViews.length]]} dans l’Accueil`);
        get('album-back').hidden = !album;
        albumGrid.hidden = !showAlbums || !albums.length;
        list.hidden = showAlbums;
        for (const tab of dialog.querySelectorAll('[data-audio-view]')) {
            tab.setAttribute('aria-pressed', String(tab.dataset.audioView === view));
        }
        get('empty').textContent = content === 'favorites'
            ? 'Utilise le cœur d’un titre pour l’ajouter à tes favoris.'
            : 'Ajoute des pistes ou un dossier pour commencer.';
        get('empty').hidden = showAlbums ? albums.length > 0 : visible.length > 0;
        if (showAlbums && rebuildAlbums) renderAlbums(albums);
        let lastDisc = null;
        const rows = visible.flatMap(track => {
            const row = create('li', 'la-row');
            const select = button('la-row-main', `Écouter ${track.title}`);
            select.dataset.audioTrack = track.id;
            const thumbnail = create('span', 'la-thumb');
            const copy = create('span', 'la-row-copy');
            const duration = create('span', 'la-row-time', timeLabel(track.duration ?? NaN));
            select.append(thumbnail, copy, duration);
            fillTrackCopy(select, track);
            const favorite = button('la-icon la-favorite', `Favori · ${track.title}`, 'heart');
            favorite.dataset.audioFavorite = track.id;
            favorite.setAttribute('aria-pressed', String(track.favorite));
            row.append(select, favorite);
            if (view === 'library') {
                const remove = button('la-icon', `Retirer ${track.title} de la bibliothèque`, 'close');
                remove.dataset.audioRemove = track.id;
                row.append(remove);
            }
            if (!album?.discs.size) return [row];
            const disc = albumOf(track).disc || 0;
            if (disc === lastDisc) return [row];
            lastDisc = disc;
            return [create('li', 'la-disc-heading', disc ? `CD ${disc}` : 'Pistes de l’album'), row];
        });
        list.replaceChildren(...rows);
        list.scrollTop = scroll;
        updateCurrentRow();
        updateScanButtons();
    }

    function renderTimes() {
        const duration = media.duration;
        const position = media.currentTime;
        const canSeek = Number.isFinite(duration) && duration > 0;
        seek.disabled = !canSeek;
        seek.max = canSeek ? duration : 1;
        seek.value = canSeek ? position : 0;
        const progress = canSeek ? Math.min(1, position / duration) : 0;
        seek.style.setProperty('--la-progress', `${progress * 100}%`);
        widgetProgress.value = progress;
        seek.setAttribute('aria-valuetext', `${timeLabel(position)} sur ${timeLabel(duration)}`);
        get('elapsed').textContent = timeLabel(position);
        get('duration').textContent = timeLabel(duration);
    }

    function renderTransport() {
        const playing = !!active && !media.paused && !media.ended;
        for (const prefix of ['', 'widget-']) {
            const toggle = get(`${prefix}play`);
            icon(toggle, playing ? 'pause' : 'play');
            toggle.setAttribute('aria-label', playing ? 'Mettre en pause' : 'Lire la piste');
            toggle.disabled = !library.size;
            get(`${prefix}previous`).disabled = get(`${prefix}next`).disabled = !active;
        }
        get('shuffle').disabled = library.size < 2;
        get('shuffle').setAttribute('aria-pressed', String(shuffle));
        get('widget-detail').textContent = active
            ? (playing ? active.artist || 'En cours de lecture' : 'En pause')
            : library.size ? `${library.size} ${library.size === 1 ? 'piste' : 'pistes'}` : 'Ouvrir le lecteur';
    }

    function renderTrackInfo() {
        const fileName = active.file?.name;
        const format = fileName?.match(/\.([a-z0-9]+)$/i)?.[1].toUpperCase();
        const album = albumOf(active);
        const edition = albumEditions.get(album.key);
        const details = [
            ['Titre', active.title], ['Artiste', active.artist || edition?.artist],
            ['Album', edition?.title || album.title], ['Artiste de l’album', edition?.artist !== active.artist ? edition?.artist : ''],
            ['Disque', album.disc ? `CD ${album.disc}` : ''],
            ['Parution', formatReleaseDate(edition?.date) || formatReleaseDate(active.releaseDate) || formatReleaseDate(active.year) || 'Non renseignée'],
            ['Durée', Number.isFinite(active.duration) ? timeLabel(active.duration) : ''],
            ['Format', format], ['Fichier', fileName],
        ];
        const rows = details.filter(([, value]) => value).map(([label, value]) => {
            const row = create('div', 'la-track-info-row');
            row.append(create('dt', '', label), create('dd', '', value));
            return row;
        });
        get('track-info-details').replaceChildren(...rows);
    }

    async function loadTrackReleaseDate(track) {
        const releaseId = track.releaseId;
        if (!releaseId || !recognition || albumEditions.get(albumOf(track).key)?.date || track.embeddedFields?.includes('releaseDate')
            || (track.releaseDate?.length === 10 && formatReleaseDate(track.releaseDate))) return;
        const shared = [...library.values()].find(item => item.releaseId === releaseId && item.releaseDate?.length === 10 && formatReleaseDate(item.releaseDate));
        if (!shared && !pendingReleaseDates.has(releaseId)) {
            const lookup = recognition.releaseDate(releaseId, new AbortController().signal).finally(() => pendingReleaseDates.delete(releaseId));
            pendingReleaseDates.set(releaseId, lookup);
        }
        const date = shared?.releaseDate || await pendingReleaseDates.get(releaseId);
        if (track.releaseId !== releaseId || library.get(track.id) !== track || removals.has(track.id)) return;
        if (!formatReleaseDate(date) || date === track.releaseDate || date.length < (track.releaseDate || String(track.year || '')).length) return;
        track.releaseDate = date;
        track.year = date.slice(0, 4);
        void persist(track);
        if (contentView() === 'albums') renderList();
        if (track === active && !get('track-info').hidden) renderTrackInfo();
    }

    function showTrackInfo(show) {
        const expanded = !!active && show;
        const toggle = get('track-info-toggle');
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', expanded ? 'Masquer les infos du morceau' : 'Afficher les infos du morceau');
        icon(toggle, expanded ? 'close' : 'info');
        get('track-info').hidden = !expanded;
        current.classList.toggle('has-track-info', expanded);
        if (expanded) {
            renderTrackInfo();
            void loadTrackReleaseDate(active);
        }
    }

    function renderTrack() {
        get('title').textContent = active?.title || 'Aucune piste';
        const album = active && albumOf(active);
        const edition = album && albumEditions.get(album.key);
        const details = active ? [active.artist || edition?.artist, edition?.title || album.title].filter(Boolean).join(' · ') : 'Sélectionne un titre';
        get('artist').textContent = details;
        get('artist').hidden = !details;
        get('widget-title').textContent = active?.title || 'Mes pistes audio';
        get('track-info-toggle').disabled = !active;
        if (!active) showTrackInfo(false);
        else if (!get('track-info').hidden) {
            renderTrackInfo();
            void loadTrackReleaseDate(active);
        }
        const image = get('current-art');
        const url = artworkUrl(active);
        if (url) {
            if (image.getAttribute('src') !== url) image.src = url;
        } else image.removeAttribute('src');
        image.hidden = !url;
        current.classList.toggle('has-track-art', !!url);
        const fallback = active ? defaultArt(active) : null;
        applyArt(current, null, fallback);
        applyArt(widget, active, fallback);
        updateCurrentRow();
        renderTransport();
        renderTimes();
    }

    function setSource(track) {
        sourceRequest += 1;
        media.pause();
        releaseFileUrl(sourceUrl);
        sourceUrl = track ? trackFileUrl(track.file) : null;
        active = track;
        counted = false;
        if (sourceUrl) media.src = sourceUrl;
        else media.removeAttribute('src');
        media.load();
        renderTrack();
    }

    async function play() {
        if (!active) {
            const first = library.values().next().value;
            if (!first) return;
            setSource(first);
        }
        const request = ++sourceRequest;
        message('');
        try {
            const playback = media.play();
            coverWave?.prepare();
            await playback;
        } catch (error) {
            if (request !== sourceRequest || error.name === 'AbortError') return;
            playbackFailed();
        }
    }

    function playbackFailed() {
        if (!active || failedSource === sourceRequest) return;
        failedSource = sourceRequest;
        message(active.file.nativeToken
            ? `Impossible de lire « ${active.title} ». Vérifie que le fichier est toujours accessible ou sélectionne de nouveau son dossier.`
            : `Impossible de lire « ${active.title} ». Vérifie que ton navigateur prend en charge ce fichier.`);
        renderTransport();
    }

    function selectTrack(track, start = true) {
        if (track !== active) setSource(track);
        if (start) void play();
    }

    function nextShuffled() {
        while (shuffleQueue.length && !library.has(shuffleQueue[0])) shuffleQueue.shift();
        if (!shuffleQueue.length) {
            shuffleQueue = [...library.keys()].filter(id => id !== active.id);
            for (let index = shuffleQueue.length - 1; index > 0; index -= 1) {
                const target = Math.floor(Math.random() * (index + 1));
                [shuffleQueue[index], shuffleQueue[target]] = [shuffleQueue[target], shuffleQueue[index]];
            }
        }
        return library.get(shuffleQueue.shift());
    }

    function advance(direction, automatic = false) {
        if (!active) return;
        const tracks = [...library.values()];
        const index = tracks.indexOf(active);
        let target = tracks[(index + direction + tracks.length) % tracks.length];
        if (shuffle && direction > 0) {
            target = nextShuffled() || target;
            if (target !== active) history.push(active.id);
        } else if (shuffle && direction < 0) {
            let previous;
            while (history.length && !previous) previous = library.get(history.pop());
            target = previous || target;
        }
        if (automatic && (tracks.length < 2 || (!shuffle && index === tracks.length - 1))) {
            renderTransport();
            return;
        }
        if (target === active) media.currentTime = 0;
        selectTrack(target, automatic || !media.paused);
    }

    function showVolume(show, focus = true) {
        panel.hidden = !show;
        volumeToggle.setAttribute('aria-expanded', String(show));
        if (focus) (show ? volume : volumeToggle).focus();
    }

    function updateVolume() {
        const value = volume.value;
        media.volume = Number(value) / 100;
        panel.querySelector('output').textContent = `${value} %`;
        icon(volumeToggle, Number(value) ? 'volume' : 'muted');
    }

    const loadLibrary = (async () => {
        try {
            database = await openDatabase();
            database.onversionchange = () => { database.close(); database = null; };
            const records = await store('readonly', stored => stored.getAll());
            const editions = await store('readonly', stored => stored.getAll(), 'album-editions');
            for (const edition of editions) albumEditions.set(edition.key, edition);
            for (const track of records.sort((left, right) => left.order - right.order)) {
                library.set(track.id, track);
                importSequence = Math.max(importSequence, track.order + 1);
            }
        } catch {
            database = null;
            message('Le stockage local est indisponible. Les fichiers ajoutés ici resteront accessibles pendant cette session.');
        }
        renderCovers();
        renderList();
        renderTransport();
    })();

    let importQueue = loadLibrary;
    let metadataQueue = Promise.resolve();

    function showStatus(id, text) {
        const status = get(id);
        status.textContent = text;
        status.hidden = !text;
    }

    function refreshIdentifiedTrack(track) {
        if (contentView() === 'albums') renderList();
        for (const row of get('list').children) {
            const select = row.querySelector('[data-audio-track]');
            if (select?.dataset.audioTrack !== track.id) continue;
            fillTrackCopy(select, track);
            row.querySelector('[data-audio-favorite]').setAttribute('aria-label', `Favori · ${track.title}`);
            const remove = row.querySelector('[data-audio-remove]');
            if (remove) remove.setAttribute('aria-label', `Retirer ${track.title} de la bibliothèque`);
            break;
        }
        if (active === track) renderTrack();
        if (track.plays) renderCovers();
    }

    function replaceCover(track, image) {
        if (track.cover !== image) {
            const previous = coverUrls.get(track.id);
            if (previous) URL.revokeObjectURL(previous);
            coverUrls.delete(track.id);
            track.cover = image;
        }
    }

    function applyEmbeddedTags(track, info) {
        if (track.embeddedTagsVersion === tagsVersion) return false;
        const fields = info.embeddedFields;
        const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
        const sameRelease = ['artist', 'album'].every(key => !fields.includes(key) || sameText(track[key], info[key]));
        if ((track.releaseId || track.identification?.applied) && !sameRelease) {
            delete track.releaseId;
            delete track.recordingId;
            delete track.identification;
            delete track.releaseDate;
            delete track.year;
            if (track.onlineCover) replaceCover(track, null);
            delete track.onlineCover;
            delete track.onlineCoverSource;
        }
        for (const key of fields) {
            if (key === 'cover') {
                replaceCover(track, info.cover);
                delete track.onlineCover;
                delete track.onlineCoverSource;
            } else track[key] = info[key];
        }
        if (track.duration == null && info.duration) track.duration = info.duration;
        track.embeddedTagsVersion = info.embeddedTagsVersion;
        track.embeddedFields = fields;
        return fields.length > 0;
    }

    const albumLookupCache = new Map();
    const editionDialog = create('dialog', 'la-edition-dialog');
    const editionTitle = create('h3', '', 'Métadonnées de l’album');
    editionTitle.id = 'local-audio-edition-title';
    editionDialog.setAttribute('aria-labelledby', editionTitle.id);
    const editionClose = button('la-icon', 'Fermer les métadonnées de l’album', 'close');
    const editionHeading = create('header', 'la-edition-heading');
    editionHeading.append(editionTitle, editionClose);
    const editionForm = create('form', 'la-edition-search');
    const editionLabel = create('label', '', 'Nom de l’album');
    const editionInput = create('input');
    editionInput.type = 'search';
    editionInput.maxLength = 200;
    editionInput.required = true;
    editionLabel.append(editionInput);
    const editionSubmit = create('button', 'la-pill', 'Rechercher');
    editionSubmit.type = 'submit';
    editionForm.append(editionLabel, editionSubmit);
    const editionCoverTools = create('div', 'la-edition-cover-tools');
    const identifyCover = button('la-pill', 'Identifier par la pochette');
    identifyCover.textContent = 'Identifier par la pochette';
    const chooseCover = button('la-pill', 'Choisir une image');
    chooseCover.textContent = 'Choisir une image';
    const coverInput = create('input');
    coverInput.type = 'file';
    coverInput.accept = 'image/jpeg,image/png,image/webp';
    coverInput.hidden = true;
    editionCoverTools.append(identifyCover, chooseCover, coverInput);
    const editionStatus = create('p', 'la-edition-status');
    editionStatus.setAttribute('role', 'status');
    const editionList = create('ul', 'la-edition-list');
    const editionMore = button('la-pill la-edition-more', 'Afficher plus d’éditions');
    editionMore.textContent = 'Afficher plus d’éditions';
    editionMore.hidden = true;
    editionDialog.append(editionHeading, editionForm, editionCoverTools, editionStatus, editionList, editionMore);
    dialog.append(editionDialog);
    let editorState = null;
    let editorJob = null;

    async function lookupAlbum(query, offset, signal) {
        const { title, artist, relaxed = false } = query;
        const key = JSON.stringify([title.toLowerCase(), artist.toLowerCase(), relaxed, offset]);
        if (albumLookupCache.has(key)) return albumLookupCache.get(key);
        const result = await recognition.albumEditions(title, offset, signal, artist, relaxed);
        signal.throwIfAborted();
        const page = { ...result, query };
        albumLookupCache.set(key, page);
        return page;
    }

    async function lookupAlbumName(name, knownArtist, signal) {
        const query = identification.albumSearchTerms(name, knownArtist);
        const page = await lookupAlbum(query, 0, signal);
        if (page.editions.length) return page;
        if (query.artist) {
            const fullTitle = await lookupAlbum({ title: name.trim(), artist: '' }, 0, signal);
            if (fullTitle.editions.length) return fullTitle;
        }
        return lookupAlbum({ ...query, artist: query.artist || knownArtist || '', relaxed: true }, 0, signal);
    }

    function updateScanButtons() {
        get('scan').disabled = !!scan || !library.size;
        get('scan-stop').hidden = !scan;
        get('scan-stop').disabled = !!scan?.signal.aborted;
    }

    async function scanAlbums() {
        if (scan || !recognition?.albumEditions) return;
        const albums = groupAlbums(library.values(), albumEditions).filter(album => album.folderTitle);
        if (!albums.length) {
            showStatus('scan-status', 'Aucun album nommé à rechercher.');
            return;
        }
        scan = new AbortController();
        const { signal } = scan;
        let found = 0;
        let missing = 0;
        let unavailable = 0;
        updateScanButtons();
        try {
            for (const [index, album] of albums.entries()) {
                signal.throwIfAborted();
                showStatus('scan-status', `${index + 1}/${albums.length} · Recherche de « ${album.folderTitle} »…`);
                try {
                    if ((await lookupAlbumName(album.folderTitle, album.artist, signal)).editions.length) found += 1;
                    else missing += 1;
                } catch {
                    signal.throwIfAborted();
                    unavailable += 1;
                }
            }
            const summary = [
                found && `${found} avec des éditions à consulter via le crayon`,
                missing && `${missing} sans résultat`,
                unavailable && `${unavailable} recherches indisponibles`,
            ].filter(Boolean);
            showStatus('scan-status', summary.join(' · '));
        } catch {
            showStatus('scan-status', 'Recherche arrêtée. Les éditions déjà trouvées restent accessibles.');
        } finally {
            scan = null;
            updateScanButtons();
        }
    }

    function showEditions(state) {
        const editions = identification.rankAlbumEditions(state.editions.values(), state.query?.title,
            state.query?.artist || state.album.artist);
        const similarity = edition => state.visualScores.get(edition.id) || 0;
        editions.sort((a, b) => (similarity(b) >= .78 ? similarity(b) : 0) - (similarity(a) >= .78 ? similarity(a) : 0));
        const current = albumEditions.get(state.album.key);
        const items = editions.map(edition => {
            const item = create('li', 'la-edition-item');
            const art = create('div', 'la-edition-art', 'Pochette');
            const image = create('img');
            image.alt = '';
            image.loading = 'lazy';
            image.referrerPolicy = 'no-referrer';
            image.addEventListener('error', () => { image.hidden = true; art.firstChild.textContent = 'Aperçu indisponible'; });
            image.src = `https://coverartarchive.org/release/${edition.id}/front-250`;
            art.append(image);
            const info = create('div', 'la-edition-info');
            const facts = [formatReleaseDate(edition.date), edition.country, ...edition.formats,
                edition.trackCount && `${edition.trackCount} pistes`, edition.type, edition.packaging, edition.status].filter(Boolean);
            info.append(create('strong', '', edition.title));
            if (similarity(edition) >= .78) info.append(create('small', 'la-cover-similar', 'Pochette similaire'));
            for (const text of [edition.artist, edition.comment, facts.join(' · '), edition.labels.join(' · '), edition.barcode].filter(Boolean)) {
                info.append(create('small', '', text));
            }
            const apply = button('la-pill', `Appliquer l’édition de ${edition.title}`);
            apply.dataset.editionId = edition.id;
            apply.textContent = current?.id === edition.id ? 'Édition appliquée' : 'Appliquer cette édition';
            apply.disabled = current?.id === edition.id;
            apply.addEventListener('click', () => void applyAlbumEdition(state, edition));
            info.append(apply);
            item.append(art, info);
            return item;
        });
        editionList.replaceChildren(...items);
        editionMore.hidden = state.next === null;
    }

    async function searchAlbumEditor(title, more = false) {
        const state = editorState;
        if (!state || (!more && !title)) return;
        const offset = more ? state.next : 0;
        if (offset === null) return;
        editorJob?.abort();
        identifyCover.disabled = chooseCover.disabled = false;
        const job = new AbortController();
        editorJob = job;
        if (!more) {
            state.query = identification.albumSearchTerms(title, state.album.artist);
            state.editions.clear();
            state.visualScores.clear();
            state.next = null;
            showEditions(state);
        }
        editionMore.disabled = true;
        editionStatus.textContent = 'Recherche des éditions dans MusicBrainz…';
        try {
            const page = more ? await lookupAlbum(state.query, offset, job.signal)
                : await lookupAlbumName(title, state.album.artist, job.signal);
            if (editorJob !== job || editorState !== state) return;
            for (const edition of page.editions) state.editions.set(edition.id, edition);
            state.query = page.query;
            state.next = page.next;
            showEditions(state);
            editionStatus.textContent = state.editions.size
                ? `${state.editions.size} ${state.editions.size === 1 ? 'édition affichée' : 'éditions affichées'}`
                : 'Aucune édition trouvée. Tu peux modifier le nom de l’album.';
        } catch {
            if (!job.signal.aborted) editionStatus.textContent = 'MusicBrainz est indisponible. Réessaie dans un instant.';
        } finally {
            if (editorJob === job) {
                editorJob = null;
                editionMore.disabled = false;
            }
        }
    }

    async function identifyByCover(image) {
        const state = editorState;
        if (!state || !image || editionSubmit.disabled) return;
        if (!image.size || image.size > 20 * 1024 * 1024) {
            editionStatus.textContent = 'Choisis une image lisible de moins de 20 Mo.';
            return;
        }
        editorJob?.abort();
        const job = new AbortController();
        editorJob = job;
        const { signal } = job;
        identifyCover.disabled = chooseCover.disabled = editionMore.disabled = true;
        editionStatus.textContent = 'Lecture de la pochette sur cet appareil…';
        try {
            const visual = await import(coverSearchUrl);
            const reference = await visual.coverFingerprint(image);
            signal.throwIfAborted();
            const text = await visual.readCoverText(image, signal).catch(() => {
                signal.throwIfAborted();
                return '';
            });
            const guesses = visual.coverQueries(text, state.album.artist);
            const found = new Map(state.editions);
            const candidates = [];
            let firstPage;
            let catalogError = false;
            editionStatus.textContent = 'Recherche des éditions à comparer…';
            const addCandidates = (page, limit) => {
                for (const edition of page.editions) found.set(edition.id, edition);
                candidates.push(...identification.rankAlbumEditions(page.editions,
                    page.query?.title, page.query?.artist || state.album.artist).slice(0, limit));
            };
            for (const guess of guesses) {
                try {
                    const page = await lookupAlbum(guess, 0, signal);
                    if (!page.editions.length) continue;
                    firstPage ||= page;
                    addCandidates(page, 4);
                } catch {
                    signal.throwIfAborted();
                    catalogError = true;
                    break;
                }
            }
            if (!found.size && state.album.folderTitle && !catalogError) {
                try {
                    const page = await lookupAlbumName(state.album.folderTitle, state.album.artist, signal);
                    if (page.editions.length) {
                        firstPage = page;
                        addCandidates(page, 12);
                    }
                } catch {
                    signal.throwIfAborted();
                    catalogError = true;
                }
            }
            signal.throwIfAborted();
            const base = identification.rankAlbumEditions(state.editions.values(),
                state.query?.title, state.query?.artist || state.album.artist);
            const shortlist = [...new Map([...candidates, ...base, ...found.values()].map(item => [item.id, item])).values()].slice(0, 12);
            if (!shortlist.length) {
                editionStatus.textContent = catalogError ? 'MusicBrainz est indisponible. Réessaie dans un instant.'
                    : text ? 'Aucune édition trouvée à partir du texte de la pochette.' : 'Aucun texte lisible ni édition à comparer.';
                return;
            }
            const scores = new Map();
            for (let index = 0; index < shortlist.length; index += 4) {
                editionStatus.textContent = `Comparaison des pochettes (${Math.min(index + 4, shortlist.length)}/${shortlist.length})…`;
                await Promise.all(shortlist.slice(index, index + 4).map(async edition => {
                    const preview = await recognition.coverPreview(edition.id, signal);
                    if (!preview) return;
                    const fingerprint = await visual.coverFingerprint(preview).catch(() => null);
                    if (fingerprint) scores.set(edition.id, visual.coverSimilarity(reference, fingerprint));
                }));
                signal.throwIfAborted();
            }
            state.editions = found;
            state.visualScores = scores;
            if (firstPage) {
                state.query = firstPage.query;
                state.next = firstPage.next;
            }
            showEditions(state);
            const similar = [...scores.values()].filter(score => score >= .78).length;
            editionStatus.textContent = similar ? `${similar} ${similar === 1 ? 'pochette similaire' : 'pochettes similaires'} en tête.`
                : scores.size ? 'Les éditions trouvées sont affichées. Aucune pochette assez proche.'
                    : 'Les éditions trouvées sont affichées. Aucun aperçu accessible pour la comparaison.';
        } catch {
            if (!signal.aborted) editionStatus.textContent = 'Impossible d’analyser cette image. Essaie avec une autre pochette.';
        } finally {
            if (editorJob === job) {
                editorJob = null;
                identifyCover.disabled = chooseCover.disabled = editionMore.disabled = false;
            }
        }
    }

    async function applyAlbumEdition(state, edition) {
        if (editorJob || editorState !== state) return;
        const job = new AbortController();
        editorJob = job;
        editionSubmit.disabled = editionMore.disabled = true;
        for (const control of editionList.querySelectorAll('button')) control.disabled = true;
        editionStatus.textContent = 'Récupération de la pochette…';
        try {
            const artwork = await recognition.cover(edition.id, job.signal);
            job.signal.throwIfAborted();
            const { key } = state.album;
            const selected = { ...edition, key, cover: artwork?.image || null };
            const oldUrl = editionCoverUrls.get(key);
            if (oldUrl) URL.revokeObjectURL(oldUrl);
            editionCoverUrls.delete(key);
            albumEditions.set(key, selected);
            let saved = false;
            if (database) {
                try {
                    await store('readwrite', records => records.put(selected), 'album-editions');
                    saved = true;
                } catch {}
            }
            renderList();
            renderCovers();
            if (active && albumOf(active).key === key) renderTrack();
            if (editorState !== state) return;
            editionStatus.textContent = saved ? 'Édition enregistrée.' : 'Édition appliquée pour cette session.';
            if (!artwork) editionStatus.textContent += ' Pochette de cette édition indisponible.';
            showEditions(state);
        } catch {
            if (!job.signal.aborted) {
                editionStatus.textContent = 'Impossible d’appliquer cette édition.';
                showEditions(state);
            }
        } finally {
            if (editorJob === job) {
                editorJob = null;
                editionSubmit.disabled = editionMore.disabled = false;
            }
        }
    }

    function openAlbumEditor(album, origin) {
        editorState = { album, origin, query: null, editions: new Map(), visualScores: new Map(), next: null };
        editionTitle.textContent = `Métadonnées · ${album.title}`;
        editionInput.value = album.folderTitle;
        editionList.replaceChildren();
        editionMore.hidden = true;
        editionSubmit.disabled = editionMore.disabled = false;
        identifyCover.disabled = chooseCover.disabled = false;
        editionStatus.textContent = album.edition ? `Édition actuelle · ${album.edition.title}` : 'Renseigne le nom de l’album.';
        editionDialog.showModal();
        if (album.folderTitle) void searchAlbumEditor(album.folderTitle);
    }

    editionClose.addEventListener('click', () => editionDialog.close());
    editionDialog.addEventListener('close', () => {
        editorJob?.abort();
        editorJob = null;
        const previous = editorState;
        editorState = null;
        if (previous && dialog.open) {
            (previous.origin.isConnected ? previous.origin : albumEditButton(previous.album.key) || get('scan')).focus();
        }
    });
    editionForm.addEventListener('submit', event => {
        event.preventDefault();
        if (!editionSubmit.disabled) void searchAlbumEditor(editionInput.value.trim());
    });
    editionMore.addEventListener('click', () => void searchAlbumEditor('', true));
    identifyCover.addEventListener('click', () => {
        const album = editorState?.album;
        const embedded = album?.tracks.find(track => track.cover && track.embeddedFields?.includes('cover'))?.cover;
        const cover = embedded || album?.coverTrack.cover || album?.edition?.cover;
        if (cover) void identifyByCover(cover);
        else coverInput.click();
    });
    chooseCover.addEventListener('click', () => coverInput.click());
    coverInput.addEventListener('change', () => {
        const image = coverInput.files[0];
        coverInput.value = '';
        if (image) void identifyByCover(image);
    });
    get('scan').title = 'Rechercher les métadonnées des albums';
    get('scan').setAttribute('aria-label', get('scan').title);
    get('scan').addEventListener('click', () => void scanAlbums());
    get('scan-stop').addEventListener('click', () => { scan?.abort(); updateScanButtons(); });

    function probeDuration(file) {
        return new Promise(resolve => {
            const audio = document.createElement('audio');
            const url = trackFileUrl(file);
            const timeout = setTimeout(() => finish(null), 3500);
            function finish(duration) {
                clearTimeout(timeout);
                audio.onloadedmetadata = audio.onerror = null;
                audio.removeAttribute('src');
                audio.load();
                releaseFileUrl(url);
                resolve(duration);
            }
            audio.preload = 'metadata';
            audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null);
            audio.onerror = () => finish(null);
            audio.src = url;
        });
    }

    function setTrackDuration(track, duration) {
        if (duration === null || duration === track.duration || library.get(track.id) !== track) return;
        track.duration = duration;
        if (track === active && !get('track-info').hidden) renderTrackInfo();
        void persist(track);
        for (const row of get('list').querySelectorAll('[data-audio-track]')) {
            if (row.dataset.audioTrack === track.id) row.querySelector('.la-row-time').textContent = timeLabel(duration);
        }
    }

    async function importFiles(files, unreadableFolders = 0) {
        let imported = 0;
        let updated = 0;
        const skipped = [];
        let duplicates = 0;
        let stored = true;
        const existingByFile = new Map([...library.values()].map(track => [trackId(track.file), track]));
        importDetails.hidden = true;
        message('Lecture des fichiers…');
        for await (const entry of files) {
            const { file } = entry;
            const label = [...entry.folders, file?.name || entry.name].filter(Boolean).join(' / ');
            if (!file?.size) {
                skipped.push([label, entry.error || 'fichier vide']);
                continue;
            }
            if (!acceptsAudio(file) && !genericMime.test(file.type)) {
                skipped.push([label, 'format audio non reconnu']);
                continue;
            }
            const baseId = trackId(file);
            const reader = file.nativeToken ? referencedFileReader(file) : file;
            const legacy = library.get(baseId);
            const id = trackId(file, entry.sourceKey);
            const folder = folderMetadata(entry.folders);
            const directoryAlbum = sourceAlbum(entry.folders, entry.folderKey);
            const existing = entry.sourceKey
                ? library.get(id) || (legacy && (!legacy.sourceKey || legacy.sourceKey === entry.sourceKey) ? legacy : null)
                : existingByFile.get(baseId);
            if (existing) {
                const newFolder = entry.sourceKey && (!existing.sourceKey || (folder && !existing.folder)
                    || (directoryAlbum && directoryAlbum.key !== existing.sourceAlbum?.key));
                if (newFolder) {
                    existing.sourceKey = entry.sourceKey;
                    if (directoryAlbum) existing.sourceAlbum = directoryAlbum;
                    if (folder) {
                        existing.folder = folder;
                        existing.artist ||= folder.artist;
                        existing.album ||= folder.album;
                    }
                }
                const needsTags = existing.embeddedTagsVersion !== tagsVersion;
                const referenced = file.nativeToken && existing.file.nativeToken !== file.nativeToken;
                if (referenced) existing.file = file;
                const addedTags = needsTags && applyEmbeddedTags(existing, await readTrackInfo(reader));
                if (newFolder || needsTags || referenced) {
                    if (!await persist(existing)) stored = false;
                    if (library.get(existing.id) === existing) refreshIdentifiedTrack(existing);
                }
                if ((newFolder && (folder || directoryAlbum)) || addedTags || referenced) updated += 1;
                else duplicates += 1;
                continue;
            }
            const readable = await reader.slice(0, 1).arrayBuffer().then(buffer => buffer.byteLength === 1, () => false);
            if (!readable) {
                skipped.push([label, 'lecture du fichier impossible']);
                continue;
            }
            const { hasAudio, ...info } = await readTrackInfo(reader);
            if (!acceptsAudio(file) && !hasAudio && !info.embeddedFields.length) {
                skipped.push([label, 'format audio non reconnu']);
                continue;
            }
            const track = { ...info, id, file, sourceKey: entry.sourceKey, folder, sourceAlbum: directoryAlbum,
                order: importSequence++, duration: info.duration || null, favorite: false, plays: 0, lastPlayed: 0 };
            if (folder) {
                track.artist ||= folder.artist;
                track.album ||= folder.album;
            }
            library.set(id, track);
            existingByFile.set(baseId, track);
            if (!await persist(track)) stored = false;
            imported += 1;
            metadataQueue = metadataQueue.then(async () => {
                if (library.has(id) && track.duration === null) setTrackDuration(track, await probeDuration(file));
            }).catch(() => {});
        }
        if (imported && view === 'favorites') view = 'library';
        renderList();
        renderTransport();
        const suffix = stored ? '' : ' Certains fichiers seront disponibles pour cette session seulement.';
        const summary = [
            imported && `${imported} ${imported === 1 ? 'piste ajoutée' : 'pistes ajoutées'}`,
            updated && `${updated} ${updated === 1 ? 'piste complétée' : 'pistes complétées'}`,
            duplicates && `${duplicates} ${duplicates === 1 ? 'piste déjà présente' : 'pistes déjà présentes'}`,
            skipped.length && `${skipped.length} ${skipped.length === 1 ? 'fichier ignoré' : 'fichiers ignorés'}`,
            unreadableFolders && `${unreadableFolders} ${unreadableFolders === 1 ? 'dossier illisible' : 'dossiers illisibles'}`,
        ].filter(Boolean);
        message((summary.length ? `${summary.join(' · ')}.` : 'Aucune piste audio dans la sélection.') + suffix);
        if (skipped.length) {
            const items = create('ul');
            items.append(...skipped.slice(0, 100).map(([name, error]) => create('li', '', `${name} — ${error}`)));
            if (skipped.length > 100) items.append(create('li', '', `+${skipped.length - 100} autres fichiers ignorés`));
            importDetails.open = false;
            importDetails.replaceChildren(create('summary', '', 'Voir les fichiers ignorés'), items);
            importDetails.hidden = false;
        }
    }

    const androidFolderPicker = window.dashboardAudioFolder;
    const queueImport = (files, unreadableFolders) => {
        importQueue = importQueue.then(() => importFiles(files, unreadableFolders))
            .catch(() => message('Impossible d’ajouter ces fichiers. Réessaie avec une sélection plus petite.'));
        return importQueue;
    };

    if (androidFolderPicker) {
        const folderButton = get('add-folder');
        androidFolderPicker.onmessage = async ({ data }) => {
            let result;
            try {
                result = JSON.parse(data);
                if (result.error) {
                    message(result.error);
                } else if (result.files?.length) {
                    async function* selectedFiles() {
                        for (const [index, entry] of result.files.entries()) {
                            if (entry.token) {
                                const file = { name: entry.name, type: entry.type, size: entry.size,
                                    lastModified: entry.modified, nativeToken: entry.token };
                                yield { file, sourceKey: entry.sourceKey, folderKey: entry.folderKey, folders: entry.folders || [] };
                                continue;
                            }
                            if (result.referencesOnly) {
                                yield { ...entry, folders: entry.folders || [],
                                    error: entry.size === 0 ? 'fichier vide' : 'référence au fichier indisponible' };
                                continue;
                            }
                            try {
                                const response = await fetch(`./__audio_folder/${result.batch}/${index}`, { cache: 'no-store' });
                                if (!response.ok) throw new Error('Lecture impossible');
                                const blob = await response.blob();
                                if (entry.size > 0 && blob.size < entry.size) {
                                    yield { ...entry, folders: entry.folders || [], error: 'lecture incomplète' };
                                    continue;
                                }
                                const file = new File([blob], entry.name, { type: entry.type, lastModified: entry.modified });
                                yield { file, sourceKey: entry.sourceKey, folderKey: entry.folderKey, folders: entry.folders || [] };
                            } catch {
                                yield { ...entry, folders: entry.folders || [], error: 'lecture du fichier impossible' };
                            }
                        }
                    }
                    await queueImport(selectedFiles(), result.unreadableFolders);
                }
            } catch {
                message('Impossible de lire la sélection Android.');
            } finally {
                folderButton.disabled = false;
                get('add-files').disabled = false;
                if (result?.batch) androidFolderPicker.postMessage(result.batch);
            }
        };
    }

    for (const source of ['files', 'folder']) {
        const input = get(source);
        const add = get(`add-${source}`);
        add.title = add.dataset.tip;
        add.addEventListener('click', () => {
            if (androidFolderPicker && (source === 'folder' || window.dashboardAudioReferences)) {
                try {
                    get('add-folder').disabled = get('add-files').disabled = true;
                    androidFolderPicker.postMessage(source === 'folder' ? 'open' : 'open-files');
                    return;
                } catch {
                    get('add-folder').disabled = get('add-files').disabled = false;
                }
            }
            if (source === 'folder' && !('webkitdirectory' in input)) {
                message('Ce navigateur permet de sélectionner plusieurs pistes dans le dossier.');
                get('files').click();
                return;
            }
            input.click();
        });
        input.addEventListener('change', () => {
            const files = [...input.files].map(file => {
                const path = file.webkitRelativePath || '';
                return { file, sourceKey: path || undefined, folders: path.split('/').slice(0, -1) };
            });
            input.value = '';
            if (files.length) queueImport(files);
        });
    }

    async function removeTrack(track, origin) {
        if (removals.has(track.id)) return;
        removals.add(track.id);
        if (database) {
            try {
                await store('readwrite', records => records.delete(track.id));
            } catch {
                removals.delete(track.id);
                void persist(track);
                message('Impossible de retirer cette piste de la bibliothèque.');
                return;
            }
        }
        library.delete(track.id);
        removals.delete(track.id);
        if (active === track) setSource(null);
        const cover = coverUrls.get(track.id);
        if (cover) URL.revokeObjectURL(cover);
        coverUrls.delete(track.id);
        renderList();
        renderCovers();
        renderTransport();
        if (!origin.isConnected) (get('list').querySelector('[data-audio-remove]') || get('add-files')).focus();
    }

    const clearButton = get('clear-library');
    const clearConfirm = get('clear-confirm');

    function updateClearButton() {
        if (clearButton) clearButton.disabled = !!clearState || (!library.size && !albumEditions.size);
    }

    async function clearLibrary() {
        clearState = 'clearing';
        try {
            const saved = !!database;
            if (saved) {
                await new Promise((resolve, reject) => {
                    const transaction = database.transaction(['tracks', 'album-editions'], 'readwrite');
                    transaction.objectStore('tracks').clear();
                    transaction.objectStore('album-editions').clear();
                    transaction.oncomplete = resolve;
                    transaction.onabort = () => reject(transaction.error);
                });
            }
            scan?.abort();
            editorJob?.abort();
            albumLookupCache.clear();
            library.clear();
            albumEditions.clear();
            for (const urls of [coverUrls, editionCoverUrls]) {
                for (const url of urls.values()) URL.revokeObjectURL(url);
                urls.clear();
            }
            selectedAlbum = null;
            shuffleQueue = [];
            history = [];
            importSequence = 0;
            importDetails.hidden = true;
            importDetails.replaceChildren();
            message('');
            setSource(null);
            renderList();
            renderCovers();
            showStatus('clear-status', saved ? 'Bibliothèque vidée.' : 'Bibliothèque vidée pour cette session.');
        } catch {
            showStatus('clear-status', 'Impossible de vider la bibliothèque. Réessaie dans un instant.');
        } finally {
            clearState = undefined;
            updateClearButton();
            if (view === 'settings' && dialog.open) (clearButton.disabled ? albumLayoutSelect : clearButton).focus();
        }
    }

    clearButton?.addEventListener('click', () => {
        clearConfirm.returnValue = '';
        clearConfirm.showModal();
    });
    clearConfirm?.addEventListener('close', () => {
        if (clearConfirm.returnValue !== 'clear' || clearState) return;
        clearState = 'queued';
        updateClearButton();
        showStatus('clear-status', 'Suppression en cours…');
        importQueue = importQueue.then(clearLibrary);
    });

    function toggleFavorite(track, origin) {
        track.favorite = !track.favorite;
        void persist(track).then(saved => { if (!saved && database) message('Impossible d’enregistrer ce favori.'); });
        if (contentView() === 'favorites') {
            renderList();
            (get('list').querySelector('[data-audio-favorite]') ||
                (view === 'home' ? homeNext : dialog.querySelector('[data-audio-view="favorites"]'))).focus();
        } else origin.setAttribute('aria-pressed', String(track.favorite));
    }

    get('open').addEventListener('click', () => {
        if (!dialog.open) dialog.showModal();
        if (!media.paused) coverWave?.prepare();
    });
    get('close').addEventListener('click', () => dialog.close());
    get('track-info-toggle').addEventListener('click', () => showTrackInfo(get('track-info').hidden));
    get('album-back').addEventListener('click', () => {
        const previous = selectedAlbum;
        if (spineShelf()) pivotAlbum(null);
        else {
            selectedAlbum = null;
            renderList();
        }
        (albumButton(previous) || (view === 'home' ? homeNext : dialog.querySelector('[data-audio-view="albums"]'))).focus();
    });
    dialog.addEventListener('close', () => {
        if (clearConfirm?.open) clearConfirm.close();
        if (editionDialog.open) editionDialog.close();
        coverWave?.sync();
        showVolume(false, false);
        showTrackInfo(false);
        get('open').focus();
    });
    dialog.addEventListener('cancel', event => {
        if (event.target !== dialog) return;
        if (!panel.hidden) {
            event.preventDefault();
            showVolume(false);
        } else if (!get('track-info').hidden) {
            event.preventDefault();
            showTrackInfo(false);
            get('track-info-toggle').focus();
        }
    });
    dialog.addEventListener('click', event => {
        if (event.target === dialog) {
            const bounds = dialog.getBoundingClientRect();
            if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
        }
        const target = event.target.closest('button');
        if (!panel.hidden && target !== volumeToggle && !panel.contains(event.target)) showVolume(false, false);
        const data = target?.dataset;
        if (!data) return;
        if (data.audioView) {
            if (view === 'home' && data.audioView !== 'home' && dialog.open) {
                layout.style.setProperty('--la-home-height', `${layout.getBoundingClientRect().height}px`);
                layout.style.setProperty('--la-home-sidebar-height', `${leftPanel.getBoundingClientRect().height}px`);
            }
            view = data.audioView;
            selectedAlbum = null;
            renderList();
            coverWave?.sync();
            if (view === 'home' && !media.paused) coverWave?.prepare();
            return;
        }
        if (data.audioAlbumEdit !== undefined) {
            const album = groupAlbums(library.values(), albumEditions).find(item => item.key === data.audioAlbumEdit);
            if (album) openAlbumEditor(album, target);
            return;
        }
        if (data.audioAlbum !== undefined) {
            if (spineShelf()) {
                pivotAlbum(selectedAlbum === data.audioAlbum ? null : data.audioAlbum);
                return;
            }
            selectedAlbum = data.audioAlbum;
            renderList();
            get('album-back').focus();
            return;
        }
        const track = library.get(data.audioTrack ?? data.audioFavorite ?? data.audioRemove);
        if (!track) return;
        if (data.audioFavorite) toggleFavorite(track, target);
        else if (data.audioRemove) {
            target.disabled = true;
            void removeTrack(track, target).finally(() => { target.disabled = false; });
        } else {
            if (shuffle && active && active !== track) {
                history.push(active.id);
                shuffleQueue = shuffleQueue.filter(id => id !== track.id);
            }
            selectTrack(track);
        }
    });

    function togglePlayback() {
        if (media.paused || media.ended) void play();
        else { sourceRequest += 1; media.pause(); }
    }

    for (const prefix of ['', 'widget-']) {
        get(`${prefix}play`).addEventListener('click', togglePlayback);
        get(`${prefix}previous`).addEventListener('click', () => advance(-1));
        get(`${prefix}next`).addEventListener('click', () => advance(1));
    }
    get('shuffle').addEventListener('click', () => { shuffle = !shuffle; shuffleQueue = []; history = []; renderTransport(); });
    seek.addEventListener('input', () => { if (!seek.disabled) media.currentTime = Number(seek.value); });
    volumeToggle.addEventListener('click', () => showVolume(panel.hidden));
    volume.addEventListener('input', updateVolume);
    volume.addEventListener('change', () => { try { localStorage.setItem('dashboard-local-audio-volume', volume.value); } catch {} });
    try {
        const saved = localStorage.getItem('dashboard-local-audio-volume');
        if (saved !== null && Number.isFinite(Number(saved))) volume.value = saved;
    } catch {}
    updateVolume();

    media.addEventListener('playing', () => {
        renderTransport();
        if (!active || counted) return;
        counted = true;
        active.plays += 1;
        active.lastPlayed = Date.now();
        void persist(active);
        renderCovers();
    });
    media.addEventListener('pause', renderTransport);
    media.addEventListener('error', playbackFailed);
    media.addEventListener('ended', () => { counted = false; advance(1, true); });
    media.addEventListener('timeupdate', renderTimes);
    media.addEventListener('durationchange', () => {
        renderTimes();
        if (active && Number.isFinite(media.duration)) setTrackDuration(active, media.duration);
    });
})();
