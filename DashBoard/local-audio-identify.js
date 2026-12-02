(() => {
    'use strict';

    const formatKey = value => String(value || '').normalize('NFD').replace(/\p{Mark}/gu, '').toLowerCase()
        .replace(/[^\p{Letter}\p{Number}]+/gu, ' ').trim();
    const genericTitle = /^(?:(?:track|piste|audio|untitled|sans titre|unknown|inconnu)\s*)?\d*$/i;
    const uuid = value => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value || '') ? value : '';
    const clean = value => typeof value === 'string' ? value.trim().slice(0, 240) : '';
    function albumSearchTerms(name, knownArtist) {
        const title = clean(name);
        const separators = [...title.matchAll(/\s+[-–—|]\s+/g)];
        const parts = separators.map(match => [
            title.slice(0, match.index).trim(), title.slice(match.index + match[0].length).trim(),
        ]);
        const artistKey = formatKey(knownArtist);
        const prefix = parts.find(([left]) => artistKey && formatKey(left) === artistKey);
        if (prefix) return { title: prefix[1], artist: prefix[0] };
        const suffix = parts.find(([, right]) => artistKey && formatKey(right) === artistKey);
        if (suffix) return { title: suffix[0], artist: suffix[1] };
        const [artist, album] = parts[0] || [];
        return artist && album ? { title: album, artist } : { title, artist: '' };
    }

    function albumTitleScore(search, candidate) {
        const words = formatKey(search);
        const result = formatKey(candidate);
        const compact = words.replace(/ /g, '');
        const other = result.replace(/ /g, '');
        if (!compact || !other) return 0;
        if (compact === other) return 1000;
        const length = Math.min(compact.length, other.length);
        if (length >= 4 && (compact.includes(other) || other.includes(compact))) {
            return 500 + 200 * length / Math.max(compact.length, other.length);
        }
        const input = new Set(words.split(' '));
        const output = new Set(result.split(' '));
        const common = [...input].filter(word => output.has(word)).length;
        return 400 * common / (input.size + output.size - common);
    }

    function rankAlbumEditions(editions, title, artist) {
        const key = value => formatKey(value).replace(/ /g, '');
        const artistKey = key(artist);
        const titleKey = key(title);
        const ranked = [...editions].map(edition => {
            const sameArtist = !!artistKey && key(edition.artist) === artistKey;
            const sameAlbum = !!titleKey && (key(edition.title) === titleKey || key(edition.groupTitle) === titleKey);
            const titleScore = Math.max(albumTitleScore(title, edition.title), albumTitleScore(title, edition.groupTitle) - 30);
            const official = edition.status === 'Official';
            const album = edition.type === 'Album';
            const earlyDate = official && sameArtist && sameAlbum && edition.date
                ? (edition.date.length === 4 ? `${edition.date}-99-99` : edition.date.padEnd(10, '-99')) : '';
            return { edition, earlyDate, score: titleScore + 300 * Number(sameArtist) + 100 * Number(official) + 50 * Number(album) };
        });
        ranked.sort((a, b) => b.score - a.score
            || (a.earlyDate || '9999').localeCompare(b.earlyDate || '9999')
            || (b.edition.score || 0) - (a.edition.score || 0));
        return ranked.map(item => item.edition);
    }

    function relaxedReleaseQuery(title) {
        const words = [...new Set(formatKey(title).split(' ').filter(Boolean))].slice(0, 12);
        const clauses = words.map(word => word.length >= 5 ? `${word}^3 OR ${word}~1` : word);
        for (const word of words.filter(word => word.length >= 6).slice(0, 4)) {
            clauses.push(`${word.slice(0, 4)}*`);
            // A missing space joins two indexed words. Try both as separate terms.
            if (word.length <= 16) {
                for (let split = 2; split <= word.length - 2; split += 1) {
                    clauses.push(`(${word.slice(0, split)} AND ${word.slice(split)})^2`);
                }
            }
        }
        return clauses.length ? `release:(${clauses.join(' OR ')})` : '';
    }
    function releaseDateValue(value) {
        const date = clean(value);
        return /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.test(date) ? date : '';
    }

    function hintsFor(track) {
        const filename = (track.file?.name || '').replace(/\.[^.]+$/, '');
        const fallback = filename.replace(/^\s*\d{1,3}\s*(?:[.\-_–—]\s*|\s+)/, '').replace(/_/g, ' ').trim();
        const pieces = fallback.split(/\s+[-–—]\s+/);
        const tagged = formatKey(track.title) !== formatKey(filename);
        const title = tagged ? track.title : (pieces.length > 1 ? pieces.slice(1).join(' - ') : fallback || track.title);
        const artist = clean(track.artist || track.folder?.artist || (pieces.length > 1 ? pieces[0] : ''));
        const album = clean(track.folder?.album);
        const usableTitle = genericTitle.test(formatKey(title)) ? '' : clean(title);
        const number = !usableTitle && album && artist
            ? Number(/^(?:(?:track|piste|audio)\s+)?(\d{1,3})$/i.exec(formatKey(filename))?.[1]) : 0;
        return {
            title: usableTitle,
            artist,
            ...(album && artist ? { album } : {}),
            ...(number ? { number, ...(track.folder?.disc && { disc: track.folder.disc }) } : {}),
        };
    }

    function searchParams(hints) {
        const quote = value => `"${value.replace(/["\\]/g, '\\$&')}"`;
        const fields = [];
        if (hints.title) fields.push(`recording:${quote(hints.title)}`);
        if (hints.artist) fields.push(`artist:${quote(hints.artist)}`);
        if (hints.album) {
            if (!hints.title && !hints.number) return null;
            fields.push(`release:${quote(hints.album)}`);
            if (hints.number) fields.push(`tnum:${hints.number}`);
        }
        if (!fields.length) return null;
        return new URLSearchParams({ query: fields.join(' AND '), fmt: 'json', limit: '12' });
    }

    function candidatesFrom(recordings, track, hints) {
        const groups = new Map();
        for (const record of recordings || []) {
            const title = clean(record.title);
            const credit = record['artist-credit'] || [];
            const artist = clean(credit.map(person => `${person.name || person.artist?.name || ''}${person.joinphrase || ''}`).join(''));
            if (!title || !artist) continue;
            const seconds = Number.isFinite(record.length) ? record.length / 1000 : NaN;
            const delta = Number.isFinite(seconds) && Number.isFinite(track.duration) ? Math.abs(seconds - track.duration) : null;
            const titleMatches = !!hints.title && formatKey(title) === formatKey(hints.title);
            const artistMatches = !!hints.artist && formatKey(artist) === formatKey(hints.artist);
            const score = Number(record.score) || 0;
            const rank = score / 4 + (titleMatches ? 45 : 0) + (artistMatches ? 35 : 0) + (delta === null ? 0 : Math.max(-30, 18 - delta * 2));
            const editions = new Map();
            const releaseList = (record.releases || []).filter(release => release.status !== 'Bootleg');
            for (const release of releaseList) {
                const releaseTitle = clean(release.title);
                if (!releaseTitle) continue;
                if (hints.album && formatKey(releaseTitle) !== formatKey(hints.album)) continue;
                if (hints.number && (!artistMatches || !release.media?.some(medium => {
                    if (hints.disc && Number(medium.position) !== hints.disc) return false;
                    return (medium.track || medium.tracks || []).some((track, index) => {
                        const offset = medium['track-offset'];
                        const position = track.position ?? (Number.isInteger(offset) ? offset + index + 1 : Number(track.number));
                        return Number(position) === hints.number;
                    });
                }))) continue;
                const albumType = release['release-group']?.['primary-type'];
                const weight = (formatKey(releaseTitle) === formatKey(track.album) ? 18 : 0)
                    + (albumType === 'Album' ? 5 : 0) + (release.status === 'Official' ? 3 : 0);
                const albumKey = formatKey(releaseTitle);
                const releaseDate = releaseDateValue(release.date);
                const previous = editions.get(albumKey);
                if (!previous || previous.weight < weight || (previous.weight === weight && releaseDate.length > previous.releaseDate.length)) {
                    editions.set(albumKey, { album: releaseTitle, releaseId: uuid(release.id), releaseDate, weight });
                }
            }
            if (hints.album && !editions.size) continue;
            if (!editions.size) editions.set('', { album: '', releaseId: '', releaseDate: '', weight: 0 });
            const identity = uuid(record.id) || `${formatKey(title)}|${formatKey(artist)}|${seconds || ''}`;
            const previous = groups.get(identity);
            if (!previous || previous.rank < rank) groups.set(identity, {
                title, artist, recordingId: uuid(record.id), seconds: Number.isFinite(seconds) ? seconds : null,
                rank, delta, titleMatches, artistMatches, firstReleaseDate: releaseDateValue(record['first-release-date']),
                editions: [...editions.values()].sort((a, b) => b.weight - a.weight).slice(0, 4),
            });
        }

        const sorted = [...groups.values()].sort((a, b) => b.rank - a.rank);
        const first = sorted[0];
        if (!first) return { matches: [] };
        const strong = first.titleMatches && first.artistMatches && first.delta !== null && first.delta <= 4
            && (!sorted[1] || first.rank - sorted[1].rank >= 20);
        const preferredEdition = first.editions.find(edition => track.album && formatKey(edition.album) === formatKey(track.album));
        const toMatch = (record, edition) => {
            const releaseDate = edition.releaseDate || record.firstReleaseDate;
            return {
                title: record.title, artist: record.artist, recordingId: record.recordingId, seconds: record.seconds,
                album: edition.album, releaseId: edition.releaseId, releaseDate, year: releaseDate.slice(0, 4),
            };
        };
        if (strong && (first.editions.length === 1 || preferredEdition)) {
            return { matches: [toMatch(first, preferredEdition || first.editions[0])] };
        }
        const plausible = sorted.filter(record => record.rank >= first.rank - 35).slice(0, 4);
        const primary = plausible.map(record => toMatch(record, record.editions[0]));
        const otherEditions = plausible.flatMap(record => record.editions.slice(1).map(edition => toMatch(record, edition)));
        return { matches: [...primary, ...otherEditions].slice(0, 7) };
    }

    function wait(ms, signal) {
        signal.throwIfAborted();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
            function cancel() { clearTimeout(timer); reject(signal.reason); }
            signal.addEventListener('abort', cancel, { once: true });
        });
    }

    function createService(request = globalThis.fetch) {
        let nextMusicBrainz = 0;
        let musicBrainzUnavailableUntil = 0;
        let nextCatalogLookup = 0;
        let catalogUnavailableUntil = 0;
        const covers = new Map();
        const releaseDates = new Map();

        async function fetchWithTimeout(url, signal, read = response => response) {
            signal.throwIfAborted();
            const timeout = new AbortController();
            const cancel = () => timeout.abort(signal.reason);
            signal.addEventListener('abort', cancel, { once: true });
            const timer = setTimeout(() => timeout.abort(), 12000);
            try {
                const response = await request(url, { signal: timeout.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
                return await read(response);
            } finally {
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
            }
        }

        async function requestMusicBrainz(path, signal, read) {
            while (Date.now() < nextMusicBrainz) await wait(Math.max(0, nextMusicBrainz - Date.now()), signal);
            signal.throwIfAborted();
            nextMusicBrainz = Date.now() + 1100;
            return fetchWithTimeout(`https://musicbrainz.org/ws/2/${path}`, signal, read);
        }

        async function searchIndex(index, params, signal) {
            if (Date.now() < musicBrainzUnavailableUntil) throw new Error('MusicBrainz indisponible');
            for (let attempt = 0; attempt < 2; attempt++) {
                const response = await requestMusicBrainz(`${index}/?${params}`, signal);
                if (response.ok) return response.json();
                if (response.status === 404) return {};
                if (![429, 503].includes(response.status)) throw new Error('MusicBrainz indisponible');
                const retryAfter = Number(response.headers.get('Retry-After'));
                if (attempt || retryAfter > 5) {
                    musicBrainzUnavailableUntil = Date.now() + Math.max(10, retryAfter || 0) * 1000;
                    throw new Error('MusicBrainz indisponible');
                }
                nextMusicBrainz = Math.max(nextMusicBrainz, Date.now() + Math.min(5000, Math.max(1, retryAfter || 1) * 1000));
            }
            return {};
        }

        async function albumEditions(title, offset, signal, artist = '', relaxed = false) {
            const name = clean(title);
            if (!name) return { editions: [], next: null };
            const quote = value => `"${value.replace(/["\\]/g, '\\$&')}"`;
            const artistName = clean(artist);
            const releaseQuery = relaxed ? relaxedReleaseQuery(name) : `release:${quote(name)}`;
            if (!releaseQuery) return { editions: [], next: null };
            const query = relaxed && artistName ? `+${releaseQuery} artist:${quote(artistName)}^6`
                : releaseQuery + (artistName ? ` AND artist:${quote(artistName)}` : '');
            const params = new URLSearchParams({ query, fmt: 'json', limit: '25', offset: String(offset) });
            const data = await searchIndex('release', params, signal);
            const releases = data.releases || [];
            const editions = releases.filter(item => uuid(item.id) && clean(item.title)).map(item => {
                const artist = (item['artist-credit'] || []).map(credit =>
                    `${credit.name || credit.artist?.name || ''}${credit.joinphrase || ''}`).join('');
                const labels = (item['label-info'] || []).map(info =>
                    [clean(info.label?.name), clean(info['catalog-number'])].filter(Boolean).join(' · ')).filter(Boolean);
                return {
                    id: item.id, title: clean(item.title), artist: clean(artist), date: releaseDateValue(item.date),
                    country: clean(item.country), status: clean(item.status), packaging: clean(item.packaging),
                    formats: [...new Set((item.media || []).map(medium => clean(medium.format)).filter(Boolean))],
                    trackCount: Number(item['track-count']) || 0, labels, barcode: clean(item.barcode),
                    comment: clean(item.disambiguation), type: clean(item['release-group']?.['primary-type']),
                    groupTitle: clean(item['release-group']?.title),
                    score: Number(item.score) || 0,
                };
            });
            const end = offset + releases.length;
            return { editions, next: releases.length && end < Number(data.count) ? end : null };
        }

        async function releaseDate(releaseId, signal) {
            if (!uuid(releaseId)) return '';
            if (releaseDates.has(releaseId)) return releaseDates.get(releaseId);
            if (Date.now() < musicBrainzUnavailableUntil) return null;
            try {
                const date = await requestMusicBrainz(`release/${releaseId}?fmt=json`, signal, async response => {
                    if (response.status === 404) return '';
                    if (response.status === 429 || response.status === 503) {
                        const retryAfter = Number(response.headers.get('Retry-After')) || 0;
                        musicBrainzUnavailableUntil = Date.now() + Math.max(10, retryAfter) * 1000;
                    }
                    if (!response.ok) return null;
                    return releaseDateValue((await response.json()).date);
                });
                if (date !== null) releaseDates.set(releaseId, date);
                return date;
            } catch {
                signal.throwIfAborted();
                return null;
            }
        }

        async function searchBackupCatalog(hints, signal) {
            if (Date.now() < catalogUnavailableUntil) throw new Error('Catalogue de secours indisponible');
            const query = [hints.artist, hints.title].filter(Boolean).join(' ');
            const params = new URLSearchParams({ query });
            await wait(Math.max(0, nextCatalogLookup - Date.now()), signal);
            nextCatalogLookup = Date.now() + 1100;
            try {
                const response = await fetchWithTimeout(`https://labs.api.listenbrainz.org/recording-search/json?${params}`, signal);
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const recordings = await response.json();
                if (!Array.isArray(recordings)) throw new Error('Réponse inattendue du catalogue de secours');
                return recordings.map(record => ({
                    id: record.recording_mbid,
                    title: record.recording_name,
                    'artist-credit': [{ name: record.artist_credit_name }],
                    releases: [{ id: record.release_mbid, title: record.release_name }],
                }));
            } catch (error) {
                signal.throwIfAborted();
                catalogUnavailableUntil = Date.now() + 10000;
                throw error;
            }
        }

        async function search(track, hints, signal) {
            const params = searchParams(hints);
            const empty = { matches: [] };
            if (!params) return empty;
            try {
                const data = await searchIndex('recording', params, signal);
                const result = candidatesFrom(data.recordings, track, hints);
                if (result.matches.length || !hints.album || !hints.title) return result;
                const broaderHints = { title: hints.title, artist: hints.artist };
                const broader = await searchIndex('recording', searchParams(broaderHints), signal);
                return candidatesFrom(broader.recordings, track, broaderHints);
            } catch {
                signal.throwIfAborted();
            }
            if (hints.number) return { ...empty, notice: 'MusicBrainz est temporairement indisponible.', retry: true };
            try {
                const records = await searchBackupCatalog(hints, signal);
                const preferred = candidatesFrom(records, track, hints);
                const result = preferred.matches.length || !hints.album ? preferred
                    : candidatesFrom(records, track, { title: hints.title, artist: hints.artist });
                if (result.matches.length) return { ...result, notice: 'Résultats du catalogue de secours MetaBrainz.' };
                return { ...empty, notice: 'Aucun résultat dans le catalogue de secours. Tu peux modifier le titre ou l’artiste.', retry: true };
            } catch {
                signal.throwIfAborted();
                return { ...empty, notice: 'Les deux services de recherche sont temporairement indisponibles.', retry: true };
            }
        }

        async function cover(releaseId, signal) {
            if (!uuid(releaseId)) return null;
            if (covers.has(releaseId)) return covers.get(releaseId);
            const front = `https://coverartarchive.org/release/${releaseId}/front`;
            for (const source of ['original', '1200', '500', '250']) {
                const url = source === 'original' ? front : `${front}-${source}`;
                try {
                    const { status, redirected, image } = await fetchWithTimeout(url, signal, async response => {
                        const type = response.headers.get('Content-Type') || '';
                        const supported = /^image\/(?:jpeg|png|webp|gif|avif|bmp)(?:;|$)/i.test(type);
                        return { status: response.status, redirected: response.redirected, image: response.ok && supported ? await response.blob() : null };
                    });
                    if (image?.size) {
                        const artwork = { image, source };
                        covers.set(releaseId, artwork);
                        return artwork;
                    }
                    if (source === 'original' && status === 404 && !redirected) {
                        covers.set(releaseId, null);
                        break;
                    }
                    if (status === 429 || status === 503) break;
                } catch {
                    signal.throwIfAborted();
                }
            }
            return null;
        }

        async function coverPreview(releaseId, signal) {
            if (!uuid(releaseId)) return null;
            try {
                return await fetchWithTimeout(`https://coverartarchive.org/release/${releaseId}/front-250`, signal,
                    response => response.ok && /^image\//i.test(response.headers.get('Content-Type') || '') ? response.blob() : null);
            } catch {
                signal.throwIfAborted();
                return null;
            }
        }

        return { search, cover, coverPreview, releaseDate, albumEditions };
    }

    const api = { hintsFor, albumSearchTerms, albumTitleScore, rankAlbumEditions, createService };
    if (typeof module !== 'undefined') module.exports = api;
    else globalThis.LocalAudioIdentification = api;
})();
