(() => {
    'use strict';

    function createCoverWave(media, covers, isVisible) {
        const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AudioContext || !globalThis.CSS?.supports('clip-path', 'shape(from 0px 0px, line to 1px 1px, close)')) return null;

        const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
        const waves = [0, 0, 0];
        let context;
        let analyser;
        let spectrum;
        let firstBassBin;
        let lastBassBin;
        let lastMusicBin;
        let frame = null;
        let lastFrameTime;
        let baseline;
        let painted = false;

        const visible = () => isVisible() && !document.hidden && !reducedMotion.matches;
        const playing = () => !media.paused && !media.ended && media.readyState >= 3 && context?.state === 'running';
        const smooth = (previous, next, elapsed, milliseconds) => next + (previous - next) * Math.exp(-elapsed / milliseconds);
        const clamp = value => Math.max(0, Math.min(1, value));

        function reset() {
            if (frame !== null) cancelAnimationFrame(frame);
            frame = null;
            lastFrameTime = undefined;
            baseline = undefined;
            waves.fill(0);
            if (painted) for (const card of covers.children) card.style.removeProperty('--la-wave');
            painted = false;
        }

        function sync() {
            if (!visible()) {
                reset();
            } else if (frame === null && analyser && (playing() || painted)) {
                frame = requestAnimationFrame(animate);
            }
        }

        function musicPulse(now, elapsed) {
            analyser.getFloatFrequencyData(spectrum);
            let power = 0;
            for (let bin = firstBassBin; bin <= lastMusicBin; bin += 1) {
                power += 10 ** (spectrum[bin] / 10) * (bin <= lastBassBin ? 1 : .45);
            }
            const level = 10 * Math.log10(power);
            if (level <= -90) {
                baseline = undefined;
                return 0;
            }
            const strength = Math.sqrt(clamp((level + 90) / 50));
            const transient = clamp((level - (baseline ?? level)) / 14);
            baseline = smooth(baseline ?? level, level, elapsed, 430);
            const sway = .5 + .5 * Math.sin(now * .006);
            return 19 * clamp(strength * (.48 + .20 * sway) + .62 * transient);
        }

        function animate(now) {
            frame = null;
            if (!visible()) { reset(); return; }
            const elapsed = lastFrameTime === undefined ? 1000 / 60 : Math.min(60, now - lastFrameTime);
            lastFrameTime = now;
            const inPlayback = playing();
            const target = inPlayback ? musicPulse(now, elapsed) : 0;
            if (!inPlayback) baseline = undefined;
            waves[0] = smooth(waves[0], target, elapsed, target > waves[0] ? 34 : 117);
            waves[1] = smooth(waves[1], waves[0], elapsed, 48);
            waves[2] = smooth(waves[2], waves[1], elapsed, 52);
            if (!inPlayback && waves.every(value => value < .07)) { reset(); return; }
            for (const [index, card] of Array.from(covers.children).entries()) {
                card.style.setProperty('--la-wave', `${waves[index].toFixed(2)}px`);
            }
            painted = true;
            frame = requestAnimationFrame(animate);
        }

        function connect() {
            if (!visible() || context.state !== 'running') return;
            if (!analyser) {
                const node = context.createAnalyser();
                node.fftSize = 2048;
                node.smoothingTimeConstant = .25;
                node.connect(context.destination);
                // Attach only after the context is running so autoplay restrictions cannot mute the native player.
                context.createMediaElementSource(media).connect(node);
                analyser = node;
                spectrum = new Float32Array(analyser.frequencyBinCount);
                const binsPerHz = analyser.fftSize / context.sampleRate;
                firstBassBin = Math.ceil(45 * binsPerHz);
                lastBassBin = Math.max(firstBassBin, Math.floor(160 * binsPerHz));
                lastMusicBin = Math.min(spectrum.length - 1, Math.max(lastBassBin, Math.floor(3200 * binsPerHz)));
            }
            sync();
        }

        async function prepare() {
            if (!visible()) return;
            try {
                if (!context) {
                    context = new AudioContext();
                    context.addEventListener('statechange', sync);
                }
                if (context.state !== 'running') await context.resume();
                connect();
            } catch {
                // Playback is still handled by the audio element if analysis is unavailable.
            }
        }

        for (const event of ['playing', 'pause', 'waiting', 'ended', 'emptied', 'error']) media.addEventListener(event, sync);
        document.addEventListener('visibilitychange', sync);
        reducedMotion.addEventListener?.('change', sync);
        return { prepare, sync };
    }

    if (typeof module !== 'undefined') module.exports = { createCoverWave };
    else globalThis.createLocalAudioCoverWave = createCoverWave;
})();
