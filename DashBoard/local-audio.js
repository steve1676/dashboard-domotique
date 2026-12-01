(() => {
    'use strict';

    const audioExtensions = /\.(mp[123a]|mpga|m4[abrp]|mp4|aac|adts|wav|wave|flac|ogg|opus|og[ax]|spx|aif|aiff|aifc|wma|asf|web[am]|mka|amr|awb|ape|wv|alac|caf|ac3|eac3|a52|3ga|mpc|mp\+|mpp|dsf|dff|tta|tak)$/i;
    const audioMime = /^(?:audio\/|application\/(?:ogg|x-ogg|x-flac)(?:;|$))/i;
    const genericMime = /^(?:application\/(?:octet-stream|x-unknown))?$/i;
    const acceptsAudio = file => audioMime.test(file.type) || audioExtensions.test(file.name);
    const trackId = (file, sourceKey) => JSON.stringify(sourceKey
        ? [file.name, file.size, file.lastModified, sourceKey] : [file.name, file.size, file.lastModified]);
    function folderMetadata(path) {
        const folders = path.map(name => name.trim()).filter(Boolean);
        const disc = Number(/^(?:cd|disc|disk|disque)[\s_.-]*(\d+)$/i.exec(folders[folders.length - 1] || '')?.[1]);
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

    function groupAlbums(tracks) {
        const albums = new Map();
        const normalize = value => value.normalize('NFC').replace(/\s+/g, ' ').toLocaleLowerCase('fr');
        for (const track of tracks) {
            const title = track.album?.trim() || '';
            const artist = title ? track.artist?.trim() || '' : '';
            const key = JSON.stringify(title ? [normalize(title), normalize(artist)] : []);
            if (!albums.has(key)) albums.set(key, { key, title: title || 'Sans album', artist, year: Infinity, tracks: [], coverTrack: track });
            const album = albums.get(key);
            album.tracks.push(track);
            const year = /^(\d{4})(?:-|$)/.exec(track.releaseDate)?.[1] || /^(\d{4})$/.exec(track.year)?.[1];
            if (Number(year)) album.year = Math.min(album.year, Number(year));
            if (!album.coverTrack.cover && track.cover) album.coverTrack = track;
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
    const tagsUrl = typeof document === 'undefined' || !document.currentScript?.src
        ? './vendor/music-metadata.js' : new URL('vendor/music-metadata.js?v=13.0.3', document.currentScript.src).href;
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
        if (typeof module !== 'undefined') module.exports = { acceptsAudio, trackId, folderMetadata, timeLabel, byMostPlayed, readTrackInfo, groupAlbums, formatReleaseDate };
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
    const library = new Map();
    const coverUrls = new Map();
    const coverTones = new WeakMap();
    const shelfSlides = new Map();
    const pendingReleaseDates = new Map();
    const removals = new Set();
    const identification = globalThis.LocalAudioIdentification;
    const recognition = identification?.createService();
    const views = { home: 'Liste de lecture', library: 'Bibliothèque', albums: 'Albums', favorites: 'Favoris', settings: 'Paramètres' };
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
    let reviewTrack;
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
            const request = indexedDB.open('dashboard-local-audio', 2);
            request.onupgradeneeded = event => {
                if (event.oldVersion < 1) request.result.createObjectStore('tracks', { keyPath: 'id' });
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
            request.onblocked = () => reject(new Error('Stockage indisponible'));
        });
    }

    function store(mode, operation) {
        return new Promise((resolve, reject) => {
            const transaction = database.transaction('tracks', mode);
            const request = operation(transaction.objectStore('tracks'));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = () => reject(transaction.error || request.error);
        });
    }

    async function persist(track) {
        if (removals.has(track.id)) return true;
        if (!database) return false;
        try {
            await store('readwrite', records => records.put(track));
            return true;
        } catch {
            return false;
        }
    }

    function artworkUrl(track) {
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
        for (const row of get('list').querySelectorAll('[data-audio-track]')) {
            row.setAttribute('aria-current', String(row.dataset.audioTrack === active?.id));
        }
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

    function updateIdentifyButton(element, track) {
        const count = track.embeddedTagsVersion === tagsVersion ? track.identification?.matches?.length || 0 : 0;
        const review = count > 1;
        const label = review ? 'Vérifier les correspondances' : count === 1 ? 'Appliquer la correspondance' : 'Identifier';
        element.dataset.review = String(review);
        element.title = label;
        element.setAttribute('aria-label', `${label} · ${track.title}`);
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
        if (track.cover) {
            if (!coverTones.has(track.cover)) coverTones.set(track.cover, sampleCoverTone(track.cover).catch(() => null));
            void coverTones.get(track.cover).then(tone => {
                if (tone) side.style.setProperty('--la-spine-tone', tone);
            });
        }
        card.append(pivot);
        return card;
    }

    function renderAlbums(albums) {
        const scroll = albumGrid.scrollTop;
        const shelfScroll = albumGrid.querySelector('.la-spine-row')?.scrollLeft || 0;
        const focused = albumGrid.contains(document.activeElement) ? document.activeElement.dataset.audioAlbum : null;
        shelfSlides.forEach(animation => animation.cancel());
        shelfSlides.clear();
        const shelf = spineShelf() && albums.length ? create('li', 'la-spine-shelf') : null;
        const row = shelf ? create('div', 'la-spine-row') : null;
        if (row) shelf.append(row);
        const items = [];
        for (const album of albums) {
            const count = `${album.tracks.length} ${album.tracks.length === 1 ? 'piste' : 'pistes'}`;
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
            const item = create('li', '');
            item.append(card);
            items.push(item);
        }
        albumGrid.replaceChildren(...(shelf ? [shelf] : items));
        albumGrid.scrollTop = scroll;
        if (row) row.scrollLeft = shelfScroll;
        if (focused) albumButton(focused)?.focus({ preventScroll: true });
    }

    function albumButton(key) {
        return [...albumGrid.querySelectorAll('[data-audio-album]')].find(card => card.dataset.audioAlbum === key);
    }

    function pivotAlbum(key) {
        const previous = selectedAlbum === null ? null : albumButton(selectedAlbum);
        const next = key === null ? null : albumButton(key);
        const row = (next || previous)?.parentElement;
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
        const before = moving ? cards.map(center) : [];
        shelfSlides.forEach(animation => animation.cancel());
        shelfSlides.clear();
        selectedAlbum = key;
        previous?.setAttribute('aria-pressed', 'false');
        next?.setAttribute('aria-pressed', 'true');
        if (next && viewport) {
            const bounds = next.getBoundingClientRect();
            if (bounds.right > viewport.right - 4) row.scrollLeft += bounds.right - viewport.right + 4;
            else if (bounds.left < viewport.left + 4) row.scrollLeft -= viewport.left - bounds.left + 4;
        }
        if (moving) {
            const after = cards.map(center);
            cards.forEach((card, index) => {
                const travel = before[index] - after[index];
                if (Math.abs(travel) < 1) return;
                const animation = card.animate([{ transform: `translateX(${travel}px)` }, { transform: 'translateX(0)' }],
                    { duration: 560, easing: 'cubic-bezier(.4,0,.2,1)' });
                shelfSlides.set(card, animation);
                animation.onfinish = () => shelfSlides.delete(card);
            });
        }
        renderList(false);
    }

    function renderList(rebuildAlbums = true) {
        const list = get('list');
        const scroll = list.scrollTop;
        dialog.dataset.view = view;
        const showSettings = view === 'settings';
        get('settings').hidden = !showSettings;
        get('library-panel').hidden = showSettings;
        const albums = view === 'albums' ? groupAlbums(library.values()) : [];
        const album = albums.find(item => item.key === selectedAlbum);
        if (!album) selectedAlbum = null;
        const showAlbums = view === 'albums' && (!album || spineShelf());
        const visible = album?.tracks || (showAlbums || showSettings ? [] : [...library.values()].filter(track => view !== 'favorites' || track.favorite));
        get('top').hidden = view !== 'home';
        const showIdentification = view === 'library' && !!recognition;
        get('scan').hidden = get('identification').hidden = !showIdentification;
        get('list-title').textContent = album?.title || views[view];
        get('album-back').hidden = !album;
        albumGrid.hidden = !showAlbums || !albums.length;
        if (showAlbums && rebuildAlbums) renderAlbums(albums);
        list.hidden = showAlbums && !album;
        for (const tab of dialog.querySelectorAll('[data-audio-view]')) {
            tab.setAttribute('aria-pressed', String(tab.dataset.audioView === view));
        }
        get('empty').textContent = view === 'favorites'
            ? 'Utilise le cœur d’un titre pour l’ajouter à tes favoris.'
            : 'Ajoute des pistes ou un dossier pour commencer.';
        get('empty').hidden = showAlbums ? albums.length > 0 : visible.length > 0;
        const rows = visible.map(track => {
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
                if (recognition) {
                    const identify = button('la-icon la-row-identify', 'Identifier', 'identify');
                    identify.dataset.audioIdentify = track.id;
                    updateIdentifyButton(identify, track);
                    row.append(identify);
                }
                const remove = button('la-icon', `Retirer ${track.title} de la bibliothèque`, 'close');
                remove.dataset.audioRemove = track.id;
                row.append(remove);
            }
            return row;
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
        const details = [
            ['Titre', active.title], ['Artiste', active.artist], ['Album', active.album],
            ['Parution', formatReleaseDate(active.releaseDate) || formatReleaseDate(active.year) || 'Non renseignée'],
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
        if (!releaseId || !recognition || track.embeddedFields?.includes('releaseDate')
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
        if (view === 'albums') renderList();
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
        const details = active ? [active.artist, active.album].filter(Boolean).join(' · ') : 'Sélectionne un titre';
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
        if (sourceUrl) URL.revokeObjectURL(sourceUrl);
        sourceUrl = track ? URL.createObjectURL(track.file) : null;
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
        message(`Impossible de lire « ${active.title} ». Vérifie que ton navigateur prend en charge ce fichier.`);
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

    function scanKey(hints) {
        return JSON.stringify(hints.album ? [3, hints.title, hints.artist, hints.album, hints.number || null, hints.disc || null] : [2, hints.title, hints.artist]);
    }

    function hasCachedSearch(track, hints) {
        const key = track.identification?.key?.replace(/^\[1,(?:true|false),(?:true|false),/, '[2,');
        return key === scanKey(hints);
    }

    function pendingIdentification(track) {
        if (removals.has(track.id)) return false;
        if (track.embeddedTagsVersion !== tagsVersion) return true;
        if (singleMatch(track.identification?.matches)) return true;
        if (hasLegacyOnlineCover(track)) return true;
        if (track.identification?.applied || (track.artist && track.album && track.cover)) return false;
        return !hasCachedSearch(track, identification.hintsFor(track));
    }

    function singleMatch(matches) {
        return matches?.length === 1 ? matches[0] : null;
    }

    function updateScanButtons() {
        if (!recognition) return;
        const busy = !!scan;
        get('scan').disabled = busy || !library.size;
        get('scan-stop').hidden = !busy;
        get('scan-stop').disabled = !!scan?.signal.aborted;
        get('search').querySelector('button').disabled = busy;
    }

    function refreshIdentifiedTrack(track) {
        if (view === 'albums') renderList();
        for (const row of get('list').children) {
            const select = row.querySelector('[data-audio-track]');
            if (select.dataset.audioTrack !== track.id) continue;
            fillTrackCopy(select, track);
            row.querySelector('[data-audio-favorite]').setAttribute('aria-label', `Favori · ${track.title}`);
            const identify = row.querySelector('[data-audio-identify]');
            if (identify) updateIdentifyButton(identify, track);
            const remove = row.querySelector('[data-audio-remove]');
            if (remove) remove.setAttribute('aria-label', `Retirer ${track.title} de la bibliothèque`);
            break;
        }
        if (active === track) renderTrack();
        if (track.plays) renderCovers();
    }

    function renderReview(track, text) {
        if (reviewTrack !== track) return;
        get('review-title').textContent = `Identifier « ${track.title} »`;
        const results = track.identification?.matches || [];
        const items = (results.length > 1 ? results : []).map(match => {
            const candidate = button('la-match', `Choisir ${match.title} · ${match.artist}${match.album ? ` · ${match.album}` : ''}`);
            const detail = [match.artist, match.album, match.year, match.seconds === null ? '' : timeLabel(match.seconds)].filter(Boolean).join(' · ');
            candidate.append(create('strong', '', match.title), create('small', '', detail));
            candidate.addEventListener('click', () => {
                if (!scan) void runIdentification([], { track, match });
            });
            return candidate;
        });
        get('matches').replaceChildren(...items);
        showStatus('review-status', text ?? (items.length ? 'Choisis la bonne version.' : 'Renseigne un titre ou un artiste pour affiner la recherche.'));
    }

    function openReview(track) {
        reviewTrack = track;
        const hints = identification.hintsFor(track);
        get('search-title').value = hints.title;
        get('search-artist').value = hints.artist;
        get('review').hidden = false;
        renderReview(track);
        (get('matches').querySelector('button') || get('search-title')).focus();
    }

    function closeReview(restoreFocus = true) {
        const previous = reviewTrack;
        reviewTrack = null;
        get('review').hidden = true;
        get('matches').replaceChildren();
        if (restoreFocus) {
            const origin = [...get('list').querySelectorAll('[data-audio-identify]')].find(element => element.dataset.audioIdentify === previous?.id);
            (origin || get('scan')).focus();
        }
    }

    function hasLegacyOnlineCover(track) {
        return !!(track.releaseId && track.cover && track.onlineCover && !track.onlineCoverSource);
    }

    function bestOnlineCover(releaseId, signal) {
        if (!releaseId) return null;
        const shared = [...library.values()].find(track => track.releaseId === releaseId && track.cover && track.onlineCoverSource);
        return shared ? { image: shared.cover, source: shared.onlineCoverSource } : recognition.cover(releaseId, signal);
    }

    function replaceCover(track, image) {
        if (track.cover !== image) {
            const previous = coverUrls.get(track.id);
            if (previous) URL.revokeObjectURL(previous);
            coverUrls.delete(track.id);
            track.cover = image;
        }
    }

    function setOnlineCover(track, artwork) {
        replaceCover(track, artwork.image);
        track.onlineCover = true;
        track.onlineCoverSource = artwork.source;
    }

    async function upgradeOnlineCover(track, signal) {
        const artwork = await bestOnlineCover(track.releaseId, signal);
        signal.throwIfAborted();
        if (library.get(track.id) !== track || removals.has(track.id)) return null;
        if (!artwork) return 'retry';
        setOnlineCover(track, artwork);
        const saved = await persist(track);
        refreshIdentifiedTrack(track);
        return saved ? 'saved' : 'session';
    }

    async function applyIdentification(track, match, signal, manual = false) {
        const embedded = track.embeddedFields || [];
        const artwork = embedded.includes('cover') ? null : await bestOnlineCover(match.releaseId, signal);
        signal.throwIfAborted();
        if (library.get(track.id) !== track || removals.has(track.id)) return false;
        if (manual || !embedded.includes('title')) track.title = match.title;
        if (manual || !embedded.includes('artist')) track.artist = match.artist;
        if (match.album && (manual || !embedded.includes('album'))) track.album = match.album;
        if (track.releaseId && track.releaseId !== match.releaseId) {
            if (!embedded.includes('releaseDate')) delete track.releaseDate;
            if (!embedded.includes('year')) delete track.year;
        }
        const releaseDate = match.releaseDate || match.year;
        if (!embedded.includes('releaseDate') && formatReleaseDate(releaseDate) && releaseDate.length >= (track.releaseDate || '').length) {
            track.releaseDate = releaseDate;
            track.year = releaseDate.slice(0, 4);
        }
        track.recordingId = match.recordingId;
        if (track.releaseId !== match.releaseId) delete track.onlineCoverSource;
        track.releaseId = match.releaseId;
        if (artwork) setOnlineCover(track, artwork);
        track.identification = { applied: true };
        const saved = await persist(track);
        refreshIdentifiedTrack(track);
        if (reviewTrack === track) {
            get('search-title').value = track.title;
            get('search-artist').value = track.artist;
            renderReview(track, saved ? 'Métadonnées ajoutées.' : 'Métadonnées ajoutées pour cette session.');
            if (dialog.open && view === 'library') get('review-close').focus();
        }
        return saved ? 'saved' : 'session';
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

    async function runIdentification(tracks, selection = null, manualHints = null) {
        if (scan || !recognition) return;
        scan = new AbortController();
        const { signal } = scan;
        const totals = { applied: 0, artwork: 0, review: 0, missing: 0, retry: 0, embedded: 0, session: 0 };
        let notice = '';
        updateScanButtons();
        try {
            if (selection) {
                showStatus('scan-status', 'Enregistrement des métadonnées…');
                const result = await applyIdentification(selection.track, selection.match, signal, true);
                showStatus('scan-status', result === 'saved' ? 'Métadonnées ajoutées.' : result ? 'Métadonnées ajoutées pour cette session.' : '');
                return;
            }
            for (const [index, track] of tracks.entries()) {
                signal.throwIfAborted();
                if (library.get(track.id) !== track || removals.has(track.id)) continue;
                const update = step => showStatus('scan-status', `${index + 1}/${tracks.length} · ${step} · ${track.title}`);
                if (!manualHints && track.embeddedTagsVersion !== tagsVersion) {
                    update('Lecture des tags intégrés');
                    const info = await readTrackInfo(track.file);
                    signal.throwIfAborted();
                    if (library.get(track.id) !== track || removals.has(track.id)) continue;
                    if (applyEmbeddedTags(track, info)) totals.embedded += 1;
                    if (!await persist(track)) totals.session += 1;
                    refreshIdentifiedTrack(track);
                    if (track.artist && track.album && track.cover && !hasLegacyOnlineCover(track)) {
                        renderReview(track, 'Métadonnées lues dans le fichier.');
                        continue;
                    }
                }
                const hints = manualHints || identification.hintsFor(track);
                const cachedMatch = manualHints || (hints.album && !hasCachedSearch(track, hints))
                    ? null : singleMatch(track.identification?.matches);
                if (!cachedMatch && !manualHints && hasLegacyOnlineCover(track)) {
                    update('Actualisation de la pochette');
                    const result = await upgradeOnlineCover(track, signal);
                    if (result === 'retry') totals.retry += 1;
                    else if (result) totals.artwork += 1;
                    if (result === 'session') totals.session += 1;
                    continue;
                }
                let result = { matches: [cachedMatch] };
                if (!cachedMatch) {
                    update(hints.album ? 'Recherche avec l’artiste et l’album' : 'Recherche par titre et artiste');
                    result = await recognition.search(track, hints, signal);
                }
                signal.throwIfAborted();
                if (library.get(track.id) !== track || removals.has(track.id)) continue;
                notice = result.notice || notice;
                const match = singleMatch(result.matches);
                if (match) {
                    update(match.releaseId ? 'Recherche de la pochette' : 'Enregistrement des métadonnées');
                    const saved = await applyIdentification(track, match, signal, !!manualHints);
                    if (saved) totals.applied += 1;
                    if (saved === 'session') totals.session += 1;
                    continue;
                }
                const previous = track.identification;
                const existingMatches = result.retry ? previous?.matches : null;
                const matches = result.matches.length ? result.matches : existingMatches || [];
                track.identification = {
                    key: result.retry || manualHints ? undefined : scanKey(hints),
                    matches,
                    ...(previous?.applied ? { applied: true } : {}),
                };
                const saved = await persist(track);
                if (!saved && matches.length) totals.session += 1;
                if (matches.length > 1) totals.review += 1;
                else if (result.retry) totals.retry += 1;
                else totals.missing += 1;
                refreshIdentifiedTrack(track);
                renderReview(track, matches.length > 1 ? 'Choisis la bonne version.'
                    : result.notice || 'Aucune correspondance. Essaie un autre titre ou artiste.');
            }
            const summary = [totals.applied && `${totals.applied} identifiée(s)`, totals.artwork && `${totals.artwork} ${totals.artwork === 1 ? 'pochette actualisée' : 'pochettes actualisées'}`, totals.review && `${totals.review} à vérifier`,
                totals.missing && `${totals.missing} sans résultat`, totals.retry && `${totals.retry} à réessayer`,
                totals.embedded && `${totals.embedded} avec des métadonnées intégrées`].filter(Boolean).join(' · ');
            showStatus('scan-status', [summary, notice, totals.session ? 'Certains résultats restent disponibles pendant cette session.' : ''].filter(Boolean).join(' — '));
        } catch {
            showStatus('scan-status', signal.aborted ? 'Identification arrêtée. Les résultats précédents sont conservés.' : 'Impossible de terminer cette identification.');
        } finally {
            scan = null;
            updateScanButtons();
        }
    }

    if (recognition) {
        get('scan').addEventListener('click', () => {
            const tracks = [...library.values()].filter(pendingIdentification);
            if (tracks.length) void runIdentification(tracks);
            else showStatus('scan-status', 'Toutes les pistes éligibles ont déjà été examinées.');
        });
        get('scan-stop').addEventListener('click', () => { scan?.abort(); updateScanButtons(); });
        get('review-close').addEventListener('click', () => closeReview());
        get('search').addEventListener('submit', event => {
            event.preventDefault();
            const hints = { title: get('search-title').value.trim(), artist: get('search-artist').value.trim() };
            if (!hints.title && !hints.artist) showStatus('review-status', 'Saisis un titre ou un artiste.');
            else if (reviewTrack) void runIdentification([reviewTrack], null, hints);
        });
    }

    function probeDuration(file) {
        return new Promise(resolve => {
            const audio = document.createElement('audio');
            const url = URL.createObjectURL(file);
            const timeout = setTimeout(() => finish(null), 3500);
            function finish(duration) {
                clearTimeout(timeout);
                audio.onloadedmetadata = audio.onerror = null;
                audio.removeAttribute('src');
                audio.load();
                URL.revokeObjectURL(url);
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
            const legacy = library.get(baseId);
            const id = trackId(file, entry.sourceKey);
            const folder = folderMetadata(entry.folders);
            const existing = entry.sourceKey
                ? library.get(id) || (legacy && (!legacy.sourceKey || legacy.sourceKey === entry.sourceKey) ? legacy : null)
                : existingByFile.get(baseId);
            if (existing) {
                const newFolder = entry.sourceKey && (!existing.sourceKey || (folder && !existing.folder));
                if (newFolder) {
                    existing.sourceKey = entry.sourceKey;
                    if (folder) {
                        existing.folder = folder;
                        existing.artist ||= folder.artist;
                        existing.album ||= folder.album;
                    }
                }
                const needsTags = existing.embeddedTagsVersion !== tagsVersion;
                const addedTags = needsTags && applyEmbeddedTags(existing, await readTrackInfo(file));
                if (newFolder || needsTags) {
                    if (!await persist(existing)) stored = false;
                    if (library.get(existing.id) === existing) refreshIdentifiedTrack(existing);
                }
                if ((newFolder && folder) || addedTags) updated += 1;
                else duplicates += 1;
                continue;
            }
            const readable = await file.slice(0, 1).arrayBuffer().then(buffer => buffer.byteLength === 1, () => false);
            if (!readable) {
                skipped.push([label, 'lecture du fichier impossible']);
                continue;
            }
            const { hasAudio, ...info } = await readTrackInfo(file);
            if (!acceptsAudio(file) && !hasAudio && !info.embeddedFields.length) {
                skipped.push([label, 'format audio non reconnu']);
                continue;
            }
            const track = { ...info, id, file, sourceKey: entry.sourceKey, folder,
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
                            try {
                                const response = await fetch(`./__audio_folder/${result.batch}/${index}`, { cache: 'no-store' });
                                if (!response.ok) throw new Error('Lecture impossible');
                                const blob = await response.blob();
                                if (entry.size > 0 && blob.size < entry.size) {
                                    yield { ...entry, folders: entry.folders || [], error: 'lecture incomplète' };
                                    continue;
                                }
                                const file = new File([blob], entry.name, { type: entry.type, lastModified: entry.modified });
                                yield { file, sourceKey: entry.sourceKey, folders: entry.folders || [] };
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
                if (result?.batch) androidFolderPicker.postMessage(result.batch);
            }
        };
    }

    for (const source of ['files', 'folder']) {
        const input = get(source);
        const add = get(`add-${source}`);
        add.title = add.dataset.tip;
        add.addEventListener('click', () => {
            if (source === 'folder' && androidFolderPicker) {
                try {
                    add.disabled = true;
                    androidFolderPicker.postMessage('open');
                    return;
                } catch {
                    add.disabled = false;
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
        if (reviewTrack === track) closeReview(false);
        if (active === track) setSource(null);
        const cover = coverUrls.get(track.id);
        if (cover) URL.revokeObjectURL(cover);
        coverUrls.delete(track.id);
        renderList();
        renderCovers();
        renderTransport();
        if (!origin.isConnected) (get('list').querySelector('[data-audio-remove]') || get('add-files')).focus();
    }

    function toggleFavorite(track, origin) {
        track.favorite = !track.favorite;
        void persist(track).then(saved => { if (!saved && database) message('Impossible d’enregistrer ce favori.'); });
        if (view === 'favorites') {
            renderList();
            (get('list').querySelector('[data-audio-favorite]') || dialog.querySelector('[data-audio-view="favorites"]')).focus();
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
        (albumButton(previous) || dialog.querySelector('[data-audio-view="albums"]')).focus();
    });
    dialog.addEventListener('close', () => {
        coverWave?.sync();
        showVolume(false, false);
        showTrackInfo(false);
        get('open').focus();
    });
    dialog.addEventListener('cancel', event => {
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
            view = data.audioView;
            selectedAlbum = null;
            renderList();
            coverWave?.sync();
            if (view === 'home' && !media.paused) coverWave?.prepare();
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
        const track = library.get(data.audioTrack ?? data.audioFavorite ?? data.audioRemove ?? data.audioIdentify);
        if (!track) return;
        if (data.audioIdentify && recognition) {
            if (track.embeddedTagsVersion !== tagsVersion) {
                openReview(track);
                if (!scan) void runIdentification([track]);
                return;
            }
            const match = singleMatch(track.identification?.matches);
            if (match) {
                if (!scan) {
                    closeReview(false);
                    void runIdentification([], { track, match });
                }
                return;
            }
            openReview(track);
            const hints = identification.hintsFor(track);
            if (!scan && !track.identification?.matches?.length && !hasCachedSearch(track, hints)
                && (hints.title || hints.artist)) void runIdentification([track]);
        } else if (data.audioFavorite) toggleFavorite(track, target);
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
